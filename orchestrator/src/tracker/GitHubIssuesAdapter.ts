import { spawnSync } from 'node:child_process';
import type { IssueRecord } from '../types.ts';

export interface IssueTrackerAdapter {
  listOpenIssues(): Promise<IssueRecord[]>;
  transitionLabels(issueNumber: number, addLabels: string[], removeLabels: string[]): Promise<void>;
  postComment(issueNumber: number, body: string): Promise<void>;
}

/**
 * Host-side GitHub Issues adapter using `gh` CLI.
 * Credentials remain strictly on the orchestrator host and are NEVER passed to agent sessions.
 */
export class GitHubIssuesAdapter implements IssueTrackerAdapter {
  private readonly repo: string;

  constructor(repo: string) {
    this.repo = repo;
  }

  async listOpenIssues(): Promise<IssueRecord[]> {
    const res = spawnSync(
      'gh',
      ['issue', 'list', '--repo', this.repo, '--state', 'open', '--json', 'number,title,body,labels,state,url', '--limit', '50'],
      { encoding: 'utf8' },
    );
    if (res.status !== 0) {
      throw new Error(`gh issue list failed: ${(res.stderr || res.stdout).trim()}`);
    }
    const raw = JSON.parse(res.stdout) as Array<{
      number: number;
      title: string;
      body: string;
      labels: Array<{ name: string }>;
      state: 'OPEN' | 'CLOSED';
      url: string;
    }>;
    return raw.map((item) => ({
      number: item.number,
      title: item.title,
      body: item.body ?? '',
      labels: (item.labels ?? []).map((l) => l.name),
      state: item.state,
      url: item.url,
    }));
  }

  async transitionLabels(issueNumber: number, addLabels: string[], removeLabels: string[]): Promise<void> {
    const args = ['issue', 'edit', String(issueNumber), '--repo', this.repo];
    for (const label of addLabels) args.push('--add-label', label);
    for (const label of removeLabels) args.push('--remove-label', label);
    const res = spawnSync('gh', args, { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`gh issue edit #${issueNumber} failed: ${(res.stderr || res.stdout).trim()}`);
    }
  }

  async postComment(issueNumber: number, body: string): Promise<void> {
    const res = spawnSync('gh', ['issue', 'comment', String(issueNumber), '--repo', this.repo, '--body', body], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`gh issue comment #${issueNumber} failed: ${(res.stderr || res.stdout).trim()}`);
    }
  }
}
