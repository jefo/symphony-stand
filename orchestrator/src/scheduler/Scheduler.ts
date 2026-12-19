import type { IssueRecord, WorkflowConfig } from '../types.ts';
import type { IssueTrackerAdapter } from '../tracker/GitHubIssuesAdapter.ts';
import type { WorktreeManager } from '../workspace/WorktreeManager.ts';
import type { AgentRunner } from '../agent/AgentRunner.ts';
import type { PullRequestPublisher } from '../handoff/PullRequestPublisher.ts';
import { formatValidationFailure, runWorkspaceValidation, workspaceHasChanges } from '../handoff/Validation.ts';
import type { StructuredLogger } from '../observability/StructuredLogger.ts';
import { RuntimeState } from './RuntimeState.ts';

export class Scheduler {
  readonly state: RuntimeState;
  private readonly workflow: WorkflowConfig;
  private readonly tracker: IssueTrackerAdapter;
  private readonly worktrees: WorktreeManager;
  private readonly runner: AgentRunner;
  private readonly publisher: PullRequestPublisher;
  private readonly logger: StructuredLogger;
  private readonly inFlightPromises = new Map<number, Promise<void>>();

  constructor(deps: {
    workflow: WorkflowConfig;
    tracker: IssueTrackerAdapter;
    worktrees: WorktreeManager;
    runner: AgentRunner;
    publisher: PullRequestPublisher;
    logger: StructuredLogger;
    state?: RuntimeState;
  }) {
    this.workflow = deps.workflow;
    this.tracker = deps.tracker;
    this.worktrees = deps.worktrees;
    this.runner = deps.runner;
    this.publisher = deps.publisher;
    this.logger = deps.logger;
    this.state = deps.state ?? new RuntimeState();
  }

  isEligible(issue: IssueRecord): boolean {
    if (issue.state !== 'OPEN') return false;
    const hasReady = issue.labels.includes(this.workflow.readyLabel);
    const isBlocked = issue.labels.includes(this.workflow.blockedLabel);
    const isReview = issue.labels.includes(this.workflow.reviewLabel);
    const isInProgress = issue.labels.includes(this.workflow.inProgressLabel);
    return hasReady && !isBlocked && !isReview && !isInProgress;
  }

  hasInFlight(): boolean {
    return this.inFlightPromises.size > 0;
  }

  /**
   * Reconciles tracker state after orchestrator restart:
   * any issue stuck in `ai-in-progress` with no live in-memory worker is re-queued cleanly without duplicating workers.
   */
  async reconcileAfterRestart(): Promise<number[]> {
    const openIssues = await this.tracker.listOpenIssues();
    const recovered: number[] = [];
    for (const issue of openIssues) {
      if (issue.labels.includes(this.workflow.inProgressLabel) && !this.state.activeWorkers.has(issue.number)) {
        await this.tracker.transitionLabels(issue.number, [this.workflow.readyLabel], [this.workflow.inProgressLabel]);
        recovered.push(issue.number);
        this.logger.emit('RESTART_RECONCILE_REQUEUED', { issueNumber: issue.number }, { issueNumber: issue.number });
      }
    }
    return recovered;
  }

  /**
   * Single deterministic poll & dispatch tick:
   * - Filters eligible issues
   * - Enforces idempotent dispatch (<= 1 worker per issue)
   * - Enforces concurrency cap (`maxConcurrentAgents`)
   */
  async tick(): Promise<{ dispatched: number[]; queued: number[] }> {
    const openIssues = await this.tracker.listOpenIssues();
    const eligible = openIssues
      .filter((issue) => this.isEligible(issue) && !this.state.isClaimed(issue.number))
      .sort((a, b) => a.number - b.number);
    const dispatched: number[] = [];
    const queued: number[] = [];

    for (const issue of eligible) {
      if (this.state.activeCount() >= this.workflow.maxConcurrentAgents) {
        queued.push(issue.number);
        this.logger.emit(
          'CONCURRENCY_CAP_QUEUED',
          { activeCount: this.state.activeCount(), maxConcurrentAgents: this.workflow.maxConcurrentAgents },
          { issueNumber: issue.number },
        );
        continue;
      }

      const workerId = this.state.nextWorkerId();
      const workspace = this.worktrees.provision(issue.number, this.workflow.baseBranch);
      this.state.claim({
        workerId,
        issueNumber: issue.number,
        branchName: workspace.branchName,
        worktreePath: workspace.worktreePath,
        startedAt: new Date().toISOString(),
      });

      await this.tracker.transitionLabels(issue.number, [this.workflow.inProgressLabel], [this.workflow.readyLabel]);
      this.logger.emit(
        'WORKER_DISPATCHED',
        { branchName: workspace.branchName, worktreePath: workspace.worktreePath },
        { issueNumber: issue.number, workerId },
      );

      const job = this.executeWorkerLifecycle(workerId, issue, workspace.branchName, workspace.worktreePath)
        .catch(async (err) => {
          const detail = err instanceof Error ? err.message : String(err);
          this.logger.emit('WORKER_LIFECYCLE_ERROR', { error: detail.slice(0, 1_000) }, { issueNumber: issue.number, workerId });
          await this.markBlocked(
            issue.number,
            `Worker lifecycle error: ${detail}`,
            workerId,
            `**Orchestrator Blocked (Lifecycle Error):**\n\`\`\`\n${detail.slice(0, 1_200)}\n\`\`\``,
          );
        })
        .finally(() => {
          this.inFlightPromises.delete(issue.number);
        });
      this.inFlightPromises.set(issue.number, job);
      dispatched.push(issue.number);
    }

    return { dispatched, queued };
  }

