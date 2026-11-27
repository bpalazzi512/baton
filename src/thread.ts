import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { relative } from 'node:path';
import { commitAll, createWorktree, rebaseInProgress } from './git.ts';
import { slugify } from './paths.ts';
import { SessionRunner, type ResultEvent, type SessionOptions, type StreamEvent } from './session.ts';
import { needsTitle, type Titler } from './titles.ts';
import type { WorktreeSetup } from './config.ts';
import { runWorktreeSetup } from './setup.ts';

export type ItemKind = 'todo' | 'followup' | 'now';

/** Marker shown before follow-ups (↪) and send-now messages (») in the sidebar and transcript. */
export const kindMark: Record<ItemKind, string> = { todo: '', followup: '↪ ', now: '» ' };
export type ItemStatus = 'pending' | 'active' | 'done' | 'failed' | 'interrupted';

export interface QueueItem {
  id: string;
  kind: ItemKind;
  /** Verbatim text as typed; this is what gets sent to Claude. */
  text: string;
  /** Short label for the sidebar, generated in the background. */
  title?: string;
  status: ItemStatus;
  /** Checkpoint commit made after this item finished (null = no changes). */
  commit?: string | null;
}

export type ThreadStatus = 'running' | 'idle' | 'stopped' | 'error' | 'setting-up' | 'setup-failed' | 'merging';

/** Limits how many threads run turns at once. Waiting threads get a slot in the order they asked. */
export interface SlotPool {
  tryAcquire(thread: Thread): boolean;
  /** Take a slot even if that goes over the cap (resuming after you answer a question). */
  forceAcquire(thread: Thread): void;
  release(thread: Thread): void;
}

/** Why a thread is waiting on you, or null if it isn't. Running, queued and rate-limited threads never are. */
export type NeedsYouReason = 'question' | 'review' | 'turn failed' | 'interrupted' | 'setup failed' | 'conflict';

export function needsYou(state: ThreadState): NeedsYouReason | null {
  if (state.question || state.awaitingReply) return 'question';
  if (state.merge?.phase === 'unresolved' && state.status !== 'running') return 'conflict';
  switch (state.status) {
    case 'setup-failed':
      return 'setup failed';
    case 'error':
      return 'turn failed';
    case 'stopped': {
      const last = [...state.items].reverse().find((i) => i.status !== 'pending');
      return last?.status === 'interrupted' ? 'interrupted' : 'turn failed';
    }
    case 'idle':
      if (!state.queued && state.items.length > 0 && state.items.every((i) => i.status !== 'pending' && i.status !== 'active')) return 'review';
      return null;
    default:
      return null;
  }
}

export type EntryKind = 'user' | 'assistant' | 'tool' | 'tool-error' | 'harness' | 'error';
export interface TranscriptEntry {
  kind: EntryKind;
  text: string;
}

export interface RateLimit {
  status: string;
  fiveHour?: number;
  sevenDay?: number;
  resetsAt?: number;
}

export interface ThreadState {
  id: string;
  title: string;
  slug: string;
  branch: string;
  worktreePath: string;
  baseBranch: string;
  sessionId: string;
  status: ThreadStatus;
  items: QueueItem[];
  transcript: TranscriptEntry[];
  costUsd: number;
  thinking: boolean;
  rateLimit?: RateLimit;
  /** Claude is blocked on an AskUserQuestion; the turn resumes when you answer. */
  question?: PendingQuestion;
  /** The last turn ended by asking you something in plain text; the queue waits for your reply. */
  awaitingReply?: boolean;
  /** Has work to do but every running slot is taken. */
  queued?: boolean;
  /** Output from a failed worktree setup. */
  setupError?: string;
  /** When the thread was created (ms), for stable ordering. */
  createdAt: number;
  /** A merge hit conflicts: the thread is resolving them, or they're still unresolved. */
  merge?: { phase: 'resolving' | 'unresolved'; files: string[] };
}

