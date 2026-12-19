import { spawnSync } from 'node:child_process';
import type { ValidationCommandResult, ValidationResult } from '../types.ts';

/**
 * Deterministic host-side validation runner.
 * Never trusts an agent's self-reported "Done!" message — executes every command in WORKFLOW.md directly.
 */
export function runWorkspaceValidation(worktreePath: string, commands: readonly string[]): ValidationResult {
  const results: ValidationCommandResult[] = [];

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  for (const command of commands) {
    const res = spawnSync(command, {
      cwd: worktreePath,
      shell: true,
      env: childEnv,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const exitCode = res.status ?? 1;
    results.push({
      command,
      passed: exitCode === 0,
      exitCode,
      stdout: (res.stdout ?? '').trim(),
      stderr: (res.stderr ?? '').trim(),
    });
  }

  return {
    passed: results.length > 0 && results.every((r) => r.passed),
    results,
  };
}

/**
 * True when the agent produced an actual workspace change: either uncommitted
 * edits/untracked files, or commits ahead of the base branch. Evidence-based
 * handoff refuses to publish a PR for a no-op run.
 */
export function workspaceHasChanges(worktreePath: string, baseRef: string): boolean {
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: worktreePath, encoding: 'utf8' });
  if (status.status === 0 && status.stdout.trim().length > 0) return true;

  const ahead = spawnSync('git', ['rev-list', '--count', `${baseRef}..HEAD`], {
    cwd: worktreePath,
    encoding: 'utf8',
  });
  return ahead.status === 0 && Number(ahead.stdout.trim()) > 0;
}

export function formatValidationFailure(validation: ValidationResult): string {
  return validation.results
    .filter((r) => !r.passed)
    .map((r) => `$ ${r.command} (exit ${r.exitCode})\n${r.stdout}\n${r.stderr}`)
    .join('\n---\n');
}
