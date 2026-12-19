export interface ActiveWorkerEntry {
  workerId: string;
  issueNumber: number;
  branchName: string;
  worktreePath: string;
  startedAt: string;
}

/**
 * Single authoritative in-memory orchestrator state (SPEC.md pattern).
 * Tracks active claims, retry budgets, completed PRs, and blocked issues.
 */
export class RuntimeState {
  readonly activeWorkers = new Map<number, ActiveWorkerEntry>();
  readonly retryCounts = new Map<number, number>();
  readonly completedIssues = new Map<number, { prUrl: string; completedAt: string }>();
  readonly blockedIssues = new Map<number, { reason: string; blockedAt: string }>();
  private workerSeq = 0;

  nextWorkerId(): string {
    this.workerSeq += 1;
    return `worker-${String(this.workerSeq).padStart(2, '0')}`;
  }

  isClaimed(issueNumber: number): boolean {
    return (
      this.activeWorkers.has(issueNumber) ||
      this.completedIssues.has(issueNumber) ||
      this.blockedIssues.has(issueNumber)
    );
  }

  activeCount(): number {
    return this.activeWorkers.size;
  }

  claim(entry: ActiveWorkerEntry): void {
    if (this.activeWorkers.has(entry.issueNumber)) {
      throw new Error(`IDEMPOTENT_DISPATCH_GUARD: Issue #${entry.issueNumber} already has an active worker.`);
    }
    this.activeWorkers.set(entry.issueNumber, entry);
  }

  release(issueNumber: number): void {
    this.activeWorkers.delete(issueNumber);
  }

  incrementRetry(issueNumber: number): number {
    const next = (this.retryCounts.get(issueNumber) ?? 0) + 1;
    this.retryCounts.set(issueNumber, next);
    return next;
  }

  markCompleted(issueNumber: number, prUrl: string): void {
    this.activeWorkers.delete(issueNumber);
    this.completedIssues.set(issueNumber, { prUrl, completedAt: new Date().toISOString() });
  }

  markBlocked(issueNumber: number, reason: string): void {
    this.activeWorkers.delete(issueNumber);
    this.blockedIssues.set(issueNumber, { reason, blockedAt: new Date().toISOString() });
  }
}