export interface QuestionOption {
  label: string;
  description?: string;
}
export interface AskedQuestion {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}
export interface PendingQuestion {
  requestId: string;
  input: any;
  questions: AskedQuestion[];
}

/** Does this reply end by asking the user something? (Fallback for questions not asked via AskUserQuestion.) */
export function endsWithQuestion(text: string): boolean {
  const lines = text.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return false;
  return /\?\s*[*_`)\]"']*$/.test(last);
}

export interface ThreadEvents {
  change: [];
}

export type ThreadSessionOptions = Pick<SessionOptions, 'model' | 'claudePath' | 'permissionMode'> & {
  /** Generates short sidebar titles for long todos. Omit to show truncated text. */
  titler?: Titler;
};

const MAX_TRANSCRIPT = 2000;

export function threadSystemPrompt(state: Pick<ThreadState, 'branch' | 'worktreePath' | 'title' | 'baseBranch'>): string {
  const base = state.baseBranch || 'main';
  return [
    `You are one thread in a multi-thread coding harness. Your thread: "${state.title}".`,
    `You work in the git worktree ${state.worktreePath} on branch ${state.branch}. Stay inside it.`,
    'Do not commit, push, rebase or switch branches: the harness commits a checkpoint after each task and handles merging.',
    'Each user message is one task from your todo list. Finish it, then end your turn with a short summary of what changed.',
    'If you need a decision or information from the user, ask with the AskUserQuestion tool (it waits for their answer) instead of ending your turn with a question.',
    '',
    'Where your work is visible: your changes exist only in this worktree and on this branch, NOT in the user\'s main checkout,',
    `until the harness merges them into ${base}. So whenever you tell the user how to run, try, test, use or verify something,`,
    'or they ask how to use or see it, say where it lives and give commands that work from there:',
    `- Start shell commands with \`cd ${state.worktreePath}\` (or say "in the worktree at ${state.worktreePath}").`,
    `- Mention the branch, ${state.branch}, and that the work is not merged into ${base} yet.`,
    `- To see the changes from their main checkout, suggest \`git diff ${base}...${state.branch}\` or \`git log ${base}..${state.branch}\`.`,
    `- Never suggest \`git checkout ${state.branch}\` or \`git switch ${state.branch}\` in the main checkout: git refuses, because the branch is already checked out in this worktree.`,
  ].join('\n');
}

/**
 * Describe a tool call the way Claude Code shows it: `Name(args)`, optionally followed by
 * "\n<detail>" which the UI renders on a `⎿` line underneath.
 */
export function summarizeToolUse(name: string, input: any, cwd: string): string {
  const rel = (p: unknown) => (typeof p === 'string' ? (p.startsWith(cwd) ? relative(cwd, p) || '.' : p) : '');
  const firstLine = (s: unknown) => (typeof s === 'string' ? s.split('\n')[0]!.slice(0, 160) : '');
  const lines = (s: unknown) => (typeof s === 'string' && s.length ? s.replace(/\n$/, '').split('\n').length : 0);
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  switch (name) {
    case 'Read':
      return `Read(${rel(input?.file_path)})`;
    case 'Write':
      return `Write(${rel(input?.file_path)})\nWrote ${plural(lines(input?.content), 'line')} to ${rel(input?.file_path)}`;
    case 'Edit':
    case 'MultiEdit': {
      const add = lines(input?.new_string);
      const del = lines(input?.old_string);
      return `Update(${rel(input?.file_path)})` + (name === 'Edit' ? `\nUpdated ${rel(input?.file_path)} with ${plural(add, 'addition')} and ${plural(del, 'removal')}` : '');
    }
    case 'Bash':
      return `Bash(${firstLine(input?.command)})`;
    case 'Grep':
    case 'Glob': {
      const parts = [`pattern: "${firstLine(input?.pattern)}"`];
      if (input?.path) parts.push(`path: "${rel(input.path)}"`);
      return `Search(${parts.join(', ')})`;
    }
    case 'Task':
    case 'Agent':
      return `Task(${firstLine(input?.description ?? input?.prompt)})`;
    case 'TodoWrite':
      return 'Update Todos';
    case 'AskUserQuestion':
      return `AskUserQuestion(${firstLine(input?.questions?.[0]?.question)})`;
    case 'WebFetch':
      return `Fetch(${firstLine(input?.url)})`;
    case 'WebSearch':
      return `Web Search("${firstLine(input?.query)}")`;
    default: {
      const json = JSON.stringify(input ?? {});
      return `${name}(${json.length > 100 ? json.slice(0, 100) + '…' : json})`;
    }
  }
}