  async waitForAllInFlight(): Promise<void> {
    await Promise.allSettled([...this.inFlightPromises.values()]);
  }

  private async markBlocked(issueNumber: number, reason: string, workerId: string, commentBody: string): Promise<void> {
    this.state.markBlocked(issueNumber, reason);
    await this.tracker.transitionLabels(issueNumber, [this.workflow.blockedLabel], [this.workflow.inProgressLabel]);
    await this.tracker.postComment(issueNumber, commentBody);
    this.logger.emit('ISSUE_MARKED_BLOCKED', { reason }, { issueNumber, workerId });
  }

  private async executeWorkerLifecycle(
    workerId: string,
    issue: IssueRecord,
    branchName: string,
    worktreePath: string,
  ): Promise<void> {
    let priorFailureOutput: string | null = null;
    const maxAttempts = 1 + this.workflow.maxRetries;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      this.logger.emit('AGENT_ATTEMPT_START', { attempt, maxAttempts }, { issueNumber: issue.number, workerId });
      const runRes = await this.runner.run({
        workerId,
        issue,
        workspace: { issueNumber: issue.number, branchName, worktreePath },
        workflow: this.workflow,
        priorFailureOutput,
      });

      if (runRes.status !== 'COMPLETED') {
        this.logger.emit(
          'WORKER_CRASH_DETECTED',
          {
            attempt,
            exitCode: runRes.exitCode,
            sessionId: runRes.sessionId ?? null,
            summary: runRes.summary.slice(0, 400),
            stderr: (runRes.stderr ?? '').slice(0, 600),
          },
          { issueNumber: issue.number, workerId },
        );
        priorFailureOutput = runRes.stderr || runRes.summary;
        if (attempt < maxAttempts) {
          this.state.incrementRetry(issue.number);
          continue;
        }

        const reason = `Worker crashed after ${attempt} attempt(s): ${priorFailureOutput}`;
        await this.markBlocked(
          issue.number,
          reason,
          workerId,
          `**Orchestrator Blocked:** ${reason}`,
        );
        return;
      }

      this.logger.emit(
        'AGENT_SESSION_COMPLETED',
        {
          attempt,
          sessionId: runRes.sessionId ?? null,
          exitCode: runRes.exitCode,
          summary: runRes.summary.slice(0, 500),
        },
        { issueNumber: issue.number, workerId },
      );

      if (!workspaceHasChanges(worktreePath, this.workflow.baseBranch)) {
        const reason = `Agent completed session without producing any workspace changes (issue #${issue.number} requires an implementation).`;
        this.logger.emit(
          'WORKSPACE_UNCHANGED',
          { attempt, sessionId: runRes.sessionId ?? null },
          { issueNumber: issue.number, workerId },
        );
        priorFailureOutput = reason;
        if (attempt < maxAttempts) {
          this.state.incrementRetry(issue.number);
          continue;
        }
        await this.markBlocked(
          issue.number,
          `No implementation produced after ${attempt} attempt(s)`,
          workerId,
          `**Orchestrator Blocked:** ${reason}`,
        );
        return;
      }

      // Deterministic host-side validation (never trust agent's self-report!)
      const validation = runWorkspaceValidation(worktreePath, this.workflow.validationCommands);
      this.logger.emit(
        'VALIDATION_EXECUTED',
        {
          attempt,
          sessionId: runRes.sessionId ?? null,
          passed: validation.passed,
          commands: validation.results.map((r) => ({ command: r.command, passed: r.passed, exitCode: r.exitCode })),
        },
        { issueNumber: issue.number, workerId },
      );

      if (validation.passed) {
        const pr = await this.publisher.publishPullRequest({
          issue,
          workspace: { issueNumber: issue.number, branchName, worktreePath },
          summary: runRes.summary,
          validation,
        });
        this.state.markCompleted(issue.number, pr.prUrl);
        await this.tracker.transitionLabels(issue.number, [this.workflow.reviewLabel], [this.workflow.inProgressLabel]);
        this.logger.emit(
          'PR_HANDOFF_HUMAN_REVIEW',
          { prUrl: pr.prUrl, merged: pr.merged, deployed: pr.deployed },
          { issueNumber: issue.number, workerId },
        );
        return;
      }

      // Validation failed — feed raw failure back for bounded retry OR mark Blocked
      priorFailureOutput = formatValidationFailure(validation);

      if (attempt < maxAttempts) {
        this.state.incrementRetry(issue.number);
        this.logger.emit(
          'VALIDATION_FAILED_RETRYING',
          { attempt, nextAttempt: attempt + 1, exitCodes: validation.results.map((r) => r.exitCode) },
          { issueNumber: issue.number, workerId },
        );
        continue;
      }

      const reason = `Validation failed after ${attempt} attempt(s):\n${priorFailureOutput.slice(0, 600)}`;
      await this.markBlocked(
        issue.number,
        reason,
        workerId,
        `**Orchestrator Blocked (Validation Failed):**\n\`\`\`\n${priorFailureOutput.slice(0, 1200)}\n\`\`\``,
      );
      return;
    }
  }
}
