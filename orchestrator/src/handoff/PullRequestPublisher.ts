import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IssueRecord, PrHandoffResult, ValidationResult, WorkspaceHandle } from '../types.ts';

export interface PullRequestPublisher {
  publishPullRequest(params: {
    issue: IssueRecord;
    workspace: WorkspaceHandle;
    summary: string;
    validation: ValidationResult;
  }): Promise<PrHandoffResult>;
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; input?: string } = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    encoding: 'utf8',
  });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
  };
}

function mustRun(
  command: string,
  args: string[],
  failureLabel: string,
  options: { cwd?: string } = {},
): { stdout: string; stderr: string } {
  const res = run(command, args, options);
  if (res.status !== 0) {
    throw new Error(`${failureLabel}: ${res.stderr || res.stdout}`);
  }
  return res;
}

function truncateOutput(text: string, maxLength = 1_200): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength)}\n…(${trimmed.length - maxLength} chars truncated)`;
}

/**
 * Host-side GitHub Pull Request publisher.
 * By design, this class exposes ZERO merge() and ZERO deploy() methods —
 * human review and merge remain strictly outside agent/orchestrator authority.
 */
export class GitHubPullRequestPublisher implements PullRequestPublisher {
  private readonly repo: string;
  private readonly baseBranch: string;

  constructor(repo: string, baseBranch = 'main') {
    this.repo = repo;
    this.baseBranch = baseBranch;
  }

  async publishPullRequest(params: {
    issue: IssueRecord;
    workspace: WorkspaceHandle;
    summary: string;
    validation: ValidationResult;
  }): Promise<PrHandoffResult> {
    const cwd = params.workspace.worktreePath;
    const branchName = params.workspace.branchName;

    // 1. Commit any uncommitted work inside the isolated worktree.
    const status = mustRun('git', ['status', '--porcelain'], 'git status failed', { cwd }).stdout;
    if (status) {
      mustRun('git', ['add', '-A'], 'git add failed', { cwd });
      mustRun('git', ['commit', '-m', `fix(#${params.issue.number}): ${params.issue.title}`], 'git commit failed', {
        cwd,
      });
    }

    // 2. Evidence guard: refuse to publish a PR with zero changes vs base branch.
    const ahead = mustRun('git', ['rev-list', '--count', `${this.baseBranch}..HEAD`], 'git rev-list failed', {
      cwd,
    }).stdout;
    if (Number(ahead) <= 0) {
      throw new Error(`NO_WORKSPACE_CHANGES: Branch ${branchName} has no commits ahead of ${this.baseBranch}`);
    }

    // 3. Push feature branch (host-side credentials — never exposed to agent).
    mustRun('git', ['push', '-u', 'origin', branchName], 'git push failed', { cwd });

    // 4. Build evidence-backed PR body.
    const diffStat = run('git', ['diff', '--stat', `${this.baseBranch}...HEAD`], { cwd }).stdout;
    const validationLines = params.validation.results.map((r) => {
      const raw = [r.stdout, r.stderr].filter(Boolean).join('\n');
      return [
        `- \`${r.command}\`: **${r.passed ? 'PASS' : 'FAIL'}** (exit ${r.exitCode})`,
        '```',
        truncateOutput(raw || '(no output)'),
        '```',
      ].join('\n');
    });

    const prBody = [
      `Closes #${params.issue.number}`,
      '',
      '## Summary of Changes',
      params.summary,
      '',
      '## Files Changed',
      '```',
      diffStat || '(see git diff)',
      '```',
      '',
      '## Validation Evidence',
      'Host-side validation executed by the orchestrator (not self-reported by the agent):',
      ...validationLines,
      '',
      '## Handoff Policy',
      '- Auto-merge: **DISABLED** (Human Review required)',
      '- Auto-deploy: **DISABLED**',
    ].join('\n');

    const bodyFile = path.join(os.tmpdir(), `symphony-pr-body-${params.issue.number}-${Date.now()}.md`);
    fs.writeFileSync(bodyFile, prBody, 'utf8');

    try {
      // 5. Idempotent PR creation/update: if a PR already exists for this branch, update it.
      const existing = run(
        'gh',
        ['pr', 'list', '--repo', this.repo, '--head', branchName, '--state', 'open', '--json', 'url,number'],
      );
      if (existing.status === 0 && existing.stdout) {
        const list = JSON.parse(existing.stdout) as Array<{ url: string; number: number }>;
        if (list.length > 0) {
          const current = list[0];
          mustRun(
            'gh',
            ['pr', 'edit', String(current.number), '--repo', this.repo, '--body-file', bodyFile],
            `gh pr edit failed for #${params.issue.number}`,
          );
          return {
            prUrl: current.url,
            branchName,
            issueNumber: params.issue.number,
            merged: false,
            deployed: false,
          };
        }
      }

      const pr = mustRun(
        'gh',
        [
          'pr',
          'create',
          '--repo',
          this.repo,
          '--base',
          this.baseBranch,
          '--head',
          branchName,
          '--title',
          `[#${params.issue.number}] ${params.issue.title}`,
          '--body-file',
          bodyFile,
        ],
        `gh pr create failed for #${params.issue.number}`,
      );

      return {
        prUrl: pr.stdout,
        branchName,
        issueNumber: params.issue.number,
        merged: false,
        deployed: false,
      };
    } finally {
      fs.rmSync(bodyFile, { force: true });
    }
  }
}