/**
 * A thread: one worktree + one Claude session + a harness-owned queue of todos/follow-ups.
 * Items run one per turn; after each successful turn the worktree is checkpoint-committed.
 */
export class Thread extends EventEmitter<ThreadEvents> {
  readonly state: ThreadState;
  private session: SessionRunner;
  private stderrTail = '';
  private committing = false;
  /** Set by the manager; without one, the thread runs whenever it has work. */
  slots?: SlotPool;
  private holdsSlot = false;
  private setupArgs?: { setup: WorktreeSetup; repoRoot: string };
  /** Set by sendNow: when the interrupted turn ends, keep going instead of pausing the queue. */
  private continueAfterInterrupt = false;
  /** Last text Claude wrote this turn (reset by a later tool call), to spot a closing question. */
  private lastAssistantText = '';
  /** True from the moment we ask Claude to interrupt until that turn's result arrives. */
  private interruptRequested = false;
  private titler?: Titler;

  constructor(state: ThreadState, { titler, ...sessionOpts }: ThreadSessionOptions = {}, resume = false) {
    super();
    this.state = state;
    this.titler = titler;
    this.session = new SessionRunner({
      ...sessionOpts,
      cwd: state.worktreePath,
      sessionId: state.sessionId,
      resume,
      appendSystemPrompt: threadSystemPrompt(state),
    });
    this.session.on('event', (ev) => this.onEvent(ev));
    this.session.on('result', (ev) => void this.onResult(ev));
    this.session.on('permission', (req) => this.onPermission(req));
    this.session.on('stderr', (text) => {
      this.stderrTail = (this.stderrTail + text).slice(-2000);
    });
    this.session.on('exit', ({ code, signal, expected }) => this.onExit(code, signal, expected));
  }

  /** Create a worktree + branch from `baseBranch` and a fresh thread on it. */
  static async create(
    repoRoot: string,
    title: string,
    baseBranch: string,
    sessionOpts: ThreadSessionOptions = {},
  ): Promise<Thread> {
    const wt = await createWorktree(repoRoot, slugify(title), baseBranch);
    const state: ThreadState = {
      id: randomUUID(),
      title,
      slug: wt.slug,
      branch: wt.branch,
      worktreePath: wt.path,
      baseBranch,
      sessionId: randomUUID(),
      status: 'idle',
      createdAt: Date.now(),
      items: [],
      transcript: [],
      costUsd: 0,
      thinking: false,
    };
    return new Thread(state, sessionOpts);
  }

  get currentItem(): QueueItem | undefined {
    return this.state.items.find((i) => i.status === 'active');
  }

  /** `title` skips the background title call (e.g. the first todo reuses the thread's AI name). */
  addTodo(text: string, opts: { title?: string } = {}): QueueItem {
    // Claude just asked you something: whatever you send next is the answer, so it goes first.
    if (this.state.awaitingReply) return this.addFollowup(text);
    const item: QueueItem = { id: randomUUID(), kind: 'todo', text, status: 'pending', title: opts.title };
    this.state.items.push(item);
    if (!opts.title) this.requestTitle(item);
    this.afterUserInput();
    return item;
  }

