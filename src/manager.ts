import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRepoConfig, type RepoConfig } from './config.ts';
import { repoDataDir } from './paths.ts';
import { suggestSetup } from './setup.ts';
import { executeMerge, previewDiscard, previewMerge, removeThreadFiles, type DiscardPreview, type MergePreview, type MergeResult } from './finish.ts';
import { rebaseInProgress } from './git.ts';
import { needsYou, Thread, type SlotPool, type ThreadSessionOptions } from './thread.ts';

export const DEFAULT_MAX_RUNNING = 5;

/** A thread that's still being named or having its worktree created. Shown in the sidebar meanwhile. */
export interface PendingThread {
  id: string;
  /** First words of the message, until the AI name arrives. */
  label: string;
  stage: 'naming' | 'creating worktree';
  createdAt: number;
}

export interface ManagerOptions {
  repoRoot: string;
  baseBranch: string;
  sessionOpts?: ThreadSessionOptions;
  /** Max threads running a turn at once (default: config or 5). */
  maxRunning?: number;
  /** Override thread creation (tests). */
  createThread?: (title: string) => Promise<Thread>;
  /** Names a thread from its first message; defaults to sessionOpts.titler. */
  nameThread?: (text: string) => Promise<string | null>;
  nameTimeoutMs?: number;
  /** Override repo config (tests). */
  config?: RepoConfig;
}

export interface ManagerEvents {
  change: [];
  error: [string];
  /** Something finished that's worth a line in the status bar. */
  notice: [string];
  /** A thread just started needing you (for the bell). */
  attention: [Thread];
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);
}

/**
 * Owns every thread in this repo: creation (naming → worktree → setup), the running-slot cap,
 * and change notifications for the UI.
 */
export class ThreadManager extends EventEmitter<ManagerEvents> implements SlotPool {
  readonly threads: Thread[] = [];
  readonly pending: PendingThread[] = [];
  readonly maxRunning: number;
  readonly config: RepoConfig;
  readonly configErrors: string[];
  private running = new Set<Thread>();
  private waiting: Thread[] = [];
  private lastReasons = new Map<Thread, string | null>();

  constructor(private opts: ManagerOptions) {
    super();
    const loaded = opts.config ? { config: opts.config, errors: [] as string[] } : loadRepoConfig(opts.repoRoot);
    this.config = loaded.config;
    this.configErrors = loaded.errors;
    this.maxRunning = Math.max(1, opts.maxRunning ?? this.config.maxRunningThreads ?? DEFAULT_MAX_RUNNING);
  }

  get runningCount(): number {
    return this.running.size;
  }

  get needsYouCount(): number {
    return this.threads.filter((t) => needsYou(t.state)).length;
  }

  /** Threads for display: the ones that need you first, then the rest, each oldest first. */
  ordered(): Thread[] {
    const by = (a: Thread, b: Thread) => a.state.createdAt - b.state.createdAt;
    const need = this.threads.filter((t) => needsYou(t.state)).sort(by);
    const rest = this.threads.filter((t) => !needsYou(t.state)).sort(by);
    return [...need, ...rest];
  }

  get(id: string | null | undefined): Thread | undefined {
    return id ? this.threads.find((t) => t.state.id === id) : undefined;
  }

  // ---- SlotPool ----

  tryAcquire(thread: Thread): boolean {
    if (this.running.has(thread)) return true;
    const first = this.waiting[0];
    if (this.running.size < this.maxRunning && (!first || first === thread)) {
      if (first === thread) this.waiting.shift();
      this.running.add(thread);
      return true;
    }
    if (!this.waiting.includes(thread)) this.waiting.push(thread);
    return false;
  }

  forceAcquire(thread: Thread): void {
    const i = this.waiting.indexOf(thread);
    if (i !== -1) this.waiting.splice(i, 1);
    this.running.add(thread);
  }

  release(thread: Thread): void {
    this.running.delete(thread);
    // Hand freed slots to waiting threads, oldest request first.
    for (const t of [...this.waiting]) {
      if (this.running.size >= this.maxRunning) break;
      if (this.waiting[0] !== t) continue;
      t.pump();
      if (!this.running.has(t) && this.waiting[0] === t) this.waiting.shift(); // nothing left to run
    }
  }

  // ---- threads ----

  /** Track a thread created elsewhere (tests, restored threads). */
  adopt(thread: Thread): Thread {
    thread.slots = this;
    thread.on('change', () => this.onThreadChange(thread));
    this.threads.push(thread);
    this.lastReasons.set(thread, needsYou(thread.state));
    this.emit('change');
    return thread;
  }

  /**
   * Start a new thread from a message: name it (AI summary), create its worktree, run setup,
   * then queue the message as its first todo. Returns immediately; progress shows as a pending row.
   */
  createFromMessage(text: string): PendingThread {
    const p: PendingThread = { id: randomUUID(), label: text.split('\n')[0]!.slice(0, 40), stage: 'naming', createdAt: Date.now() };
    this.pending.push(p);
    this.emit('change');
    void this.finishCreate(p, text);
    return p;
  }

