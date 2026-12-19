import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceHandle } from '../types.ts';

/**
 * Provisions isolated per-issue `git worktree` directories and enforces path containment.
 * NOTE (Security Boundary): git worktree isolates working directories & branches, NOT OS privileges.
 * Must be paired with host-side secret isolation and Codex sandbox policy.
 */
export class WorktreeManager {
  private readonly repoRoot: string;
  private readonly workspaceRoot: string;

  constructor(repoRoot: string, workspaceRoot: string) {
    this.repoRoot = path.resolve(repoRoot);
    this.workspaceRoot = path.resolve(workspaceRoot);
    fs.mkdirSync(this.workspaceRoot, { recursive: true });
  }

  /** Strict containment guard: refuses any path outside workspaceRoot */
  assertContainedPath(candidatePath: string): string {
    const resolved = path.resolve(candidatePath);
    const normalizedRoot = `${this.workspaceRoot}${path.sep}`;
    if (resolved !== this.workspaceRoot && !resolved.startsWith(normalizedRoot)) {
      throw new Error(`WORKSPACE_ESCAPE_BLOCKED: "${resolved}" is outside "${this.workspaceRoot}"`);
    }
    return resolved;
  }

  provision(issueNumber: number, baseRef = 'HEAD'): WorkspaceHandle {
    const branchName = `agent/issue-${issueNumber}`;
    const worktreePath = this.assertContainedPath(path.join(this.workspaceRoot, `issue-${issueNumber}`));

    // Re-attach idempotently if worktree already exists (crash recovery)
    if (fs.existsSync(path.join(worktreePath, '.git'))) {
      return { issueNumber, branchName, worktreePath };
    }

    // Check if branch already exists
    const branchCheck = spawnSync('git', ['rev-parse', '--verify', branchName], {
      cwd: this.repoRoot,
      encoding: 'utf8',
    });

    const args =
      branchCheck.status === 0
        ? ['worktree', 'add', worktreePath, branchName]
        : ['worktree', 'add', '-b', branchName, worktreePath, baseRef];

    const res = spawnSync('git', args, { cwd: this.repoRoot, encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`git worktree add failed for #${issueNumber}: ${(res.stderr || res.stdout).trim()}`);
    }

    return { issueNumber, branchName, worktreePath };
  }

  listActiveWorktrees(): string[] {
    if (!fs.existsSync(this.workspaceRoot)) return [];
    return fs
      .readdirSync(this.workspaceRoot)
      .filter((entry) => entry.startsWith('issue-'))
      .map((entry) => path.join(this.workspaceRoot, entry));
  }

  cleanup(issueNumber: number): void {
    const worktreePath = this.assertContainedPath(path.join(this.workspaceRoot, `issue-${issueNumber}`));
    if (!fs.existsSync(worktreePath)) return;
    spawnSync('git', ['worktree', 'remove', '--force', worktreePath], {
      cwd: this.repoRoot,
      encoding: 'utf8',
    });
  }
}
