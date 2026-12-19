export interface IssueRecord {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: 'OPEN' | 'CLOSED';
  url?: string;
}

export type AgentSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface WorkflowConfig {
  trackerKind: 'github';
  baseBranch: string;
  maxConcurrentAgents: number;
  maxRetries: number;
  readyLabel: string;
  inProgressLabel: string;
  reviewLabel: string;
  blockedLabel: string;
  workspaceRoot: string;
  validationCommands: string[];
  promptBody: string;
  agentModel: string | null;
  agentSandbox: AgentSandboxMode;
  agentTimeoutMs: number;
}

export interface WorkspaceHandle {
  issueNumber: number;
  branchName: string;
  worktreePath: string;
}

export interface AgentRunResult {
  status: 'COMPLETED' | 'CRASHED' | 'FAILED';
  summary: string;
  exitCode: number;
  stderr?: string;
  /** Codex App Server thread/session identifier (a replaceable worker session). */
  sessionId?: string;
}

export interface ValidationCommandResult {
  command: string;
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ValidationResult {
  passed: boolean;
  results: ValidationCommandResult[];
}

export interface PrHandoffResult {
  prUrl: string;
  branchName: string;
  issueNumber: number;
  merged: false; // Hard compile-time invariant: orchestrator NEVER auto-merges
  deployed: false; // Hard compile-time invariant: orchestrator NEVER auto-deploys
}

export interface OrchestratorEvent {
  ts: string;
  event: string;
  issueNumber?: number;
  workerId?: string;
  detail: Record<string, unknown>;
}
