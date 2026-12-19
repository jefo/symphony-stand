import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRunResult, AgentSandboxMode } from '../types.ts';

export const STRIPPED_HOST_SECRET_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITHUB_PAT',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'NPM_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_ACCESS_KEY_ID',
] as const;

export const STRIPPED_HOST_CONFIG_ENV = [
  'GH_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'SSH_AUTH_SOCK',
] as const;

/**
 * Builds the environment for the Codex App Server runtime.
 *
 * Security boundary:
 * - GitHub/deploy tokens are stripped from the child environment.
 * - Host credential/config directories (gh config, XDG config, git global
 *   config, ssh-agent socket) are removed from the environment.
 * - When `isolatedHome` is supplied, HOME points at a scratch directory that
 *   contains only the minimal Codex runtime config, never `~/.config/gh`,
 *   `~/.ssh` or shell history.
 */
export function buildSanitizedAgentEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  isolatedHome?: string,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of STRIPPED_HOST_SECRET_KEYS) {
    delete sanitized[key];
  }
  for (const key of STRIPPED_HOST_CONFIG_ENV) {
    delete sanitized[key];
  }
  if (isolatedHome) {
    sanitized.HOME = isolatedHome;
    sanitized.CODEX_HOME = path.join(isolatedHome, '.codex');
  }
  return sanitized;
}

/**
 * Creates a scratch HOME containing only the Codex runtime config/auth files.
 * This lets the app-server authenticate to its model provider without exposing
 * host GitHub credentials stored elsewhere in the real home directory.
 */
export function createIsolatedAgentHome(hostHome: string = os.homedir()): string {
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'symphony-agent-home-'));
  const sourceCodexDir = path.join(hostHome, '.codex');
  const targetCodexDir = path.join(isolatedHome, '.codex');
  fs.mkdirSync(targetCodexDir, { recursive: true, mode: 0o700 });

  // Only runtime config/auth files are copied; sessions/logs/plugins are not.
  for (const fileName of ['config.toml', 'auth.json', 'models.json']) {
    const source = path.join(sourceCodexDir, fileName);
    if (fs.existsSync(source)) {
      fs.copyFileSync(source, path.join(targetCodexDir, fileName));
      fs.chmodSync(path.join(targetCodexDir, fileName), 0o600);
    }
  }
  return isolatedHome;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface TurnLike {
  id: string;
  status: string;
  error?: { message?: string } | null;
  items?: Array<{ type?: string; text?: string; phase?: string }>;
}

interface CodexThreadStartResult {
  thread: { id: string; sessionId?: string };
}

interface CodexTurnStartResult {
  turn: TurnLike;
}

/**
 * Minimal JSON-RPC 2.0 client for `codex app-server --listen stdio://`.
 * One client instance owns one app-server process and one Codex thread/session.
 */
class JsonRpcAppServerConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private exited = false;
  private exitError: Error | null = null;
  private readonly notificationHandlers = new Set<(method: string, params: unknown) => void>();
  exitResolve!: () => void;
  readonly exitPromise: Promise<void>;

  constructor(env: NodeJS.ProcessEnv, cwd: string) {
    this.child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;

    this.exitPromise = new Promise<void>((resolve) => {
      this.exitResolve = resolve;
    });

    this.child.stderr.on('data', (chunk) => {
      this.stderrBuffer = `${this.stderrBuffer}${String(chunk)}`.slice(-8_000);
    });
    this.child.stdout.on('data', (chunk) => {
      this.stdoutBuffer += String(chunk);
      let newlineIndex = this.stdoutBuffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
        newlineIndex = this.stdoutBuffer.indexOf('\n');
        if (line) this.handleLine(line);
      }
    });
    this.child.on('error', (err) => {
      this.exitError = new Error(`Codex app-server spawn error: ${err.message}`);
      this.rejectAll(this.exitError);
      this.exited = true;
      this.exitResolve();
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      if (this.pending.size > 0) {
        const detail = this.stderrBuffer.trim();
        this.rejectAll(
          new Error(
            `Codex app-server exited before completing the turn (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail.slice(-600)}` : ''}`,
          ),
        );
      }
      this.exitResolve();
    });
  }

  get stderr(): string {
    return this.stderrBuffer.trim();
  }

  get isExited(): boolean {
    return this.exited;
  }

  get spawnError(): Error | null {
    return this.exitError;
  }

  onNotification(handler: (method: string, params: unknown) => void): void {
    this.notificationHandlers.add(handler);
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.exited) {
      return Promise.reject(this.exitError ?? new Error('Codex app-server already exited'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.exited) return;
    this.write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(message: unknown): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.rejectAll(new Error(`Failed writing to Codex app-server: ${detail}`));
    }
  }

  private rejectAll(error: Error): void {
    for (const [, pending] of this.pending) pending.reject(error);
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let message: {
      id?: number | string;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    // Response to one of our requests.
    if (message.id !== undefined && message.method === undefined) {
      if (typeof message.id !== 'number') return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(`Codex app-server error: ${message.error.message ?? 'unknown error'}`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // Server request requiring a client response (approval/permission requests).
    if (message.id !== undefined && message.method !== undefined) {
      // Approval policy is `never` and sandbox is workspace-write, so we never
      // grant escalation or host-side approvals from inside the agent runtime.
      if (message.method.includes('requestApproval') || message.method.includes('requestPermission')) {
        this.write({ jsonrpc: '2.0', id: message.id, result: { decision: 'decline' } });
      } else {
        this.respondError(message.id, -32601, `Unsupported server request: ${message.method}`);
      }
      return;
    }

    // Notification from the server.
    if (message.method !== undefined) {
      for (const handler of this.notificationHandlers) {
        handler(message.method, message.params);
      }
    }
  }

  kill(): void {
    if (this.exited) return;
    try {
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const force = setTimeout(() => {
      if (!this.exited) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 2_000);
    force.unref?.();
  }
}

/**
 * Programmatic client for `codex app-server` (JSON-RPC 2.0 over stdio).
 *
 * Lifecycle per call:
 *   initialize -> thread/start (isolated cwd + workspace-write sandbox)
 *   -> turn/start -> collect agent events -> turn/completed -> teardown process.
 *
 * The orchestrator owns scheduling, validation and handoff; Codex is a replaceable
 * session executor inside an isolated git worktree.
 */
export class CodexAppServerClient {
  private readonly sandbox: AgentSandboxMode;
  private readonly model: string | null;

  constructor(options: { model?: string | null; sandbox?: AgentSandboxMode } = {}) {
    this.model = options.model ?? null;
    this.sandbox = options.sandbox ?? 'workspace-write';
  }

  async executeTask(params: {
    worktreePath: string;
    prompt: string;
    timeoutMs?: number;
    model?: string | null;
    sandbox?: AgentSandboxMode;
  }): Promise<AgentRunResult> {
    const timeoutMs = params.timeoutMs ?? 300_000;
    const model = params.model ?? this.model;
    const sandbox = params.sandbox ?? this.sandbox;
    const isolatedHome = createIsolatedAgentHome();
    const env = buildSanitizedAgentEnv(process.env, isolatedHome);

    let connection: JsonRpcAppServerConnection | null = null;
    let timer: NodeJS.Timeout | null = null;
    let threadId: string | undefined;

    try {
      connection = new JsonRpcAppServerConnection(env, params.worktreePath);
      const activeConnection = connection;

      const completedTurns = new Map<string, TurnLike>();
      const turnWaiters = new Map<string, (turn: TurnLike) => void>();
      const streamedTextByTurn = new Map<string, string>();

      activeConnection.onNotification((method, rawParams) => {
        const paramsObj = (rawParams ?? {}) as Record<string, unknown>;
        if (method === 'item/agentMessage/delta') {
          const turnId = String(paramsObj.turnId ?? '');
          const delta = String(paramsObj.delta ?? '');
          if (turnId && delta) {
            streamedTextByTurn.set(turnId, `${streamedTextByTurn.get(turnId) ?? ''}${delta}`);
          }
        }
        if (method === 'turn/completed') {
          const turn = paramsObj.turn as TurnLike | undefined;
          if (turn && typeof turn.id === 'string') {
            completedTurns.set(turn.id, turn);
            const waiter = turnWaiters.get(turn.id);
            if (waiter) {
              turnWaiters.delete(turn.id);
              waiter(turn);
            }
          }
        }
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Codex session timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      });

      const sessionPromise = (async (): Promise<AgentRunResult> => {
        await activeConnection.request('initialize', {
          clientInfo: {
            name: 'symphony-ts-orchestrator',
            title: 'Symphony TypeScript Orchestrator',
            version: '0.1.0',
          },
          capabilities: { experimentalApi: false, requestAttestation: false },
        });
        activeConnection.notify('initialized');

        const threadStart = await activeConnection.request<CodexThreadStartResult>('thread/start', {
          cwd: params.worktreePath,
          approvalPolicy: 'never',
          sandbox,
          ephemeral: true,
          ...(model ? { model } : {}),
        });
        threadId = threadStart.thread.id;

        const turnStart = await activeConnection.request<CodexTurnStartResult>('turn/start', {
          threadId,
          cwd: params.worktreePath,
          input: [{ type: 'text', text: params.prompt, text_elements: [] }],
          approvalPolicy: 'never',
          sandboxPolicy: {
            type: 'workspaceWrite',
            writableRoots: [params.worktreePath],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
        });
        const startedTurnId = turnStart.turn.id;

        const turn = await new Promise<TurnLike>((resolve) => {
          const already = completedTurns.get(startedTurnId);
          if (already) {
            resolve(already);
            return;
          }
          turnWaiters.set(startedTurnId, resolve);
        });

        // Allow the final notification flush before reading text.
        const agentTexts = (turn.items ?? [])
          .filter((item) => item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim().length > 0)
          .map((item) => ({ text: item.text!.trim(), phase: item.phase }));
        const finalAnswer = agentTexts.filter((item) => item.phase === 'final_answer').map((item) => item.text);
        const joined = finalAnswer.join('\n').trim();
        const fallbackText =
          agentTexts.map((item) => item.text).join('\n').trim() ||
          (streamedTextByTurn.get(startedTurnId) ?? '').trim();

        const summary = (joined || fallbackText || 'Codex session completed.').slice(0, 4_000);

        if (turn.status === 'completed') {
          return {
            status: 'COMPLETED',
            summary,
            exitCode: 0,
            sessionId: threadId,
          };
        }
        return {
          status: 'FAILED',
          summary: `Codex turn ${turn.status}${turn.error?.message ? `: ${turn.error.message}` : ''}`,
          exitCode: 1,
          sessionId: threadId,
          stderr: turn.error?.message ?? activeConnection.stderr,
        };
      })();

      return await Promise.race([sessionPromise, timeoutPromise]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const timedOut = message.includes('timed out');
      return {
        status: 'CRASHED',
        summary: message,
        exitCode: timedOut ? 124 : 1,
        sessionId: threadId,
        stderr: connection?.stderr || message,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (connection) connection.kill();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  }
}