  private async finishCreate(p: PendingThread, text: string): Promise<void> {
    try {
      const namer = this.opts.nameThread ?? this.opts.sessionOpts?.titler;
      const name = namer ? await withTimeout(namer(text).catch(() => null), this.opts.nameTimeoutMs ?? 15000) : null;
      const title = name ?? text.split('\n')[0]!.slice(0, 60);
      p.label = title;
      p.stage = 'creating worktree';
      this.emit('change');
      const thread = this.opts.createThread
        ? await this.opts.createThread(title)
        : await Thread.create(this.opts.repoRoot, title, this.opts.baseBranch, this.opts.sessionOpts);
      thread.state.createdAt = p.createdAt;
      this.removePending(p);
      this.adopt(thread);
      // Start setup first: it marks the thread busy synchronously, so the first todo waits for it.
      const setupDone = thread.runSetup(this.config.worktreeSetup, this.opts.repoRoot);
      // The thread's AI name doubles as its first todo's title.
      thread.addTodo(text, { title: name ?? undefined });
      await this.maybeShowSetupHint(thread);
      await setupDone;
    } catch (err: any) {
      this.removePending(p);
      this.emit('error', `Couldn't create a thread: ${err.message}`);
    }
  }

  private removePending(p: PendingThread): void {
    const i = this.pending.indexOf(p);
    if (i !== -1) this.pending.splice(i, 1);
    this.emit('change');
  }

  /** Once per repo: if there's no setup configured but the repo looks like it needs one, suggest it. */
  private async maybeShowSetupHint(thread: Thread): Promise<void> {
    if (this.config.worktreeSetup) return;
    const marker = join(repoDataDir(this.opts.repoRoot), 'setup-hint-shown');
    if (existsSync(marker)) return;
    try {
      mkdirSync(repoDataDir(this.opts.repoRoot), { recursive: true });
      writeFileSync(marker, new Date().toISOString());
    } catch {}
    const suggestion = await suggestSetup(this.opts.repoRoot);
    if (!suggestion) return;
    thread.note(
      'harness',
      [
        'Tip: new worktrees only contain tracked files, and this repo has gitignored files it may need:',
        ...suggestion.reasons.map((r) => `  - ${r}`),
        'To prepare each new thread automatically, save this as .harness.json in the repo root:',
        JSON.stringify({ worktreeSetup: suggestion.setup }, null, 2),
        '(Shown once per repo.)',
      ].join('\n'),
    );
  }

  // ---- finishing threads ----

  previewMerge(thread: Thread): Promise<MergePreview> {
    return previewMerge(thread, this.opts.repoRoot);
  }

  /** Squash-merge into the base branch; on success the thread's worktree and branch are removed. */
  async merge(thread: Thread): Promise<MergeResult> {
    const res = await executeMerge(thread, this.opts.repoRoot);
    if (res.type === 'merged') {
      await removeThreadFiles(thread, this.opts.repoRoot);
      this.remove(thread);
      this.emit('notice', `Merged "${thread.state.title}" into ${thread.state.baseBranch} as ${res.sha}`);
    } else if (res.type === 'conflict') {
      this.emit('notice', `"${thread.state.title}" has merge conflicts; Claude is resolving them`);
    }
    this.emit('change');
    return res;
  }

  previewDiscard(thread: Thread): Promise<DiscardPreview> {
    return previewDiscard(thread, this.opts.repoRoot);
  }

  /** Stop the thread and delete its worktree and branch without merging. */
  async discard(thread: Thread): Promise<void> {
    await removeThreadFiles(thread, this.opts.repoRoot);
    this.remove(thread);
    this.emit('notice', `Discarded "${thread.state.title}" (worktree and branch deleted)`);
  }

  private remove(thread: Thread): void {
    const i = this.threads.indexOf(thread);
    if (i !== -1) this.threads.splice(i, 1);
    this.running.delete(thread);
    this.waiting = this.waiting.filter((t) => t !== thread);
    this.lastReasons.delete(thread);
    thread.removeAllListeners('change');
    this.emit('change');
    // Its slot (if any) is free now.
    for (const t of [...this.waiting]) if (this.running.size < this.maxRunning) t.pump();
  }

  /** After the conflict-resolution turn ends, check whether the rebase actually finished. */
  private checking = new Set<Thread>();
  private checkConflictResolution(thread: Thread): void {
    const s = thread.state;
    if (s.merge?.phase !== 'resolving' || s.status === 'running' || this.checking.has(thread)) return;
    if (s.items.some((i) => i.status === 'pending' || i.status === 'active')) return;
    this.checking.add(thread);
    void rebaseInProgress(s.worktreePath)
      .then((inProgress) => thread.conflictsChecked(!inProgress))
      .catch(() => thread.conflictsChecked(false))
      .finally(() => this.checking.delete(thread));
  }

  private onThreadChange(thread: Thread): void {
    this.checkConflictResolution(thread);
    const reason = needsYou(thread.state);
    const before = this.lastReasons.get(thread) ?? null;
    this.lastReasons.set(thread, reason);
    if (reason && reason !== before) this.emit('attention', thread);
    this.emit('change');
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.threads.map((t) => t.stop()));
  }
}
