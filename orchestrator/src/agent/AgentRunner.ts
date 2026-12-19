import type { AgentRunResult, IssueRecord, WorkflowConfig, WorkspaceHandle } from '../types.ts';
import { CodexAppServerClient } from './CodexAppServerClient.ts';

export interface AgentRunner {
  run(params: {
    workerId: string;
    issue: IssueRecord;
    workspace: WorkspaceHandle;
    workflow: WorkflowConfig;
    priorFailureOutput?: string | null;
  }): Promise<AgentRunResult>;
}

export class CodexAgentRunner implements AgentRunner {
  private readonly client: CodexAppServerClient;

  constructor(client?: CodexAppServerClient) {
    this.client = client ?? new CodexAppServerClient();
  }

  async run(params: {
    workerId: string;
    issue: IssueRecord;
    workspace: WorkspaceHandle;
    workflow: WorkflowConfig;
    priorFailureOutput?: string | null;
  }): Promise<AgentRunResult> {
    const prompt = [
      params.workflow.promptBody,
      '',
      `# Assigned GitHub Issue #${params.issue.number}: ${params.issue.title}`,
      params.issue.body,
      ...(params.priorFailureOutput
        ? [
            '',
            '# Previous Validation Failure (Fix Required)',
            'Your previous attempt failed repository validation. Inspect this raw output and fix the root cause:',
            '```',
            params.priorFailureOutput.slice(0, 2500),
            '```',
          ]
        : []),
    ].join('\n');

    return this.client.executeTask({
      worktreePath: params.workspace.worktreePath,
      prompt,
      model: params.workflow.agentModel,
      sandbox: params.workflow.agentSandbox,
      timeoutMs: params.workflow.agentTimeoutMs,
    });
  }
}