  /** A follow-up runs right after the current turn, ahead of pending todos. */
  addFollowup(text: string): QueueItem {
    const item: QueueItem = { id: randomUUID(), kind: 'followup', text, status: 'pending' };
    // Ahead of every pending todo, but behind earlier pending follow-ups, so follow-ups keep the order you sent them.
    const firstPendingTodo = this.state.items.findIndex((i) => i.status === 'pending' && i.kind === 'todo');
    if (firstPendingTodo === -1) this.state.items.push(item);
    else this.state.items.splice(firstPendingTodo, 0, item);
    this.requestTitle(item);
    this.afterUserInput();
    return item;
  }

  /**
   * Interrupt the current turn (if any) and run this message next, ahead of everything queued.
   * Unlike a plain interrupt, the queue keeps going afterwards.
   */
  sendNow(text: string): QueueItem {
    const item: QueueItem = { id: randomUUID(), kind: 'now', text, status: 'pending' };
    // Ahead of all pending items, but behind earlier send-now messages that haven't started yet.
    const firstPendingNonNow = this.state.items.findIndex((i) => i.status === 'pending' && i.kind !== 'now');
    if (firstPendingNonNow === -1) this.state.items.push(item);
    else this.state.items.splice(firstPendingNonNow, 0, item);
    this.requestTitle(item);
    if (this.state.status === 'running') {
      this.continueAfterInterrupt = true;
      this.log('harness', 'Interrupting to send now…');
      this.interruptRequested = true;
      this.session.interrupt();
      this.changed();
    } else {
      this.afterUserInput();
    }
    return item;
  }

  private requestTitle(item: QueueItem): void {
    if (!this.titler || !needsTitle(item.text)) return;
    void this.titler(item.text).then((title) => {
      if (!title) return;
      item.title = title;
      this.changed();
    });
  }

  /** Answer the pending AskUserQuestion. `answers` maps each question's text to the chosen label(s) or typed text. */
  answerQuestion(answers: Record<string, string>): void {
    const q = this.state.question;
    if (!q) return;
    this.state.question = undefined;
    this.reacquireSlot();
    this.session.respondToPermission(q.requestId, { allow: true, updatedInput: { ...q.input, answers } });
    for (const [question, answer] of Object.entries(answers)) this.log('user', `↳ ${question} → ${answer}`);
    this.changed();
  }

  /** Decline the pending question; Claude continues without an answer. */
  declineQuestion(): void {
    const q = this.state.question;
    if (!q) return;
    this.state.question = undefined;
    this.reacquireSlot();
    this.session.respondToPermission(q.requestId, { allow: false, message: 'The user declined to answer. Continue with your best judgment and say what you assumed.' });
    this.log('harness', 'Question declined');
    this.changed();
  }

  private onPermission(req: import('./session.ts').PermissionRequest): void {
    if (req.toolName === 'AskUserQuestion') {
      const questions: AskedQuestion[] = (req.input?.questions ?? []).map((q: any) => ({
        question: String(q.question ?? ''),
        header: q.header,
        options: (q.options ?? []).map((o: any) => ({ label: String(o.label ?? ''), description: o.description })),
        multiSelect: !!q.multiSelect,
      }));
      this.state.question = { requestId: req.requestId, input: req.input, questions };
      this.log('harness', `? Claude is asking: ${questions.map((q) => q.question).join(' / ')}`);
      // Waiting on you uses no tokens, so give the running slot to someone else meanwhile.
      this.releaseSlot();
      this.changed();
      return;
    }
    // Threads run with permissions bypassed, so nothing else should need a human. Allow it unchanged.
    this.session.respondToPermission(req.requestId, { allow: true, updatedInput: req.input });
  }

  private afterUserInput(): void {
    this.state.awaitingReply = false;
    // Unresolved conflicts + a new message from you = keep resolving; re-check the rebase afterwards.
    if (this.state.merge?.phase === 'unresolved') this.state.merge = { ...this.state.merge, phase: 'resolving' };
    // New input un-sticks a stopped/errored thread.
    if (this.state.status === 'stopped' || this.state.status === 'error') this.state.status = 'idle';
    this.changed();
    this.pump();
  }

