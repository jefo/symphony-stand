#!/usr/bin/env node
import path from 'node:path';
import { loadWorkflowContract } from './workflow/WorkflowLoader.ts';
import { GitHubIssuesAdapter } from './tracker/GitHubIssuesAdapter.ts';
import { WorktreeManager } from './workspace/WorktreeManager.ts';
import { CodexAgentRunner } from './agent/AgentRunner.ts';
import { GitHubPullRequestPublisher } from './handoff/PullRequestPublisher.ts';
import { StructuredLogger } from './observability/StructuredLogger.ts';
import { Scheduler } from './scheduler/Scheduler.ts';

function parseArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const repo = parseArg('repo');
  const repoRoot = path.resolve(parseArg('repo-root') ?? process.cwd());
  const logPath = parseArg('log') ?? path.join(repoRoot, '.orchestrator-events.jsonl');
  const pollMs = Number(parseArg('poll-ms') ?? '5000');
  const once = process.argv.includes('--once');
  const drain = process.argv.includes('--drain');

  if (!repo) {
    console.error(
      'Usage: node src/main.ts --repo=<owner/repo> --repo-root=<path> [--once|--drain] [--poll-ms=5000] [--log=<jsonl>]',
    );
    process.exit(1);
  }

  const workflow = loadWorkflowContract(repoRoot);
  const logger = new StructuredLogger(logPath);
  logger.emit('ORCHESTRATOR_STARTED', {
    repo,
    repoRoot,
    baseBranch: workflow.baseBranch,
    maxConcurrentAgents: workflow.maxConcurrentAgents,
    maxRetries: workflow.maxRetries,
    validationCommands: workflow.validationCommands,
    readyLabel: workflow.readyLabel,
    inProgressLabel: workflow.inProgressLabel,
    reviewLabel: workflow.reviewLabel,
    blockedLabel: workflow.blockedLabel,
    agentModel: workflow.agentModel,
    agentSandbox: workflow.agentSandbox,
    mode: once ? 'once' : drain ? 'drain' : 'continuous',
  });

  const scheduler = new Scheduler({
    workflow,
    tracker: new GitHubIssuesAdapter(repo),
    worktrees: new WorktreeManager(repoRoot, workflow.workspaceRoot),
    runner: new CodexAgentRunner(),
    publisher: new GitHubPullRequestPublisher(repo, workflow.baseBranch),
    logger,
  });

  const recovered = await scheduler.reconcileAfterRestart();
  console.log(`[orchestrator] reconciled=${JSON.stringify(recovered)}`);

  while (true) {
    const res = await scheduler.tick();
    console.log(
      `[orchestrator] dispatched=${JSON.stringify(res.dispatched)} queued=${JSON.stringify(res.queued)} active=${scheduler.state.activeCount()}`,
    );

    if (once) {
      await scheduler.waitForAllInFlight();
      break;
    }

    if (drain && res.dispatched.length === 0 && res.queued.length === 0 && !scheduler.hasInFlight()) {
      break;
    }

    await sleep(pollMs);
  }

  logger.emit('ORCHESTRATOR_STOPPED', { completed: scheduler.state.completedIssues.size, blocked: scheduler.state.blockedIssues.size });
  console.log(
    `[orchestrator] done completed=${scheduler.state.completedIssues.size} blocked=${scheduler.state.blockedIssues.size}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
