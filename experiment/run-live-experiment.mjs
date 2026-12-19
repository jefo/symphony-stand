#!/usr/bin/env node
/**
 * Runs the LIVE stand experiment against a real GitHub repo and real Codex App Server:
 *
 *   Phase A: issues #41/#42/#43/#44 -> parallel #41/#42, #43 excluded, #44 queued then Blocked.
 *   Phase B: issue #45 -> orchestrator killed mid-session -> restart reconcile -> requeued -> PR.
 *
 * Usage:
 *   node run-live-experiment.mjs --repo=jefo/symphony-stand-demo [--trace=<path>]
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RECOVERY_ISSUE } from './issues.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAND_DIR = path.resolve(HERE, '..');
const ORCHESTRATOR_DIR = path.join(STAND_DIR, 'orchestrator');
const ORCHESTRATOR_ENTRY = path.join(ORCHESTRATOR_DIR, 'src', 'main.ts');
const EPISODE_DIR = path.resolve(STAND_DIR, '..');
const IN_EPISODE_PACK =
  fs.existsSync(path.join(EPISODE_DIR, 'project.json')) && fs.existsSync(path.join(EPISODE_DIR, 'world-model.json'));
const ARTIFACTS_DIR = IN_EPISODE_PACK ? path.join(EPISODE_DIR, 'artifacts') : path.join(STAND_DIR, 'artifacts');

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const REPO = arg('repo', 'jefo/symphony-stand-demo');
const CLONE_DIR = path.resolve(arg('clone-dir', path.join(STAND_DIR, '.live', 'demo-repo')));
const TRACE_PATH = path.resolve(arg('trace', path.join(ARTIFACTS_DIR, 'stand-live-trace.jsonl')));
const POLL_MS = Number(arg('poll-ms', '2500'));
const KILL_HOLD_MS = Number(arg('kill-hold-ms', '1200'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runSync(command, args, options = {}) {
  const res = spawnSync(command, args, { encoding: 'utf8', env: process.env, ...options });
  if (res.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (exit ${res.status}):\n${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? '').trim();
}

function orchestratorArgs() {
  return [
    ORCHESTRATOR_ENTRY,
    `--repo=${REPO}`,
    `--repo-root=${CLONE_DIR}`,
    '--drain',
    `--poll-ms=${POLL_MS}`,
    `--log=${TRACE_PATH}`,
  ];
}

function readTraceEvents(tracePath) {
  if (!fs.existsSync(tracePath)) return [];
  return fs
    .readFileSync(tracePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function issueByTitle(title) {
  const raw = runSync('gh', [
    'issue',
    'list',
    '--repo',
    REPO,
    '--state',
    'all',
    '--limit',
    '200',
    '--json',
    'number,title,state,labels',
  ]);
  const all = JSON.parse(raw);
  return all.find((i) => i.title === title) ?? null;
}

function ensureRecoveryIssue() {
  const existing = issueByTitle(RECOVERY_ISSUE.title);
  if (existing) {
    if (existing.state !== 'OPEN') {
      runSync('gh', ['issue', 'reopen', String(existing.number), '--repo', REPO]);
    }
    return existing.number;
  }
  const args = ['issue', 'create', '--repo', REPO, '--title', RECOVERY_ISSUE.title, '--body', RECOVERY_ISSUE.body];
  for (const label of RECOVERY_ISSUE.labels) args.push('--label', label);
  const url = runSync('gh', args);
  const number = Number(url.split('/').pop());
  console.log(`[recovery] created issue #${number}`);
  return number;
}

async function waitForTraceEvent(tracePath, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = readTraceEvents(tracePath).find(predicate);
    if (match) return match;
    await sleep(200);
  }
  throw new Error('Timed out waiting for trace event');
}

async function phaseA() {
  console.log('[phase A] running orchestrator until backlog drains (issues #41–#44)');
  const res = spawnSync(process.execPath, orchestratorArgs(), {
    cwd: ORCHESTRATOR_DIR,
    env: process.env,
    stdio: 'inherit',
    timeout: 15 * 60_000,
  });
  if (res.status !== 0) {
    throw new Error(`Phase A orchestrator exited with status ${res.status}`);
  }
}

async function phaseB() {
  const issueNumber = ensureRecoveryIssue();
  console.log(`[recovery] starting orchestrator to kill it mid-flight on issue #${issueNumber}`);
  const logFile = path.join(path.dirname(TRACE_PATH), 'stand-live-recovery-run1.log');
  fs.writeFileSync(logFile, '');
  const outFd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, orchestratorArgs(), {
    cwd: ORCHESTRATOR_DIR,
    env: process.env,
    detached: true,
    stdio: ['ignore', outFd, outFd],
  });

  const startedEvent = await waitForTraceEvent(
    TRACE_PATH,
    (ev) => ev.event === 'AGENT_ATTEMPT_START' && ev.issueNumber === issueNumber,
    120_000,
  );
  await sleep(KILL_HOLD_MS);
  const killedAt = new Date().toISOString();
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (err) {
    console.error('[recovery] group kill error:', err.message);
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
  await new Promise((resolve) => child.once('exit', () => resolve()));
  fs.closeSync(outFd);
  console.log(`[recovery] killed orchestrator process group mid-session at ${killedAt} (issue #${issueNumber})`);

  const recoveryEventPath = path.join(path.dirname(TRACE_PATH), 'stand-live-recovery-event.json');
  fs.writeFileSync(
    recoveryEventPath,
    `${JSON.stringify(
      {
        issueNumber,
        killedAt,
        signal: 'SIGKILL',
        processGroupPid: child.pid,
        phaseBAttemptStartedAt: startedEvent.ts,
        expectedRecovery: 'reconcile ai-in-progress -> ai-ready, requeue without duplicate workers, complete with one PR',
      },
      null,
      2,
    )}\n`,
  );

  await sleep(1_000);
  console.log(`[recovery] restarting orchestrator; expecting reconcile of issue #${issueNumber} and completion`);
  const res = spawnSync(process.execPath, orchestratorArgs(), {
    cwd: ORCHESTRATOR_DIR,
    env: process.env,
    stdio: 'inherit',
    timeout: 15 * 60_000,
  });
  if (res.status !== 0) {
    throw new Error(`Recovery orchestrator exited with status ${res.status}`);
  }
}

async function main() {
  if (!fs.existsSync(path.join(CLONE_DIR, '.git'))) {
    throw new Error(`Missing live clone at ${CLONE_DIR}. Run setup-demo-repo.mjs first.`);
  }
  fs.mkdirSync(path.dirname(TRACE_PATH), { recursive: true });
  fs.rmSync(TRACE_PATH, { force: true });
  fs.rmSync(path.join(path.dirname(TRACE_PATH), 'stand-live-recovery-event.json'), { force: true });

  await phaseA();
  await phaseB();
  console.log(`[done] live trace written to ${TRACE_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