  interrupt(): void {
    if (this.state.status !== 'running') return;
    this.log('harness', 'Interrupting…');
    this.interruptRequested = true;
    this.session.interrupt();
  }

  async stop(): Promise<void> {
    if (this.state.status === 'running') this.session.interrupt();
    await this.session.stop();
  }

  /** Start the next pending item if the thread is free and a running slot is available. */
  pump(): void {
    if (this.state.status !== 'idle' || this.committing || this.state.awaitingReply) return;
    const next = this.state.items.find((i) => i.status === 'pending');
    if (!next) {
      if (this.state.queued) {
        this.state.queued = false;
        this.changed();
      }
      return;
    }
    if (this.slots && !this.holdsSlot) {
      if (!this.slots.tryAcquire(this)) {
        if (!this.state.queued) {
          this.state.queued = true;
          this.changed();
        }
        return;
      }
      this.holdsSlot = true;
    }
    this.state.queued = false;
    next.status = 'active';
    this.state.status = 'running';
    this.lastAssistantText = '';
    this.log('user', `${kindMark[next.kind]}${next.text}`);
    this.session.send(next.text);
  }

  private onEvent(ev: StreamEvent): void {
    switch (ev.type) {
      case 'assistant': {
        this.state.thinking = false;
        for (const block of ev.message?.content ?? []) {
          if (block.type === 'text' && block.text?.trim()) {
            this.log('assistant', block.text.trim());
            this.lastAssistantText = block.text.trim();
          } else if (block.type === 'tool_use') {
            this.log('tool', summarizeToolUse(block.name, block.input, this.state.worktreePath));
            this.lastAssistantText = '';
          } else if (block.type === 'thinking') {
            this.state.thinking = true;
          }
        }
        this.changed();
        break;
      }
      case 'user': {
        for (const block of ev.message?.content ?? []) {
          // An interrupt during a tool call produces a "tool use was rejected" result; that's ours, not an error.
          if (block.type === 'tool_result' && block.is_error && !this.interruptRequested) {
            const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
            this.log('tool-error', text.split('\n')[0]!.slice(0, 200));
          }
        }
        this.changed();
        break;
      }
      case 'system':
        if (ev.subtype === 'thinking_tokens' && !this.state.thinking) {
          this.state.thinking = true;
          this.changed();
        }
        break;
      case 'rate_limit_event': {
        const info = ev.rate_limit_info ?? {};
        this.state.rateLimit = {
          status: info.status,
          fiveHour: info.unifiedWindows?.five_hour?.utilization,
          sevenDay: info.unifiedWindows?.seven_day?.utilization,
          resetsAt: info.resetsAt,
        };
        this.changed();
        break;
      }
    }
  }

