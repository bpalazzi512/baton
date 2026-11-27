import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';

/** Loose shape of a stream-json event. Unknown types are passed through untouched. */
export interface StreamEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  [key: string]: any;
}

export interface ResultEvent extends StreamEvent {
  type: 'result';
  subtype: string;
  is_error?: boolean;
  result?: string;
  terminal_reason?: string;
  total_cost_usd?: number;
}

export interface SessionOptions {
  cwd: string;
  /** Pre-assigned session id. A fresh session uses --session-id; once started, respawns use --resume. */
  sessionId?: string;
  /** True if this session id already exists on disk (respawn with --resume). */
  resume?: boolean;
  appendSystemPrompt?: string;
  model?: string;
  permissionMode?: string;
  mcpConfig?: string;
  allowedTools?: string[];
  claudePath?: string;
}

/** Claude Code asking the host (us) whether a tool may run; used for AskUserQuestion. */
export interface PermissionRequest {
  requestId: string;
  toolName: string;
  toolUseId?: string;
  input: any;
  requiresUserInteraction: boolean;
}

export interface SessionEvents {
  event: [StreamEvent];
  permission: [PermissionRequest];
  result: [ResultEvent];
  stderr: [string];
  exit: [{ code: number | null; signal: NodeJS.Signals | null; expected: boolean }];
}

/**
 * One long-lived `claude -p` process speaking stream-json.
 * Sends one user message per turn; the caller is responsible for waiting for `result`
 * before sending the next one (the harness owns ordering).
 */
export class SessionRunner extends EventEmitter<SessionEvents> {
  readonly sessionId: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private started: boolean;
  private stopping = false;

  constructor(private opts: SessionOptions) {
    super();
    this.sessionId = opts.sessionId ?? randomUUID();
    this.started = opts.resume ?? false;
  }

  get alive(): boolean {
    return this.proc !== null && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  buildArgs(): string[] {
    const o = this.opts;
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', o.permissionMode ?? 'bypassPermissions',
      '--strict-mcp-config',
      // Route prompts to us over stdin/stdout. This is what makes AskUserQuestion available headless:
      // the question arrives as a can_use_tool control_request and the turn waits for our answer.
      '--permission-prompt-tool', 'stdio',
    ];
    args.push(...(this.started ? ['--resume', this.sessionId] : ['--session-id', this.sessionId]));
    if (o.model) args.push('--model', o.model);
    if (o.appendSystemPrompt) args.push('--append-system-prompt', o.appendSystemPrompt);
    if (o.mcpConfig) args.push('--mcp-config', o.mcpConfig);
    if (o.allowedTools?.length) args.push('--allowedTools', o.allowedTools.join(','));
    return args;
  }

  private spawnProcess(): ChildProcessWithoutNullStreams {
    const proc = spawn(this.opts.claudePath ?? 'claude', this.buildArgs(), {
      cwd: this.opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // After the first spawn the session exists on disk, so later spawns must resume.
    this.started = true;
    this.stopping = false;
    createInterface({ input: proc.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      let ev: StreamEvent;
      try {
        ev = JSON.parse(line);
      } catch {
        this.emit('stderr', `non-json stdout: ${line}`);
        return;
      }
      this.emit('event', ev);
      if (ev.type === 'result') this.emit('result', ev as ResultEvent);
      if (ev.type === 'control_request' && ev.request?.subtype === 'can_use_tool') {
        this.emit('permission', {
          requestId: ev.request_id,
          toolName: ev.request.tool_name,
          toolUseId: ev.request.tool_use_id,
          input: ev.request.input,
          requiresUserInteraction: !!ev.request.requires_user_interaction,
        });
      }
    });
    proc.stderr.on('data', (d: Buffer) => this.emit('stderr', d.toString()));
    proc.on('error', (err) => this.emit('stderr', `spawn error: ${err.message}`));
    proc.on('exit', (code, signal) => {
      if (this.proc === proc) this.proc = null;
      this.emit('exit', { code, signal, expected: this.stopping });
    });
    this.proc = proc;
    return proc;
  }

  private write(obj: unknown): void {
    const proc = this.alive ? this.proc! : this.spawnProcess();
    proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  /** Send one user turn. Spawns (or respawns with --resume) the process if needed. */
  send(text: string): void {
    this.write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
  }

  /** Abort the current turn. The turn ends with a `result` of subtype error_during_execution. */
  /** Answer a can_use_tool request: allow (optionally with modified input, e.g. AskUserQuestion answers) or deny. */
  respondToPermission(requestId: string, decision: { allow: true; updatedInput: any } | { allow: false; message: string }): void {
    if (!this.alive) return;
    const response = decision.allow
      ? { behavior: 'allow', updatedInput: decision.updatedInput }
      : { behavior: 'deny', message: decision.message };
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  interrupt(): void {
    if (!this.alive) return;
    this.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } });
  }

  /** Close stdin and wait for exit; SIGTERM after a grace period. */
  async stop(graceMs = 3000): Promise<void> {
    const proc = this.proc;
    if (!proc || !this.alive) return;
    this.stopping = true;
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill('SIGTERM'), graceMs);
    await exited;
    clearTimeout(timer);
  }
}
