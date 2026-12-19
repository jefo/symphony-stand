import fs from 'node:fs';
import path from 'node:path';
import type { AgentSandboxMode, WorkflowConfig } from '../types.ts';

function unquote(value: string): string {
  return value.trim().replace(/^["']|["']$/g, '');
}

/**
 * Minimal deterministic YAML-subset parser for WORKFLOW.md frontmatter.
 * Supports nested maps (`agent.max_concurrent_agents: 2`) and string lists
 * (`validation.commands` -> `- npm test`). No third-party dependencies.
 */
export function parseWorkflowFrontmatter(frontmatter: string): {
  values: Map<string, string>;
  lists: Map<string, string[]>;
} {
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const stack: Array<{ indent: number; key: string }> = [];

  for (const rawLine of frontmatter.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (trimmed.startsWith('- ')) {
      const listPath = stack.map((s) => s.key).join('.');
      const item = unquote(trimmed.slice(2));
      const bucket = lists.get(listPath) ?? [];
      bucket.push(item);
      lists.set(listPath, bucket);
      continue;
    }

    const match = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    const rawValue = match[2].trim();

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    if (rawValue === '') {
      stack.push({ indent, key });
    } else {
      const valuePath = [...stack.map((s) => s.key), key].join('.');
      values.set(valuePath, unquote(rawValue));
    }
  }

  return { values, lists };
}

function parseSandbox(value: string | undefined): AgentSandboxMode {
  if (value === 'read-only' || value === 'danger-full-access' || value === 'workspace-write') {
    return value;
  }
  return 'workspace-write';
}

/**
 * Loads the repository-versioned WORKFLOW.md contract (YAML frontmatter + prompt body).
 * Mirrors OpenAI Symphony's branch-aware WORKFLOW.md pattern.
 */
export function loadWorkflowContract(repoRoot: string): WorkflowConfig {
  const workflowPath = path.join(repoRoot, 'WORKFLOW.md');
  if (!fs.existsSync(workflowPath)) {
    throw new Error(`WORKFLOW.md not found at ${workflowPath}`);
  }
  const raw = fs.readFileSync(workflowPath, 'utf8');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    throw new Error('WORKFLOW.md must start with YAML frontmatter delimited by ---');
  }

  const { values, lists } = parseWorkflowFrontmatter(match[1]);
  const promptBody = match[2].trim();

  const get = (key: string, fallback: string): string => values.get(key) ?? fallback;
  const getNumber = (key: string, fallback: number): number => {
    const parsed = Number(values.get(key));
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const commands = lists.get('validation.commands') ?? [];
  const relWorkspaceRoot = get('workspace.root', '../.agent-workspaces');
  const rawModel = values.get('agent.model')?.trim();

  return {
    trackerKind: 'github',
    baseBranch: get('tracker.base_branch', 'main'),
    maxConcurrentAgents: Math.max(1, Math.floor(getNumber('agent.max_concurrent_agents', 2)) || 2),
    maxRetries: Math.max(0, Math.floor(getNumber('agent.max_retries', 1))),
    readyLabel: get('workflow.ready_label', 'ai-ready'),
    inProgressLabel: get('workflow.in_progress_label', 'ai-in-progress'),
    reviewLabel: get('workflow.review_label', 'human-review'),
    blockedLabel: get('workflow.blocked_label', 'blocked'),
    workspaceRoot: path.resolve(repoRoot, relWorkspaceRoot),
    validationCommands: commands.length > 0 ? commands : ['npm test'],
    promptBody,
    agentModel: rawModel ? rawModel : null,
    agentSandbox: parseSandbox(values.get('agent.sandbox')),
    agentTimeoutMs: Math.max(10_000, getNumber('agent.timeout_ms', 300_000)),
  };
}