  private async onResult(ev: ResultEvent): Promise<void> {
    const item = this.currentItem;
    this.state.question = undefined;
    const continueAfterInterrupt = this.continueAfterInterrupt;
    const interruptRequested = this.interruptRequested;
    this.continueAfterInterrupt = false;
    this.interruptRequested = false;
    this.state.thinking = false;
    // total_cost_usd is cumulative per process; we track the latest per-process total plus prior processes.
    if (typeof ev.total_cost_usd === 'number') this.trackCost(ev.total_cost_usd);
    if (ev.subtype === 'success' && !ev.is_error) {
      if (item) {
        this.committing = true;
        try {
          // Never checkpoint in the middle of a merge's rebase: that would commit half-resolved state.
          item.commit = (await rebaseInProgress(this.state.worktreePath))
            ? null
            : await commitAll(this.state.worktreePath, `${item.kind}: ${(item.title ?? item.text).split('\n')[0]!.slice(0, 72)}`);
          this.log('harness', item.commit ? `✓ checkpoint ${item.commit}` : '✓ done (no changes)');
          item.status = 'done';
        } catch (err: any) {
          item.status = 'failed';
          this.log('error', `Checkpoint commit failed: ${err.message}`);
        } finally {
          this.committing = false;
        }
      }
      this.state.status = item?.status === 'failed' ? 'stopped' : 'idle';
      // Fallback: the turn ended with a plain-text question. Don't run the next todo past it.
      if (this.state.status === 'idle' && endsWithQuestion(this.lastAssistantText)) {
        this.state.awaitingReply = true;
        this.log('harness', '? Claude asked a question. Your next message is the reply; the queue waits until then.');
      }
    } else {
      // The CLI reports different terminal reasons depending on what it was doing (streaming text vs. running
      // a tool), so any failed turn after we asked for an interrupt counts as interrupted.
      const interrupted = interruptRequested || ev.terminal_reason?.startsWith('aborted') === true;
      if (item) item.status = interrupted ? 'interrupted' : 'failed';
      if (item && interrupted) {
        // Keep partial work from the interrupted turn in its own checkpoint, so it isn't attributed to the next one.
        this.committing = true;
        try {
          item.commit = await commitAll(this.state.worktreePath, `${item.kind} (interrupted): ${item.text.split('\n')[0]!.slice(0, 60)}`);
          if (item.commit) this.log('harness', `■ partial work saved in checkpoint ${item.commit}`);
        } catch (err: any) {
          this.log('error', `Checkpoint commit failed: ${err.message}`);
        } finally {
          this.committing = false;
        }
      }
      if (interrupted && continueAfterInterrupt) {
        // Interrupted by sendNow: the send-now message is first in the queue, so carry on.
        this.log('harness', 'Interrupted.');
        this.state.status = 'idle';
      } else {
        this.log(interrupted ? 'harness' : 'error', interrupted ? 'Interrupted. Send a message to continue.' : `Turn failed: ${ev.subtype} ${ev.result ?? ''}`.trim());
        this.state.status = 'stopped';
      }
    }
    // Give the slot back so a waiting thread can go first. A send-now keeps it: it runs immediately.
    if (!(this.state.status === 'idle' && continueAfterInterrupt)) this.releaseSlot();
    this.changed();
    this.pump();
  }

  /** Resume after a question: take a slot back immediately, over the cap if need be, so your answer never queues. */
  private reacquireSlot(): void {
    if (!this.slots || this.holdsSlot) return;
    this.slots.forceAcquire(this);
    this.holdsSlot = true;
  }

  private releaseSlot(): void {
    if (!this.holdsSlot) return;
    this.holdsSlot = false;
    this.slots?.release(this);
  }

  /**
   * Prepare the worktree (copy/symlink/run from the repo's config) before the first turn.
   * Todos added meanwhile wait. On failure the thread needs you: retrySetup() or skipSetup().
   */
  async runSetup(setup: WorktreeSetup | undefined, repoRoot: string): Promise<void> {
    if (!setup || !(setup.copy?.length || setup.symlink?.length || setup.run?.length)) return;
    this.setupArgs = { setup, repoRoot };
    this.state.status = 'setting-up';
    this.state.setupError = undefined;
    this.changed();
    const res = await runWorktreeSetup(setup, repoRoot, this.state.worktreePath, (kind, text) => {
      this.log(kind, text);
      this.changed();
    });
    if (res.ok) {
      this.state.status = 'idle';
      this.log('harness', '✓ worktree ready');
    } else {
      this.state.status = 'setup-failed';
      this.state.setupError = res.error;
      this.log('error', 'Worktree setup failed. Press r to retry (after fixing the config) or s to skip setup and start anyway.');
    }
    this.changed();
    this.pump();
  }

  retrySetup(): void {
    if (this.state.status !== 'setup-failed' || !this.setupArgs) return;
    void this.runSetup(this.setupArgs.setup, this.setupArgs.repoRoot);
  }

  skipSetup(): void {
    if (this.state.status !== 'setup-failed') return;
    this.state.status = 'idle';
    this.state.setupError = undefined;
    this.log('harness', 'Setup skipped; starting without it');
    this.changed();
    this.pump();
  }

