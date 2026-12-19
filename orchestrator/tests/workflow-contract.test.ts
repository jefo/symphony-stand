import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadWorkflowContract, parseWorkflowFrontmatter } from '../src/workflow/WorkflowLoader.ts';
import { buildSanitizedAgentEnv } from '../src/agent/CodexAppServerClient.ts';
import { workspaceHasChanges } from '../src/handoff/Validation.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEMO_REPO = path.resolve(HERE, '..', '..', 'demo-repo');

test('WORKFLOW.md contract parses runtime, concurrency, labels and validation commands', () => {
  const workflow = loadWorkflowContract(DEMO_REPO);
  assert.equal(workflow.trackerKind, 'github');
  assert.equal(workflow.baseBranch, 'main');
  assert.equal(workflow.maxConcurrentAgents, 2);
  assert.equal(workflow.maxRetries, 1);
  assert.equal(workflow.readyLabel, 'ai-ready');
  assert.equal(workflow.inProgressLabel, 'ai-in-progress');
  assert.equal(workflow.reviewLabel, 'human-review');
  assert.equal(workflow.blockedLabel, 'blocked');
  assert.equal(workflow.agentSandbox, 'workspace-write');
  assert.equal(workflow.agentTimeoutMs, 300_000);
  assert.equal(workflow.agentModel, null);
  assert.deepEqual(workflow.validationCommands, ['npm test']);
  assert.match(workflow.promptBody, /isolated `git worktree`/);
  assert.match(workflow.promptBody, /Do NOT run `git commit`/);
});

test('frontmatter parser supports nested maps, quoted values and lists', () => {
  const parsed = parseWorkflowFrontmatter(
    ['agent:', '  model: "gpt-test"', 'validation:', '  commands:', '    - npm test', '    - npm run typecheck'].join(
      '\n',
    ),
  );
  assert.equal(parsed.values.get('agent.model'), 'gpt-test');
  assert.deepEqual(parsed.lists.get('validation.commands'), ['npm test', 'npm run typecheck']);
});

test('agent env strips GitHub secrets and host config dirs, and isolates HOME', () => {
  const env = buildSanitizedAgentEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/host',
      GH_TOKEN: 'ghp_secret',
      GITHUB_TOKEN: 'ghs_secret',
      GH_CONFIG_DIR: '/home/host/.config/gh',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
    },
    '/tmp/isolated-home',
  );
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.GH_CONFIG_DIR, undefined);
  assert.equal(env.SSH_AUTH_SOCK, undefined);
  assert.equal(env.HOME, '/tmp/isolated-home');
  assert.equal(env.CODEX_HOME, '/tmp/isolated-home/.codex');
  assert.equal(env.PATH, '/usr/bin');
});

test('workspaceHasChanges detects uncommitted edits and commits ahead of base', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'symphony-changes-'));
  try {
    const git = (args: string[]) => {
      const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
    };
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    assert.equal(workspaceHasChanges(dir, 'main'), false);

    git(['checkout', '-b', 'agent/issue-1']);
    fs.writeFileSync(path.join(dir, 'new-file.ts'), 'export const x = 1;\n');
    assert.equal(workspaceHasChanges(dir, 'main'), true);

    git(['add', '-A']);
    git(['commit', '-m', 'change']);
    assert.equal(workspaceHasChanges(dir, 'main'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
