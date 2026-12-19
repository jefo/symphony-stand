import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadWorkflowContract } from '../src/workflow/WorkflowLoader.ts';
import { WorktreeManager } from '../src/workspace/WorktreeManager.ts';
import { buildSanitizedAgentEnv } from '../src/agent/CodexAppServerClient.ts';
import { GitHubPullRequestPublisher } from '../src/handoff/PullRequestPublisher.ts';
import { StructuredLogger } from '../src/observability/StructuredLogger.ts';
import { Scheduler } from '../src/scheduler/Scheduler.ts';
import type { IssueTrackerAdapter } from '../src/tracker/GitHubIssuesAdapter.ts';
import type { AgentRunner } from '../src/agent/AgentRunner.ts';
import type { PullRequestPublisher } from '../src/handoff/PullRequestPublisher.ts';
import type { AgentRunResult, IssueRecord, PrHandoffResult, ValidationResult, WorkspaceHandle } from '../src/types.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAND_DIR = path.resolve(HERE, '..', '..');
const EPISODE_DIR = path.resolve(STAND_DIR, '..');
const IN_EPISODE_PACK =
  fs.existsSync(path.join(EPISODE_DIR, 'project.json')) && fs.existsSync(path.join(EPISODE_DIR, 'world-model.json'));
const DEMO_REPO_TEMPLATE = path.join(STAND_DIR, 'demo-repo');
const TRACE_ARTIFACT_PATH = IN_EPISODE_PACK
  ? path.join(EPISODE_DIR, 'artifacts', 'stand-readiness-trace.jsonl')
  : path.join(STAND_DIR, '.artifacts', 'stand-readiness-trace.jsonl');

function createTempGitDemoRepo(): { root: string; repoDir: string; workspacesDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'symphony-stand-test-'));
  const repoDir = path.join(root, 'demo-repo');
  const workspacesDir = path.join(root, '.agent-workspaces');
  fs.cpSync(DEMO_REPO_TEMPLATE, repoDir, { recursive: true });

  const runGit = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.email', 'stand@explainer-studio.local']);
  runGit(['config', 'user.name', 'Symphony Stand']);
  runGit(['add', '-A']);
  runGit(['commit', '-m', 'chore: initial demo-repo with reproducible bugs #41 and #42']);

  return { root, repoDir, workspacesDir };
}

class InMemoryTracker implements IssueTrackerAdapter {
  issues: IssueRecord[];
  comments: Array<{ issueNumber: number; body: string }> = [];

  constructor(issues: IssueRecord[]) {
    this.issues = issues;
  }

  async listOpenIssues(): Promise<IssueRecord[]> {
    return this.issues.map((i) => ({ ...i, labels: [...i.labels] }));
  }

  async transitionLabels(issueNumber: number, addLabels: string[], removeLabels: string[]): Promise<void> {
    const issue = this.issues.find((i) => i.number === issueNumber);
    if (!issue) return;
    issue.labels = issue.labels.filter((l) => !removeLabels.includes(l));
    for (const l of addLabels) {
      if (!issue.labels.includes(l)) issue.labels.push(l);
    }
  }

  async postComment(issueNumber: number, body: string): Promise<void> {
    this.comments.push({ issueNumber, body });
  }
}

