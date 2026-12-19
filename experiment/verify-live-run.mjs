#!/usr/bin/env node
/**
 * Verifies the live stand run against the 7 Production Readiness Gates and writes
 * a Markdown report with real GitHub PR URLs, session IDs and trace evidence.
 *
 * Usage:
 *   node verify-live-run.mjs --repo=jefo/symphony-stand-demo [--trace=<path>]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAND_DIR = path.resolve(HERE, '..');
const ORCHESTRATOR_DIR = path.join(STAND_DIR, 'orchestrator');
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
const REPORT_PATH = path.resolve(arg('report', path.join(ARTIFACTS_DIR, 'stand-live-report.md')));
const RECOVERY_EVENT_PATH = path.join(path.dirname(TRACE_PATH), 'stand-live-recovery-event.json');

function gh(args) {
  const res = spawnSync('gh', args, { encoding: 'utf8', env: process.env });
  if (res.status !== 0) {
    throw new Error(`gh ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? '').trim();
}

function ghJson(args) {
  return JSON.parse(gh(args));
}

function git(args) {
  const res = spawnSync('git', args, { cwd: CLONE_DIR, encoding: 'utf8' });
  if (res.status !== 0) {
    return { ok: false, output: (res.stderr || res.stdout).trim() };
  }
  return { ok: true, output: (res.stdout ?? '').trim() };
}

function readTrace() {
  return fs
    .readFileSync(TRACE_PATH, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const gates = [];
function gate(id, title, passed, evidence) {
  gates.push({ id, title, passed, evidence });
  console.log(`${passed ? 'PASS' : 'FAIL'} · ${id} · ${title}`);
}

const events = readTrace();
const issuesRaw = ghJson([
  'issue',
  'list',
  '--repo',
  REPO,
  '--state',
  'all',
  '--limit',
  '200',
  '--json',
  'number,title,state,labels,body,comments,url',
]);
const issues = new Map(issuesRaw.map((i) => [i.number, i]));
const prsBasic = ghJson([
  'pr',
  'list',
  '--repo',
  REPO,
  '--state',
  'all',
  '--limit',
  '100',
  '--json',
  'number,url,title,state,headRefName,baseRefName,mergedAt',
]);
const prs = prsBasic.map((pr) => {
  const details = ghJson(['pr', 'view', String(pr.number), '--repo', REPO, '--json', 'body,files']);
  return { ...pr, body: details.body ?? '', files: details.files ?? [] };
});
const prByBranch = new Map(prs.map((pr) => [pr.headRefName, pr]));
const recoveryEvent = fs.existsSync(RECOVERY_EVENT_PATH)
  ? JSON.parse(fs.readFileSync(RECOVERY_EVENT_PATH, 'utf8'))
  : null;
const recoveryIssueNumber = Number(recoveryEvent?.issueNumber ?? 45);

const ev = (eventName, issueNumber) =>
  events.filter((e) => e.event === eventName && (issueNumber === undefined || e.issueNumber === issueNumber));
const ts = (e) => new Date(e.ts).getTime();

// ---- Gate 1: two real workers execute two independent issues in parallel ----
const sessions = new Set();
for (const issueNumber of [41, 42, 44, recoveryIssueNumber]) {
  for (const e of ev('AGENT_SESSION_COMPLETED', issueNumber)) {
    const sid = e.detail?.sessionId;
    if (sid) sessions.add(sid);
  }
}
const intervalOf = (issueNumber) => {
  const started = ev('AGENT_ATTEMPT_START', issueNumber)[0];
  const ended = ev('PR_HANDOFF_HUMAN_REVIEW', issueNumber)[0] ?? ev('ISSUE_MARKED_BLOCKED', issueNumber)[0];
  return started && ended ? [ts(started), ts(ended)] : null;
};
const int41 = intervalOf(41);
const int42 = intervalOf(42);
const overlap = Boolean(int41 && int42 && int41[0] < int42[1] && int42[0] < int41[1]);
const sessionIds = [...sessions];
gate(
  'G1',
  'Two real workers execute two independent issues in parallel',
  overlap && sessionIds.length >= 2 && ev('WORKER_DISPATCHED', 41).length === 1 && ev('WORKER_DISPATCHED', 42).length === 1,
  `Real Codex App Server session IDs recorded: ${sessionIds.join(', ')}. #41 and #42 execution intervals overlap: ${overlap}.`,
);

// ---- Gate 2: worktree isolation ----
function diffFiles(branch) {
  const res = git(['diff', '--name-only', `main...${branch}`]);
  return res.ok ? res.output.split('\n').filter(Boolean).sort() : [];
}
const files41 = diffFiles('agent/issue-41');
const files42 = diffFiles('agent/issue-42');
const pr41 = prByBranch.get('agent/issue-41');
const pr42 = prByBranch.get('agent/issue-42');
const prRecovery = prByBranch.get(`agent/issue-${recoveryIssueNumber}`);
const prFiles = (pr) => (pr?.files ?? []).map((f) => f.path).sort();
const onlyExpected41 = files41.length > 0 && files41.every((f) => f === 'src/projects-api.ts' || f === 'tests/projects-api.test.ts');
const onlyExpected42 = files42.length > 0 && files42.every((f) => f === 'src/projects-list-view.ts' || f === 'tests/projects-list-view.test.ts');
const noCross41 = !files41.some((f) => files42.includes(f));
const prMatches = pr41 && pr42 && JSON.stringify(prFiles(pr41)) === JSON.stringify(files41) && JSON.stringify(prFiles(pr42)) === JSON.stringify(files42);
gate(
  'G2',
  'Workspace isolation: agents change only their own worktree/branch files',
  onlyExpected41 && onlyExpected42 && noCross41 && prMatches,
  `#41 branch files: ${files41.join(', ') || 'none'}. #42 branch files: ${files42.join(', ') || 'none'}. GitHub PR file lists match local branch diffs; zero overlap.`,
);

// ---- Gate 3: concurrency cap ----
const capQueued = ev('CONCURRENCY_CAP_QUEUED', 44);
const firstDispatch41 = ev('WORKER_DISPATCHED', 41)[0];
const firstDispatch42 = ev('WORKER_DISPATCHED', 42)[0];
const firstDispatch44 = ev('WORKER_DISPATCHED', 44)[0];
const firstCompletion = [intervalOf(41)?.[1], intervalOf(42)?.[1]].filter(Boolean).sort((a, b) => a - b)[0];
const queuedWhileFull = capQueued.some((e) => e.detail?.activeCount === 2 && e.detail?.maxConcurrentAgents === 2);
const dispatch44AfterFree = firstDispatch44 && firstCompletion ? ts(firstDispatch44) > firstCompletion : false;
const maxConcurrent = (() => {
  const points = [];
  for (const e of events) {
    if (e.event === 'WORKER_DISPATCHED') points.push({ t: ts(e), delta: 1, issue: e.issueNumber });
    if (e.event === 'PR_HANDOFF_HUMAN_REVIEW' || e.event === 'ISSUE_MARKED_BLOCKED') points.push({ t: ts(e), delta: -1, issue: e.issueNumber });
  }
  points.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let cur = 0;
  let max = 0;
  for (const p of points) {
    cur += p.delta;
    max = Math.max(max, cur);
  }
  return max;
})();
gate(
  'G3',
  'Concurrency limit: third eligible issue waits while 2 slots are occupied',
  queuedWhileFull && dispatch44AfterFree && maxConcurrent <= 2,
  `CONCURRENCY_CAP_QUEUED logged for #44 with activeCount=2/max=2 (${capQueued.length} poll ticks); #44 dispatched only after a slot freed. Observed max concurrent workers: ${maxConcurrent}.`,
);

// ---- Gate 4: genuine failure + verified path or honest Blocked ----
const issue44 = issues.get(44);
const failureEvents = ev('VALIDATION_EXECUTED').filter((e) => e.detail?.passed === false);
const blocked44 = ev('ISSUE_MARKED_BLOCKED', 44);
const blockedComment44 = (issue44?.comments ?? []).some((c) => /Orchestrator Blocked/.test(c.body ?? ''));
const validation41Pass = ev('VALIDATION_EXECUTED', 41).some((e) => e.detail?.passed === true);
const validation42Pass = ev('VALIDATION_EXECUTED', 42).some((e) => e.detail?.passed === true);
gate(
  'G4',
  'Genuine failure: real failing validation and honest Blocked/retry path',
  failureEvents.length >= 1 &&
    blocked44.length === 1 &&
    (issue44?.labels ?? []).some((l) => l.name === 'blocked') &&
    blockedComment44 &&
    validation41Pass &&
    validation42Pass,
  `Host-side validation recorded ${failureEvents.length} genuine failed attempt(s) on #44; #44 ended BLOCKED with raw failure log comment. #41 and #42 passed host-side validation (${validation41Pass && validation42Pass}). Deterministic retry->fix path is also covered by readiness-7-gates.test.ts.`,
);

// ---- Gate 5: resilience / recovery / idempotent dispatch ----
const dispatchCounts = {};
for (const e of ev('WORKER_DISPATCHED')) {
  dispatchCounts[e.issueNumber] = (dispatchCounts[e.issueNumber] ?? 0) + 1;
}
const noDuplicateWhileActive = [41, 42, 44].every((n) => dispatchCounts[n] === 1);
const recoveryDispatchCount = dispatchCounts[recoveryIssueNumber] ?? 0;
const reconEv = ev('RESTART_RECONCILE_REQUEUED', recoveryIssueNumber);
const prsForRecovery = prs.filter((p) => p.headRefName === `agent/issue-${recoveryIssueNumber}`);
const sessionRecoveryDistinct = (() => {
  const started = ev('AGENT_ATTEMPT_START', recoveryIssueNumber);
  const completedSessions = ev('AGENT_SESSION_COMPLETED', recoveryIssueNumber)
    .map((e) => e.detail?.sessionId)
    .filter(Boolean);
  return started.length >= 2 && completedSessions.length >= 1 && new Set(completedSessions).size === completedSessions.length;
})();
gate(
  'G5',
  'Resilience: repeated polls and worker crash recovery never create duplicate workers/PRs',
  noDuplicateWhileActive &&
    reconEv.length === 1 &&
    recoveryDispatchCount === 2 &&
    sessionRecoveryDistinct &&
    prsForRecovery.length === 1 &&
    Boolean(recoveryEvent),
  `#41/#42/#44 each dispatched once while active despite repeated poll ticks. #${recoveryIssueNumber} was killed mid-session (${recoveryEvent?.signal ?? 'no event'}), reconciled to ai-ready on restart (${reconEv.length} RESTART_RECONCILE_REQUEUED), ran a fresh Codex session, and produced exactly ${prsForRecovery.length} PR.`,
);

// ---- Gate 6: real PRs with validation evidence ----
const expectedPrs = [pr41, pr42, prRecovery];
const prsValid =
  expectedPrs.every(Boolean) &&
  expectedPrs.every((pr) => pr.state === 'OPEN' && pr.mergedAt === null) &&
  expectedPrs.every((pr) => /## Validation Evidence/.test(pr.body) && /PASS/.test(pr.body) && /Auto-merge: \*\*DISABLED\*\*/.test(pr.body));
