#!/usr/bin/env node
/**
 * Sets up the disposable GitHub repo used by the live Symphony stand experiment:
 *   - creates the GitHub repo if missing (private by default)
 *   - pushes the demo-repo template as `main`
 *   - creates workflow labels
 *   - seeds closed archive issues #1..#40 so the experiment issues are #41..#44 (+ #45 added at recovery)
 *
 * Requires: authenticated `gh` CLI with repo scope, SSH git access (or gh git protocol).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ISSUES, SEED_ISSUE } from './issues.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAND_DIR = path.resolve(HERE, '..');
const TEMPLATE_DIR = path.join(STAND_DIR, 'demo-repo');

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const REPO = arg('repo', 'jefo/symphony-stand-demo');
const CLONE_DIR = path.resolve(arg('clone-dir', path.join(STAND_DIR, '.live', 'demo-repo')));
const VISIBILITY = arg('visibility', 'private');

function run(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    encoding: 'utf8',
    env: process.env,
  });
  if (res.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (exit ${res.status}):\n${res.stderr || res.stdout}`);
  }
  return { stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? '').trim() };
}

function tryRun(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    encoding: 'utf8',
    env: process.env,
  });
  return { status: res.status ?? 1, stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? '').trim() };
}

function repoExists(repo) {
  return tryRun('gh', ['repo', 'view', repo, '--json', 'name']).status === 0;
}

function ensureRepo() {
  if (repoExists(REPO)) {
    console.log(`[setup] repo ${REPO} already exists`);
    return;
  }
  console.log(`[setup] creating ${VISIBILITY} repo ${REPO}`);
  run('gh', [
    'repo',
    'create',
    REPO,
    `--${VISIBILITY}`,
    '--description',
    'Disposable demo repository for the OpenAI Symphony-inspired live orchestration stand',
  ]);
}

function prepareLocalClone() {
  if (fs.existsSync(path.join(CLONE_DIR, '.git'))) {
    console.log(`[setup] local clone exists at ${CLONE_DIR}`);
    return;
  }
  fs.rmSync(CLONE_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(CLONE_DIR), { recursive: true });
  fs.cpSync(TEMPLATE_DIR, CLONE_DIR, {
    recursive: true,
    filter: (src) => !src.includes('node_modules') && !src.includes('.git'),
  });

  run('git', ['init', '-b', 'main'], { cwd: CLONE_DIR });
  const globalName = tryRun('git', ['config', '--global', 'user.name']).stdout || 'Symphony Stand';
  const globalEmail = tryRun('git', ['config', '--global', 'user.email']).stdout || 'stand@localhost';
  run('git', ['config', 'user.name', globalName], { cwd: CLONE_DIR });
  run('git', ['config', 'user.email', globalEmail], { cwd: CLONE_DIR });
  run('git', ['add', '-A'], { cwd: CLONE_DIR });
  run('git', ['commit', '-m', 'chore: initial demo repo with WORKFLOW.md contract and passing baseline tests'], {
    cwd: CLONE_DIR,
  });
  const remote = `git@github.com:${REPO}.git`;
  run('git', ['remote', 'add', 'origin', remote], { cwd: CLONE_DIR });
  const remoteMain = tryRun('git', ['ls-remote', '--exit-code', 'origin', 'refs/heads/main']);
  if (remoteMain.status !== 0 || !remoteMain.stdout) {
    run('git', ['push', '-u', 'origin', 'main'], { cwd: CLONE_DIR });
  }
  tryRun('gh', ['repo', 'edit', REPO, '--default-branch', 'main']);
  const verifyRemoteMain = tryRun('git', ['ls-remote', '--exit-code', 'origin', 'refs/heads/main']);
  if (verifyRemoteMain.status !== 0 || !verifyRemoteMain.stdout) {
    throw new Error(`Failed to publish main branch to ${REPO}`);
  }
  console.log(`[setup] pushed template to ${REPO} main from ${CLONE_DIR}`);
}

function ensureLabels() {
  const labels = [
    ['ai-ready', '0E8A16', 'Eligible for autonomous orchestrator execution'],
    ['ai-in-progress', 'FBCA04', 'Claimed by an active orchestrator worker'],
    ['human-review', '1D76DB', 'Handed off as a Pull Request for mandatory human review'],
    ['blocked', 'B60205', 'Agent could not satisfy validation; raw diagnostic attached'],
    ['human-only', '5319E7', 'Excluded from autonomous execution by intake filter'],
    ['archive', 'C5DEF5', 'Numbering placeholder'],
  ];
  const existing = JSON.parse(run('gh', ['label', 'list', '--repo', REPO, '--json', 'name', '--limit', '100']).stdout);
  const names = new Set(existing.map((l) => l.name));
  for (const [name, color, description] of labels) {
    if (names.has(name)) continue;
    run('gh', ['label', 'create', name, '--repo', REPO, '--color', color, '--description', description]);
  }
}

function listAllIssues() {
  return JSON.parse(
    run('gh', ['issue', 'list', '--repo', REPO, '--state', 'all', '--limit', '200', '--json', 'number,title,closed']).stdout,
  );
}

function ensureSeededIssues() {
  const all = listAllIssues();
  const placeholders = all.filter((i) => i.title.startsWith(SEED_ISSUE.titlePrefix));
  for (const placeholder of placeholders) {
    if (!placeholder.closed) {
      run('gh', ['issue', 'close', String(placeholder.number), '--repo', REPO]);
    }
  }
  if (placeholders.length === 40) {
    console.log('[setup] 40 placeholder issues already present');
    return;
  }
  const maxNum = all.reduce((max, i) => Math.max(max, i.number), 0);
  if (maxNum > 40 || all.length > placeholders.length) {
    throw new Error(
      `Cannot seed placeholders: repo already has non-placeholder issues (max #${maxNum}, total ${all.length}, placeholders ${placeholders.length})`,
    );
  }
  console.log(`[setup] seeding closed placeholder issues ${maxNum + 1}..40 to align numbering at #41`);
  for (let n = maxNum + 1; n <= 40; n += 1) {
    const url = run('gh', [
      'issue',
      'create',
      '--repo',
      REPO,
      '--title',
      `${SEED_ISSUE.titlePrefix} #${n}`,
      '--body',
      SEED_ISSUE.body,
      '--label',
      SEED_ISSUE.labels[0],
    ]).stdout;
    const createdNumber = Number(url.split('/').pop());
    if (createdNumber !== n) {
      throw new Error(`Expected placeholder #${n}, got #${createdNumber}`);
    }
    run('gh', ['issue', 'close', String(createdNumber), '--repo', REPO]);
  }
}

function createIssueIfMissing(issue) {
  const existing = listAllIssues().find((i) => i.title === issue.title);
  if (existing) return existing.number;
  const args = ['issue', 'create', '--repo', REPO, '--title', issue.title, '--body', issue.body];
  for (const label of issue.labels) args.push('--label', label);
  const url = run('gh', args).stdout;
  const number = Number(url.split('/').pop());
  console.log(`[setup] created issue #${number}: ${issue.title}`);
  return number;
}

function main() {
  ensureRepo();
  prepareLocalClone();
  ensureLabels();
  ensureSeededIssues();

  for (const issue of ISSUES) {
    const num = createIssueIfMissing(issue);
    if (num !== issue.number) {
      throw new Error(`Expected ${issue.title} to be issue #${issue.number}, got #${num}`);
    }
  }
  for (const issue of ISSUES) {
    const found = listAllIssues().find((i) => i.number === issue.number);
    if (!found || found.title !== issue.title) {
      throw new Error(`Numbering mismatch for #${issue.number}: expected "${issue.title}"`);
    }
  }

  console.log(`[setup] ready: repo=${REPO} clone=${CLONE_DIR}`);
  console.log('[setup] issues #41–#44 created; #45 will be created automatically by the recovery phase script.');
}

main();