  /** The harness is running git for a merge; nothing else may run meanwhile. */
  beginMerging(): boolean {
    if (this.state.status !== 'idle' && this.state.status !== 'stopped' && this.state.status !== 'error') return false;
    this.state.status = 'merging';
    this.changed();
    return true;
  }

  /** Merge finished or was abandoned without conflicts: back to idle. */
  endMerging(): void {
    if (this.state.status !== 'merging') return;
    this.state.status = 'idle';
    this.changed();
  }

  /**
   * The merge's rebase onto the base branch hit conflicts. Ask Claude to resolve them in this worktree and
   * finish the rebase; afterwards the manager checks the result, and you press m again to review and merge.
   */
  resolveConflicts(files: string[], base: string): void {
    this.state.merge = { phase: 'resolving', files };
    this.state.status = 'idle';
    const text = [
      `The harness is merging this thread into ${base}. It squashed your work into one commit and ran \`git rebase ${base}\`, which stopped on conflicts in:`,
      ...files.map((f) => `- ${f}`),
      'Resolve the conflicts so both sides\' intent is kept (look at what changed on the base branch, don\'t just take your side),',
      'then `git add` the files and run `GIT_EDITOR=true git rebase --continue` until the rebase completes.',
      'This is the one case where you may run git rebase commands. Do not abort the rebase, and do not commit anything else.',
      'End with a short summary of how you resolved each conflict.',
    ].join('\n');
    const item: QueueItem = { id: randomUUID(), kind: 'followup', text, status: 'pending', title: 'Resolve merge conflicts' };
    const firstPending = this.state.items.findIndex((i) => i.status === 'pending');
    if (firstPending === -1) this.state.items.push(item);
    else this.state.items.splice(firstPending, 0, item);
    this.log('harness', `Merge stopped on conflicts in ${files.length} file${files.length === 1 ? '' : 's'}; asking Claude to resolve them.`);
    this.changed();
    this.pump();
  }

  /** Called by the manager after the conflict-resolution turn, once it has checked the rebase. */
  conflictsChecked(resolved: boolean): void {
    if (!this.state.merge) return;
    if (resolved) {
      this.state.merge = undefined;
      this.log('harness', 'Conflicts resolved and the branch is rebased. Press m to review and merge again.');
    } else {
      this.state.merge = { ...this.state.merge, phase: 'unresolved' };
      this.log('error', 'The rebase is still unfinished. Send a message to have Claude keep going, or x to discard the thread.');
    }
    this.changed();
  }

  /** Add a harness message to the transcript (hints, notices). */
  note(kind: 'harness' | 'error', text: string): void {
    this.log(kind, text);
    this.changed();
  }

  private lastProcessCost = 0;
  private priorCost = 0;
  private trackCost(processTotal: number): void {
    if (processTotal < this.lastProcessCost) this.priorCost += this.lastProcessCost; // new process
    this.lastProcessCost = processTotal;
    this.state.costUsd = this.priorCost + processTotal;
  }

  private onExit(code: number | null, signal: string | null, expected: boolean): void {
    this.priorCost += this.lastProcessCost;
    this.lastProcessCost = 0;
    this.releaseSlot();
    if (expected) return;
    const item = this.currentItem;
    if (item) item.status = 'failed';
    this.state.status = 'error';
    this.state.thinking = false;
    const tail = this.stderrTail.trim().split('\n').slice(-3).join(' | ');
    this.log('error', `Claude exited unexpectedly (code ${code}, signal ${signal})${tail ? `: ${tail}` : ''}. Send a message to resume.`);
    this.changed();
  }

  private log(kind: EntryKind, text: string): void {
    this.state.transcript.push({ kind, text });
    if (this.state.transcript.length > MAX_TRANSCRIPT) this.state.transcript.splice(0, this.state.transcript.length - MAX_TRANSCRIPT);
  }

  private changed(): void {
    this.emit('change');
  }
}