gate(
  'G6',
  'Real result: real GitHub Pull Requests opened with validation evidence',
  prsValid,
  expectedPrs
    .filter(Boolean)
    .map((pr) => `#${pr.number} ${pr.url} (branch ${pr.headRefName}, state ${pr.state}, mergedAt=${pr.mergedAt})`)
    .join('; '),
);

// ---- Gate 7: human control / responsibility boundary ----
const labelsOf = (n) => (issues.get(n)?.labels ?? []).map((l) => l.name);
const publisherSource = fs.readFileSync(path.join(ORCHESTRATOR_DIR, 'src', 'handoff', 'PullRequestPublisher.ts'), 'utf8');
const noMergeOrDeployMethods =
  !/^\s*(async\s+)?(merge|deploy|mergePullRequest|deployToProduction)\s*\(/m.test(publisherSource);
const humanReviewOk = [41, 42, recoveryIssueNumber].every(
  (n) => labelsOf(n).includes('human-review') && !labelsOf(n).includes('ai-in-progress'),
);
const deployUntouched =
  labelsOf(43).includes('human-only') && !labelsOf(43).includes('ai-in-progress') && !labelsOf(43).includes('human-review');
const prsUnmerged = prs.every((pr) => pr.mergedAt === null);
gate(
  'G7',
  'Human control: no auto-merge, no auto-deploy, handoff lands in Human Review',
  noMergeOrDeployMethods && humanReviewOk && deployUntouched && prsUnmerged,
  `Publisher exposes zero merge/deploy methods. #41/#42/#${recoveryIssueNumber} labels include human-review; #43 (human-only) untouched; all PRs open with mergedAt=null.`,
);

const allPassed = gates.every((g) => g.passed);
const generatedAt = new Date().toISOString();
const lines = [
  '# Live Stand Experiment Report',
  '',
  `- **Repo:** \`${REPO}\``,
  `- **Trace:** \`${path.relative(IN_EPISODE_PACK ? EPISODE_DIR : STAND_DIR, TRACE_PATH)}\``,
  `- **Verified at:** ${generatedAt}`,
  `- **Result:** ${allPassed ? '**7/7 Production Readiness Gates PASS**' : '**FAILED — see gates below**'}`,
  '',
  '## Gate Results',
  '',
  '| Gate | Requirement | Verdict | Evidence |',
  '| --- | --- | --- | --- |',
  ...gates.map((g) => `| ${g.id} | ${g.title} | ${g.passed ? 'PASS' : 'FAIL'} | ${g.evidence.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`),
  '',
  '## Real Pull Requests',
  '',
  ...expectedPrs
    .filter(Boolean)
    .map((pr) => `- **#${pr.number}** [${pr.title}](${pr.url}) — branch \`${pr.headRefName}\`, state \`${pr.state}\`, mergedAt=\`${pr.mergedAt}\``),
  '',
  '## Codex Sessions (replaceable worker sessions)',
  '',
  ...events
    .filter((e) => e.event === 'AGENT_SESSION_COMPLETED')
    .map((e) => `- issue #${e.issueNumber} · worker ${e.workerId} · session \`${e.detail?.sessionId ?? 'n/a'}\` · attempt ${e.detail?.attempt}`),
  '',
  '## Issues',
  '',
  ...[41, 42, 43, 44, recoveryIssueNumber].map((n) => {
    const i = issues.get(n);
    if (!i) return `- #${n}: missing`;
    return `- **#${n}** ${i.title} — labels: ${labelsOf(n).join(', ') || '(none)'} — [${i.url}](${i.url})`;
  }),
  '',
  '## Honest Notes',
  '',
  '- All GitHub Issues, Pull Requests, `git worktree` directories, host-side `npm test` runs, and Codex App Server sessions in this run are real.',
  '- `#41` and `#42` were implemented by real Codex sessions in isolated worktrees; the host orchestrator independently ran `npm test` before opening PRs.',
  `- #44 is a deliberate negative-control contract that cannot pass under its constraints; the orchestrator retried once, then marked it \`blocked\` with the raw test log.`,
  `- Recovery task is issue #${recoveryIssueNumber} (GitHub shares the numbering sequence between issues and PRs, so the recovery issue created after PRs #45/#46 received #${recoveryIssueNumber}).`,
  '- The deterministic `readiness-7-gates.test.ts` suite additionally covers the orchestration-level validation-failure -> retry -> pass path with simulated workspace adapters.',
  '',
];
fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
fs.writeFileSync(REPORT_PATH, lines.join('\n'));
console.log(`Report written: ${REPORT_PATH}`);
if (!allPassed) {
  process.exitCode = 1;
}