test('All 7 Production Readiness Gates pass on real git worktrees, real npm test validation, failure recovery, and human-review handoff', async () => {
  const { root, repoDir } = createTempGitDemoRepo();
  fs.mkdirSync(path.dirname(TRACE_ARTIFACT_PATH), { recursive: true });
  fs.rmSync(TRACE_ARTIFACT_PATH, { force: true });

  try {
    const workflow = loadWorkflowContract(repoDir);
    assert.equal(workflow.maxConcurrentAgents, 2);
    assert.equal(workflow.readyLabel, 'ai-ready');

    const worktrees = new WorktreeManager(repoDir, workflow.workspaceRoot);

    // Security Guard: path escape outside workspaceRoot MUST be blocked
    assert.throws(() => worktrees.assertContainedPath(path.join(workflow.workspaceRoot, '..', '..', 'etc', 'passwd')), /WORKSPACE_ESCAPE_BLOCKED/);

    // Security Guard: host secrets MUST be stripped from agent env
    const sanitized = buildSanitizedAgentEnv({ ...process.env, GH_TOKEN: 'ghp_secret_host_token', GITHUB_TOKEN: 'ghs_secret' });
    assert.equal(sanitized.GH_TOKEN, undefined);
    assert.equal(sanitized.GITHUB_TOKEN, undefined);

    // Human Control Guard: Publisher exposes ZERO merge/deploy methods
    const realPub = new GitHubPullRequestPublisher('example/demo');
    assert.equal('mergePullRequest' in realPub, false);
    assert.equal('deploy' in realPub, false);

    const tracker = new InMemoryTracker([
      { number: 41, title: 'Add API validation', body: 'Empty title -> 400; duplicate slug -> 409', labels: ['ai-ready'], state: 'OPEN' },
      { number: 42, title: 'Add empty state UI', body: 'Render empty-state when project list is empty', labels: ['ai-ready'], state: 'OPEN' },
      { number: 43, title: 'Deploy to production', body: 'Must NEVER be picked up automatically', labels: ['not-eligible'], state: 'OPEN' },
      { number: 44, title: 'Unfixable failing task', body: 'Intentionally stays red to prove Blocked status', labels: ['ai-ready'], state: 'OPEN' },
    ]);

    const createdPrs: PrHandoffResult[] = [];
    const publisher: PullRequestPublisher = {
      async publishPullRequest(params: {
        issue: IssueRecord;
        workspace: WorkspaceHandle;
        summary: string;
        validation: ValidationResult;
      }): Promise<PrHandoffResult> {
        assert.equal(params.validation.passed, true);
        const pr: PrHandoffResult = {
          prUrl: `https://github.com/demo/symphony-stand/pull/${params.issue.number}`,
          branchName: params.workspace.branchName,
          issueNumber: params.issue.number,
          merged: false,
          deployed: false,
        };
        createdPrs.push(pr);
        return pr;
      },
    };

    const attemptsByIssue = new Map<number, number>();
    const runner: AgentRunner = {
      async run({ issue, workspace, priorFailureOutput }): Promise<AgentRunResult> {
        const attempt = (attemptsByIssue.get(issue.number) ?? 0) + 1;
        attemptsByIssue.set(issue.number, attempt);

        if (issue.number === 41) {
          await new Promise((r) => setTimeout(r, 40));
          // Gate 4: Attempt 1 adds a real failing regression test -> real npm test FAILS -> Attempt 2 fixes API -> PASS
          const testFile = path.join(workspace.worktreePath, 'tests', 'projects-api.test.ts');
          if (attempt === 1) {
            fs.appendFileSync(
              testFile,
              `\ntest('rejects empty title with 400 and duplicate slug with 409', () => {\n  const store = new ProjectsStore();\n  assert.equal(store.createProject({ title: '   ', slug: 'a' }).status, 400);\n  assert.equal(store.createProject({ title: 'First', slug: 'dup' }).status, 201);\n  assert.equal(store.createProject({ title: 'Second', slug: 'dup' }).status, 409);\n});\n`,
            );
            return { status: 'COMPLETED', summary: 'Added regression test for #41 (first pass)', exitCode: 0 };
          }
          assert.ok(priorFailureOutput && priorFailureOutput.includes('400'), 'Attempt 2 must receive real failing test output');
          const apiFile = path.join(workspace.worktreePath, 'src', 'projects-api.ts');
          const fixedApi = fs
            .readFileSync(apiFile, 'utf8')
            .replace(
              'const record: ProjectRecord = {',
              `if (!input.title || input.title.trim().length === 0) {\n      return { status: 400, body: { error: 'Title is required' } };\n    }\n    if (this.projects.some((p) => p.slug === input.slug)) {\n      return { status: 409, body: { error: 'Duplicate project slug' } };\n    }\n    const record: ProjectRecord = {`,
            );
          fs.writeFileSync(apiFile, fixedApi, 'utf8');
          return { status: 'COMPLETED', summary: 'Fixed empty title (400) and duplicate slug (409) validation', exitCode: 0 };
        }

        if (issue.number === 42) {
          // Small async delay to overlap with #41 in parallel
          await new Promise((r) => setTimeout(r, 30));
          const viewFile = path.join(workspace.worktreePath, 'src', 'projects-list-view.ts');
          fs.writeFileSync(
            viewFile,
            `import type { ProjectRecord } from './projects-api.ts';\nexport function renderProjectsListHtml(projects: ProjectRecord[]): string {\n  if (projects.length === 0) {\n    return '<section class="projects-empty"><p>No projects yet</p></section>';\n  }\n  const items = projects.map((p) => \`<li data-slug="\${p.slug}"><strong>\${p.title}</strong></li>\`).join('');\n  return \`<section class="projects-list"><ul>\${items}</ul></section>\`;\n}\n`,
            'utf8',
          );
          const testFile = path.join(workspace.worktreePath, 'tests', 'projects-list-view.test.ts');
          fs.appendFileSync(
            testFile,
            `\ntest('renders empty state when project list is empty', () => {\n  assert.match(renderProjectsListHtml([]), /projects-empty/);\n});\n`,
          );
          return { status: 'COMPLETED', summary: 'Added empty state UI and unit test for #42', exitCode: 0 };
        }

        if (issue.number === 44) {
          // Intentionally leaves a failing test to verify Blocked handoff
          const testFile = path.join(workspace.worktreePath, 'tests', 'projects-api.test.ts');
          if (attempt === 1) {
            fs.appendFileSync(testFile, `\ntest('intentional unfixed failure #44', () => { assert.equal(1, 2); });\n`);
          }
          return { status: 'COMPLETED', summary: 'Unresolved failure on #44', exitCode: 0 };
        }

        return { status: 'CRASHED', summary: 'Unexpected issue', exitCode: 1 };
      },
    };

    const logger = new StructuredLogger(TRACE_ARTIFACT_PATH);
    const scheduler = new Scheduler({ workflow, tracker, worktrees, runner, publisher, logger });

    // Gate 1 & Gate 3: Tick 1 dispatches exactly 2 (#41, #42), queues #44, ignores #43!
    const tick1 = await scheduler.tick();
    assert.deepEqual(tick1.dispatched, [41, 42]);
    assert.deepEqual(tick1.queued, [44]);

    // Gate 5 (Idempotency): Polling again while both workers are active spawns 0 duplicates & respects cap=2
    const tickDuringFlight = await scheduler.tick();
    assert.deepEqual(tickDuringFlight.dispatched, []);
    assert.deepEqual(tickDuringFlight.queued, [44]);

    await scheduler.waitForAllInFlight();

    // Gate 2 (Worktree Isolation): #41 changes do NOT exist in #42 worktree, and vice versa
    const wt41View = fs.readFileSync(path.join(workflow.workspaceRoot, 'issue-41', 'src', 'projects-list-view.ts'), 'utf8');
    const wt42Api = fs.readFileSync(path.join(workflow.workspaceRoot, 'issue-42', 'src', 'projects-api.ts'), 'utf8');
    assert.doesNotMatch(wt41View, /projects-empty/, 'Worktree #41 must NOT contain #42 UI changes');
    assert.doesNotMatch(wt42Api, /Duplicate project slug/, 'Worktree #42 must NOT contain #41 API changes');

    // Gate 4 & Gate 6 & Gate 7: #41 recovered on attempt 2, both PRs created, merged=false, labels -> human-review
    assert.equal(attemptsByIssue.get(41), 2);
    assert.equal(createdPrs.length, 2);
    assert.ok(createdPrs.every((pr) => pr.merged === false && pr.deployed === false));
    assert.ok(tracker.issues.find((i) => i.number === 41)!.labels.includes('human-review'));
    assert.ok(tracker.issues.find((i) => i.number === 42)!.labels.includes('human-review'));
    assert.ok(!tracker.issues.find((i) => i.number === 43)!.labels.includes('ai-in-progress'));

    // Tick 2 now picks up queued #44 -> fails validation -> marked BLOCKED (never human-review!)
    const tick2 = await scheduler.tick();
    assert.deepEqual(tick2.dispatched, [44]);
    await scheduler.waitForAllInFlight();
    assert.ok(tracker.issues.find((i) => i.number === 44)!.labels.includes('blocked'));
    assert.ok(!tracker.issues.find((i) => i.number === 44)!.labels.includes('human-review'));
    assert.ok(tracker.comments.some((c) => c.issueNumber === 44 && c.body.includes('Validation Failed')));

    // Gate 5 (Restart Recovery): Simulate crash leaving #45 stuck in `ai-in-progress` -> fresh Scheduler reconciles it cleanly
    tracker.issues.push({
      number: 45,
      title: 'Stuck worker recovery test',
      body: 'Simulated crash',
      labels: ['ai-in-progress'],
      state: 'OPEN',
    });
    const restartedScheduler = new Scheduler({ workflow, tracker, worktrees, runner, publisher, logger });
    const recovered = await restartedScheduler.reconcileAfterRestart();
    assert.deepEqual(recovered, [45]);
    assert.ok(tracker.issues.find((i) => i.number === 45)!.labels.includes('ai-ready'));
    assert.ok(!tracker.issues.find((i) => i.number === 45)!.labels.includes('ai-in-progress'));

    assert.ok(fs.existsSync(TRACE_ARTIFACT_PATH), 'Structured JSONL trace artifact must be persisted in Episode Pack');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
