import { Box, Text, useApp, useInput } from 'ink';
import { basename } from 'node:path';
import { useEffect, useReducer, useRef, useState, type ReactElement } from 'react';
import { copyToClipboard } from '../clipboard.ts';
import { appendHistory, loadHistory } from '../history.ts';
import type { DiscardPreview, MergePreview } from '../finish.ts';
import { ThreadManager } from '../manager.ts';
import { discardPanelLines, mergePanelLines } from './confirm.ts';
import { kindMark, needsYou, Thread, type ItemStatus, type QueueItem, type ThreadSessionOptions, type ThreadState, type TranscriptEntry } from '../thread.ts';
import { applyKey, cursorPosition, navigateHistory, wrapWithOffsets, type EditorState, type HistoryNav } from './editor.ts';
import { atToken, FileIndex, insertPath, rankPaths } from './filepicker.ts';
import { initialQuestionUi, questionKey, questionPanelLines, type QuestionUiState } from './question.ts';
import { computeLayout, inputTextWidth, MIN_COLS, MIN_ROWS, useTerminalSize } from './layout.ts';
import { lineText, renderMarkdown, wrapSegs, type Seg, type StyledLine } from './markdown.ts';

export interface AppProps {
  repoRoot: string;
  baseBranch: string;
  sessionOpts?: ThreadSessionOptions;
  /** Use an existing manager (tests); otherwise one is created for this repo. */
  manager?: ThreadManager;
  /** Adopted and selected at start (tests). */
  initialThread?: Thread;
  createThread?: (title: string) => Promise<Thread>;
  /**
   * Names a new thread from its first message (an AI summary). The worktree and branch are created only
   * after the name arrives, since a worktree can't be renamed once Claude is running in it.
   * Defaults to sessionOpts.titler. (Once the master exists, it supplies this name instead.)
   */
  nameThread?: (text: string) => Promise<string | null>;
  /** Give up on naming after this long and fall back to the first words. */
  nameTimeoutMs?: number;
  /** Max threads running a turn at once (default: repo config or 5). */
  maxRunning?: number;
  onExit?: () => Promise<void> | void;
  /**
   * Turn the terminal's mouse capture on or off. It's on normally (the wheel scrolls the transcript) and off
   * in full-width mode, so a plain drag selects text there.
   */
  onMouseCapture?: (on: boolean) => void;
}

type Mode = 'todo' | 'followup' | 'now';
const nextMode: Record<Mode, Mode> = { todo: 'followup', followup: 'now', now: 'todo' };
const modeLabel: Record<Mode, string> = { todo: 'TODO', followup: 'FOLLOW-UP', now: 'NOW' };
const modeColor: Record<Mode, string> = { todo: 'cyan', followup: 'magenta', now: 'red' };
type Focus = 'input' | 'threads' | 'todos';

const ATTENTION = '#ff9e3b';


const itemGlyph: Record<ItemStatus, { glyph: string; color?: string }> = {
  pending: { glyph: '○' },
  active: { glyph: '▶', color: 'yellow' },
  done: { glyph: '✓', color: 'green' },
  failed: { glyph: '✗', color: 'red' },
  interrupted: { glyph: '■', color: 'yellow' },
};

export interface Line {
  segs: StyledLine;
}

/** Split "Name(args)\ndetail" tool summaries into Claude Code's look: ⏺ Name(args) / ⎿ detail. */
function renderTool(text: string, width: number, error: boolean): StyledLine[] {
  const [head = '', ...details] = text.split('\n');
  const m = /^([A-Za-z0-9_:.-]+)(\(.*\))?(.*)$/s.exec(head);
  const bullet: Seg = { text: '⏺ ', color: error ? 'red' : 'green' };
  const segs: Seg[] = m ? [{ text: m[1]!, bold: true }, { text: (m[2] ?? '') + (m[3] ?? '') }] : [{ text: head }];
  const out = wrapSegs(segs, width, [bullet], [{ text: '  ' }]);
  details.forEach((d, i) => {
    out.push(...wrapSegs([{ text: d, color: error ? 'red' : undefined, dim: !error }], width, [{ text: i === 0 ? '  ⎿  ' : '     ', dim: true }], [{ text: '     ' }]));
  });
  return out;
}

function renderEntry(e: TranscriptEntry, width: number): StyledLine[] {
  switch (e.kind) {
    case 'assistant':
      return renderMarkdown(e.text, width, [{ text: '⏺ ' }], [{ text: '  ' }]);
    case 'user':
      return wrapSegs([{ text: e.text, color: 'cyan' }], width, [{ text: '› ', color: 'cyan' }], [{ text: '  ' }]);
    case 'tool':
      return renderTool(e.text, width, false);
    case 'tool-error':
      return renderTool(e.text, width, true);
    case 'harness':
      return wrapSegs([{ text: e.text, color: 'green' }], width, [{ text: '· ', color: 'green' }], [{ text: '  ' }]);
    case 'error':
      return wrapSegs([{ text: e.text, color: 'red' }], width, [{ text: '! ', color: 'red' }], [{ text: '  ' }]);
  }
}

// Rendering markdown is the expensive part; entries are immutable once logged, so cache per width.
const renderCache = new WeakMap<TranscriptEntry, { width: number; lines: StyledLine[] }>();
function renderEntryCached(e: TranscriptEntry, width: number): StyledLine[] {
  const hit = renderCache.get(e);
  if (hit && hit.width === width) return hit.lines;
  const lines = renderEntry(e, width);
  renderCache.set(e, { width, lines });
  return lines;
}

/** Styled lines wrapped to `width`, laying out entries from the end until at least `need` lines exist. */
function transcriptLines(entries: TranscriptEntry[], width: number, need: number): Line[] {
  const out: Line[] = [];
  const w = Math.max(10, width);
  // Walk backwards so long transcripts stay cheap.
  for (let i = entries.length - 1; i >= 0 && out.length < need; i--) {
    const e = entries[i]!;
    const lines: Line[] = renderEntryCached(e, w).map((segs) => ({ segs }));
    // Like Claude Code: a blank line before each message and tool call. Status lines attach to what precedes them.
    if (i > 0 && e.kind !== 'harness' && e.kind !== 'error') lines.unshift({ segs: [] });
    out.unshift(...lines);
  }
  return out;
}

/** Turn transcript entries into styled lines wrapped to `width`, keeping only the last `height`. */
export function layoutTranscript(entries: TranscriptEntry[], width: number, height: number): Line[] {
  return transcriptLines(entries, width, height).slice(-height);
}

export interface TranscriptView {
  lines: Line[];
  /** Total laid-out lines (only computed when scrolled up; 0 otherwise). */
  total: number;
  /** The scroll offset actually used, clamped so the top of the transcript can't scroll off. */
  scroll: number;
  /** Lines hidden below the view. */
  below: number;
}

/**
 * A `height`-line window onto the transcript, `scroll` lines up from the bottom. When scrolled up,
 * the last row becomes a "↓ N more" marker so it's clear you're not looking at the live tail.
 */
export function transcriptView(entries: TranscriptEntry[], width: number, height: number, scroll: number): TranscriptView {
  if (scroll <= 0) return { lines: layoutTranscript(entries, width, height), total: 0, scroll: 0, below: 0 };
  const all = transcriptLines(entries, width, Infinity);
  // Scrolled up, the marker takes the last row, so one more line of room is needed to reach the top.
  const clamped = all.length <= height ? 0 : Math.min(scroll, all.length - height + 1);
  if (clamped === 0) return { lines: all.slice(-height), total: all.length, scroll: 0, below: 0 };
  const end = all.length - clamped;
  const lines = all.slice(Math.max(0, end - height + 1), end);
  lines.push({ segs: [{ text: `↓ ${clamped} more line${clamped === 1 ? '' : 's'} · scroll down or PgDn to return`, dim: true }] });
  return { lines, total: all.length, scroll: clamped, below: clamped };
}

/** Lines scrolled per mouse-wheel notch. */
const WHEEL_STEP = 3;

/**
 * A mouse-wheel event in SGR form (`ESC [ < button ; col ; row M`), as Ink hands it to useInput
 * (leading ESC stripped). Returns -1 for up, 1 for down, 0 for any other mouse event, null if not a mouse event.
 */
export function wheelDirection(input: string): -1 | 0 | 1 | null {
  const m = /^\x1b?\[<(\d+);\d+;\d+[Mm]$/.exec(input);
  if (!m) return null;
  const button = Number(m[1]);
  // Wheel events have bit 6 set; the low two bits pick the direction. Modifier bits (4/8/16) are ignored.
  if ((button & 64) === 0 || (button & 128) !== 0) return 0;
  const dir = button & 3;
  return dir === 0 ? -1 : dir === 1 ? 1 : 0;
}

export { lineText };


/**
 * Word-wrap `text` to `width`. The first line starts with `prefix`; every other line
 * (wrapped or from an explicit newline) is indented to the prefix's width.
 */
export function wrapText(text: string, width: number, prefix = ''): string[] {
  const w = Math.max(prefix.length + 4, width);
  const indent = ' '.repeat(prefix.length);
  const out: string[] = [];
  text.split('\n').forEach((raw, idx) => {
    let rest = (idx === 0 ? prefix : indent) + raw;
    do {
      let cut = w;
      if (rest.length > w) {
        // Prefer breaking at the last space, unless that would leave a very short line.
        const space = rest.lastIndexOf(' ', w);
        if (space > Math.max(indent.length, w / 2)) cut = space;
      }
      out.push(rest.slice(0, cut).trimEnd());
      rest = rest.length > cut ? indent + rest.slice(cut).trimStart() : '';
    } while (rest.trim().length > 0);
  });
  return out;
}

export interface TodoRow {
  key: string;
  itemId: string;
  /** Glyph shown on the item's first row only. */
  glyph?: { glyph: string; color?: string };
  text: string;
  selected: boolean;
}

/**
 * Lay out the todo list for the sidebar. Collapsed items take one truncated row; expanded
 * items show their full text, word-wrapped. Keeps the selected item in view, otherwise the tail.
 */
export function layoutTodos(
  items: QueueItem[],
  selectedId: string | undefined,
  expanded: ReadonlySet<string>,
  width: number,
  height: number,
): TodoRow[] {
  const rows: TodoRow[] = [];
  let selStart = -1;
  let selEnd = -1;
  for (const item of items) {
    const selected = item.id === selectedId;
    const mark = kindMark[item.kind];
    // Collapsed: the short title if we have one. Expanded: always the verbatim text.
    const label = mark + (expanded.has(item.id) ? item.text : item.title ?? item.text);
    const glyph = itemGlyph[item.status];
    if (selected) selStart = rows.length;
    if (expanded.has(item.id)) {
      wrapText(label, width - 2, '').forEach((text, i) =>
        rows.push({ key: `${item.id}:${i}`, itemId: item.id, glyph: i === 0 ? glyph : undefined, text, selected }),
      );
    } else {
      const firstLine = label.split('\n')[0]!;
      const multi = firstLine !== label;
      const max = width - 2;
      const text = firstLine.length > max || multi ? firstLine.slice(0, max - 1) + '…' : firstLine;
      rows.push({ key: item.id, itemId: item.id, glyph, text, selected });
    }
    if (selected) selEnd = rows.length;
  }
  if (rows.length <= height) return rows;
  if (selStart === -1) return rows.slice(-height);
  // Window that contains the selected item (its start, if it is taller than the window).
  let start = Math.max(0, Math.min(selStart, rows.length - height));
  if (selEnd > start + height) start = Math.max(start, selEnd - height);
  if (selEnd - selStart > height) start = selStart;
  return rows.slice(start, start + height);
}

/** One styled line (from markdown, tool calls or the question panel). */
function SegLine({ segs }: { segs: StyledLine }) {
  return (
    <Text wrap="truncate">
      {segs.length === 0 || lineText(segs) === ''
        ? ' '
        : segs.map((seg, j) =>
            seg.ansi ? (
              <Text key={j}>{seg.text}</Text>
            ) : (
              <Text
                key={j}
                bold={seg.bold}
                italic={seg.italic}
                underline={seg.underline}
                strikethrough={seg.strike}
                dimColor={seg.dim}
                inverse={seg.inverse}
                color={seg.color}
              >
                {seg.text}
              </Text>
            ),
          )}
    </Text>
  );
}

function pct(x?: number): string {
  return typeof x === 'number' ? `${Math.round(x * 100)}%` : '–';
}

/** Glyph and right-hand label for a thread's sidebar row. */
export function threadBadge(state: ThreadState): { glyph: string; color?: string; label: string; labelColor?: string } {
  const reason = needsYou(state);
  if (reason) return { glyph: '●', color: ATTENTION, label: reason, labelColor: ATTENTION };
  const done = state.items.filter((i) => i.status === 'done').length;
  if (state.status === 'running') return { glyph: '▶', color: 'yellow', label: `${done}/${state.items.length}` };
  if (state.status === 'setting-up') return { glyph: '⚙', color: 'cyan', label: 'setup' };
  if (state.queued) return { glyph: '…', label: 'queued' };
  return { glyph: '○', label: state.items.length ? `${done}/${state.items.length}` : '' };
}

/** A sidebar row: glyph + name on the left, a short status on the right, truncated to fit. */
function SideRow({ glyph, glyphColor, name, label, labelColor, width, selected, active, dim }: {
  glyph: string; glyphColor?: string; name: string; label: string; labelColor?: string; width: number; selected: boolean; active: boolean; dim?: boolean;
}) {
  const room = Math.max(4, width - 3 - (label ? label.length + 1 : 0));
  const shown = name.length > room ? name.slice(0, room - 1) + '…' : name.padEnd(room);
  return (
    <Text wrap="truncate" inverse={selected && active} bold={selected && !active} dimColor={dim}>
      {selected ? '›' : ' '}
      <Text color={selected && active ? undefined : glyphColor}>{glyph}</Text> {shown}
      {label ? <Text color={selected && active ? undefined : labelColor} dimColor={!labelColor}> {label}</Text> : null}
    </Text>
  );
}

/** What the main pane shows when the Master row is selected. */
function masterLines(manager: ThreadManager, width: number): StyledLine[] {
  const out: StyledLine[] = [];
  out.push([{ text: '◆ Master', bold: true, color: 'blue' }]);
  out.push(...wrapSegs([{ text: 'The master agent comes in a later milestone: it will route each idea into a new thread or an existing one. For now, anything you type here starts a new thread.', dim: true }], width));
  out.push([]);
  const threads = manager.ordered();
  if (!threads.length && !manager.pending.length) {
    out.push([{ text: 'No threads yet. Describe a task below to start one.', dim: true }]);
    return out;
  }
  out.push([{ text: 'Threads', bold: true }]);
  for (const p of manager.pending) out.push([{ text: '  ⋯ ', dim: true }, { text: p.label, dim: true }, { text: `  ${p.stage}…`, dim: true }]);
  for (const t of threads) {
    const b = threadBadge(t.state);
    const reason = needsYou(t.state);
    out.push([
      { text: `  ${b.glyph} `, color: b.color },
      { text: t.state.title, bold: !!reason },
      { text: `  ${reason ? `needs you: ${reason}` : t.state.queued ? 'queued' : t.state.status}`, color: reason ? ATTENTION : undefined, dim: !reason },
    ]);
  }
  return out;
}

export function App({ repoRoot, baseBranch, sessionOpts, manager: managerProp, initialThread, createThread, nameThread, nameTimeoutMs, maxRunning, onExit, onMouseCapture }: AppProps) {
  const { exit } = useApp();
  const size = useTerminalSize();
  const managerRef = useRef<ThreadManager | null>(null);
  if (!managerRef.current) {
    managerRef.current = managerProp ?? new ThreadManager({ repoRoot, baseBranch, sessionOpts, createThread, nameThread, nameTimeoutMs, maxRunning });
    if (initialThread) managerRef.current.adopt(initialThread);
  }
  const manager = managerRef.current;
  const [, rerender] = useReducer((x: number) => x + 1, 0);
  // Editor state lives in a ref so fast keystrokes between renders never act on stale text.
  const editorRef = useRef<EditorState>({ text: '', cursor: 0 });
  const [, bumpEditor] = useReducer((x: number) => x + 1, 0);
  const setEditor = (st: EditorState) => {
    editorRef.current = st;
    bumpEditor();
  };
  const historyRef = useRef<string[] | null>(null);
  if (historyRef.current === null) historyRef.current = loadHistory(repoRoot);
  const historyNav = useRef<HistoryNav>({ index: null, draft: '' });
  const input = editorRef.current.text;
  const [mode, setMode] = useState<Mode>('todo');
  const [focus, setFocus] = useState<Focus>('input');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [quitting, setQuitting] = useState(false);
  // Full-width mode: hide the sidebar so a terminal selection of the transcript doesn't pick up sidebar rows.
  const [hideSidebar, setHideSidebar] = useState(false);
  /** Selected sidebar row: a thread id, or null for Master. What you see is where you type. */
  const [selectedId, setSelectedId] = useState<string | null>(initialThread?.state.id ?? null);
  const [selectedTodoId, setSelectedTodoId] = useState<string | undefined>();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [questionUi, setQuestionUi] = useState<QuestionUiState>(initialQuestionUi);
  /** @ file picker: repo paths per root, the highlighted suggestion, and the @ it was closed at (Esc). */
  const fileIndexRef = useRef<FileIndex | null>(null);
  if (!fileIndexRef.current) fileIndexRef.current = new FileIndex();
  const pickerSel = useRef(0);
  const pickerDismissed = useRef<number | null>(null);
  /** Merge/discard confirmation for a thread: replaces the input box until you press y or anything else. */
  const [confirm, setConfirm] = useState<
    | { kind: 'merge'; threadId: string; title: string; preview?: MergePreview; running?: boolean }
    | { kind: 'discard'; threadId: string; title: string; preview?: DiscardPreview; running?: boolean }
    | null
  >(null);
  /**
   * How far the viewed thread's transcript is scrolled up from the live tail, in lines. `total` is the
   * transcript's line count when last drawn, so new output arriving while scrolled up doesn't move the view.
   */
  const scrollRef = useRef({ id: selectedId, scroll: 0, total: 0, width: 0 });
  const [, bumpScroll] = useReducer((x: number) => x + 1, 0);
  // Switching threads always lands on the live tail.
  if (scrollRef.current.id !== selectedId) scrollRef.current = { id: selectedId, scroll: 0, total: 0, width: 0 };
  const scrollBy = (delta: number) => {
    const next = Math.max(0, scrollRef.current.scroll + delta);
    if (next === scrollRef.current.scroll) return;
    scrollRef.current.scroll = next;
    bumpScroll();
  };

  const thread = manager.get(selectedId);
  const s = thread?.state;
  const pendingQuestion = s?.question;
  const awaitingReply = !!s?.awaitingReply;

  useEffect(() => {
    const onError = (msg: string) => setError(msg);
    const onNotice = (msg: string) => setNotice(msg);
    // A thread started needing you: ring the terminal bell once.
    const onAttention = () => {
      if (process.stdout.isTTY) process.stdout.write('\x07');
    };
    manager.on('change', rerender);
    manager.on('error', onError);
    manager.on('notice', onNotice);
    manager.on('attention', onAttention);
    return () => {
      manager.off('change', rerender);
      manager.off('error', onError);
      manager.off('notice', onNotice);
      manager.off('attention', onAttention);
    };
  }, [manager]);

  // Reset the answer panel whenever the question or the viewed thread changes.
  useEffect(() => {
    setQuestionUi(initialQuestionUi());
  }, [selectedId, pendingQuestion?.requestId, awaitingReply]);
  // Jump into the panel only when a question *arrives* on the thread you're already viewing.
  // Browsing onto a thread that already has one doesn't grab focus (press Enter to answer).
  const viewedRef = useRef<{ id: string | null; question?: string; reply: boolean }>({ id: selectedId, question: pendingQuestion?.requestId, reply: awaitingReply });
  useEffect(() => {
    const prev = viewedRef.current;
    const sameThread = prev.id === selectedId;
    const arrived = (pendingQuestion && pendingQuestion.requestId !== prev.question) || (awaitingReply && !prev.reply);
    if (sameThread && arrived) setFocus('input');
    viewedRef.current = { id: selectedId, question: pendingQuestion?.requestId, reply: awaitingReply };
  }, [selectedId, pendingQuestion?.requestId, awaitingReply]);

  // ---- @ file picker ----
  const pickerRoot = s?.worktreePath ?? repoRoot;
  const token = focus === 'input' && !confirm && !pendingQuestion ? atToken(editorRef.current) : null;
  // Esc closes the picker for that one @; typing a new @ (or leaving the token) opens it again.
  if (pickerDismissed.current !== null && token?.start !== pickerDismissed.current) pickerDismissed.current = null;
  const pickerLimit = Math.max(0, Math.min(6, (size.rows || 30) - 16));
  const pickerPaths = token && token.start !== pickerDismissed.current && pickerLimit ? fileIndexRef.current.get(pickerRoot, rerender) : undefined;
  const suggestions = token && pickerPaths ? rankPaths(pickerPaths, token.query, pickerLimit) : [];
  const pickerOpen = suggestions.length > 0;
  if (pickerSel.current >= suggestions.length) pickerSel.current = 0;

  const navIds: (string | null)[] = [null, ...manager.ordered().map((t) => t.state.id)];
  const moveThread = (delta: number) => {
    const idx = Math.max(0, navIds.indexOf(selectedId));
    const next = navIds[Math.min(navIds.length - 1, Math.max(0, idx + delta))] ?? null;
    if (next !== selectedId) {
      setSelectedId(next);
      setSelectedTodoId(undefined);
    }
  };
  const nextNeedingYou = () => {
    const flagged = manager.ordered().filter((t) => needsYou(t.state)).map((t) => t.state.id);
    if (!flagged.length) return setNotice('Nothing needs you right now');
    const after = flagged[(flagged.indexOf(selectedId ?? '') + 1) % flagged.length]!;
    setSelectedId(after);
    setSelectedTodoId(undefined);
  };
  const items = s?.items ?? [];
  const enterTodos = () => {
    if (!items.length) return;
    setFocus('todos');
    if (!items.some((i) => i.id === selectedTodoId)) {
      setSelectedTodoId((items.find((i) => i.status === 'active') ?? items[items.length - 1])?.id);
    }
  };
  const moveTodo = (delta: number) => {
    if (!items.length) return;
    const idx = items.findIndex((i) => i.id === selectedTodoId);
    const next = idx === -1 ? items.length - 1 : Math.min(items.length - 1, Math.max(0, idx + delta));
    setSelectedTodoId(items[next]!.id);
  };
  const toggleExpanded = () => {
    if (!selectedTodoId) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(selectedTodoId)) next.delete(selectedTodoId);
      else next.add(selectedTodoId);
      return next;
    });
  };

  const openConfirm = (kind: 'merge' | 'discard') => {
    if (!thread) return setNotice(kind === 'merge' ? 'Select a thread to merge' : 'Select a thread to discard');
    const t = thread;
    const id = t.state.id;
    setConfirm({ kind, threadId: id, title: t.state.title } as any);
    const load = kind === 'merge' ? manager.previewMerge(t) : manager.previewDiscard(t);
    load
      .then((preview: any) => setConfirm((c) => (c && c.threadId === id && c.kind === kind ? ({ ...c, preview } as any) : c)))
      .catch((err: any) => {
        setConfirm(null);
        setError(`Couldn't check the branch: ${err.message}`);
      });
  };

  const runConfirm = () => {
    if (!confirm?.preview || confirm.running) return;
    const t = manager.get(confirm.threadId);
    if (!t) return setConfirm(null);
    setConfirm({ ...confirm, running: true } as any);
    if (confirm.kind === 'merge') {
      void manager.merge(t).then((res) => {
        setConfirm(null);
        if (res.type === 'merged') {
          setSelectedId(null);
          setFocus('threads');
        } else if (res.type === 'error') {
          setError(res.message);
        }
      });
    } else {
      void manager.discard(t).then(() => {
        setConfirm(null);
        setSelectedId(null);
        setFocus('threads');
      });
    }
  };

  const toggleSidebar = () => {
    setNotice(hideSidebar ? null : 'Full width: drag to select text · PgUp/PgDn scroll · f to go back');
    setHideSidebar((h) => !h);
  };
  useEffect(() => {
    onMouseCapture?.(!hideSidebar);
  }, [hideSidebar, onMouseCapture]);

  /** Copy the selected thread's last Claude reply, as the raw markdown it sent (no wrapping or bullets). */
  const copyLastReply = () => {
    const last = s ? [...s.transcript].reverse().find((e) => e.kind === 'assistant') : undefined;
    if (!last) return setNotice(thread ? 'No reply from Claude to copy yet' : 'Select a thread to copy from');
    void copyToClipboard(last.text).then((how) =>
      how ? setNotice(`Copied Claude's last reply (${last.text.length} chars)`) : setError("Couldn't reach the clipboard"),
    );
  };

  const quit = async () => {
    setQuitting(true);
    try {
      await manager.stopAll();
      await onExit?.();
    } finally {
      exit();
    }
  };

  const submit = (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    setEditor({ text: '', cursor: 0 });
    const history = historyRef.current!;
    if (history[history.length - 1] !== text) {
      history.push(text);
      appendHistory(repoRoot, text);
    }
    historyNav.current = { index: null, draft: '' };
    scrollRef.current.scroll = 0;
    setError(null);
    if (!thread) {
      // Master row: start a new thread. Selection stays here so you can keep sending ideas.
      manager.createFromMessage(text);
      setNotice('Starting a new thread…');
      return;
    }
    if (mode === 'now') thread.sendNow(text);
    else if (mode === 'followup') thread.addFollowup(text);
    else thread.addTodo(text);
  };

  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') {
      void quit();
      return;
    }
    // The mouse wheel scrolls the transcript, wherever focus is. Other mouse events (clicks) are ignored
    // so their escape codes never reach the editor.
    const wheel = wheelDirection(ch);
    if (wheel !== null) {
      if (wheel) scrollBy(-wheel * WHEEL_STEP);
      return;
    }
    if (key.pageUp || key.pageDown) {
      const page = Math.max(1, bodyHeight - 2);
      scrollBy(key.pageUp ? page : -page);
      return;
    }
    setNotice(null);
    if (confirm) {
      // y confirms; any other key cancels. Nothing is done while it's already running.
      if (confirm.running) return;
      const blocked = confirm.kind === 'merge' && !!confirm.preview?.blockers.length;
      if (ch === 'y' && confirm.preview && !blocked) runConfirm();
      else if (confirm.preview || key.escape) setConfirm(null);
      return;
    }
    setError(null);
    if (focus === 'threads') {
      if (key.upArrow || ch === 'k') moveThread(-1);
      else if (key.downArrow || ch === 'j') moveThread(1);
      else if (key.rightArrow || ch === 'l') enterTodos();
      else if (key.return || key.escape || ch === '/') setFocus('input');
      else if (ch === 'n') nextNeedingYou();
      else if (ch === 'm') openConfirm('merge');
      else if (ch === 'x') openConfirm('discard');
      else if (ch === 'i') thread?.interrupt();
      else if (ch === 'r') thread?.retrySetup();
      else if (ch === 's') thread?.skipSetup();
      else if (ch === 'c') copyLastReply();
      else if (ch === 'f') toggleSidebar();
      else if (ch === 'q') void quit();
      return;
    }
    if (focus === 'todos') {
      if (key.upArrow || ch === 'k') moveTodo(-1);
      else if (key.downArrow || ch === 'j') moveTodo(1);
      else if (ch === ' ' || ch === 'e') toggleExpanded();
      else if (key.leftArrow || ch === 'h' || key.escape) setFocus('threads');
      else if (key.return || ch === '/') setFocus('input');
      else if (ch === 'm') openConfirm('merge');
      else if (ch === 'x') openConfirm('discard');
      else if (ch === 'i') thread?.interrupt();
      else if (ch === 'c') copyLastReply();
      else if (ch === 'f') toggleSidebar();
      else if (ch === 'q') void quit();
      return;
    }
    if (pendingQuestion && thread) {
      if (key.escape && !questionUi.typing) return setFocus('threads');
      const qa = questionKey(questionUi, pendingQuestion.questions, ch, key, Math.max(4, inputTextWidth(size.cols) - 6));
      if (qa.type === 'update') setQuestionUi(qa.state);
      else if (qa.type === 'done') thread.answerQuestion(qa.answers);
      else if (qa.type === 'decline') thread.declineQuestion();
      return;
    }
    // Re-read the token from the live editor: keys can arrive faster than renders.
    const liveToken = pickerOpen ? atToken(editorRef.current) : null;
    if (pickerOpen && liveToken && liveToken.start === token?.start) {
      if (key.upArrow || key.downArrow) {
        pickerSel.current = (pickerSel.current + (key.upArrow ? -1 : 1) + suggestions.length) % suggestions.length;
        return bumpEditor();
      }
      if (key.tab || (key.return && !key.shift && !key.meta)) {
        const chosen = suggestions[pickerSel.current]!;
        pickerSel.current = 0;
        return setEditor(insertPath(editorRef.current, liveToken, chosen));
      }
      if (key.escape) {
        pickerDismissed.current = liveToken.start;
        return bumpEditor();
      }
    }
    if (key.escape) return setFocus('threads');
    if (key.tab) {
      if (thread) setMode((m) => nextMode[m]);
      return;
    }
    const action = applyKey(editorRef.current, ch, key, inputWrapWidth);
    switch (action.type) {
      case 'edit':
        // A new query starts at the top of the list.
        if (action.state.text !== editorRef.current.text) pickerSel.current = 0;
        setEditor(action.state);
        break;
      case 'submit':
        submit(action.text);
        break;
      case 'history': {
        const res = navigateHistory(historyRef.current!, historyNav.current, editorRef.current.text, action.direction);
        if (res) {
          historyNav.current = res.nav;
          setEditor({ text: res.text, cursor: res.text.length });
        }
        break;
      }
    }
  });

  // One column is kept free so the cursor can sit after the last character of a full line.
  const inputWrapWidth = inputTextWidth(size.cols) - 1;
  const inputVisual = wrapWithOffsets(input, inputWrapWidth);
  const caret = cursorPosition(inputVisual, editorRef.current.cursor);
  const panel = confirm
    ? confirm.kind === 'merge'
      ? mergePanelLines(confirm.preview, confirm.title, inputTextWidth(size.cols), !!confirm.running)
      : discardPanelLines(confirm.preview, confirm.title, inputTextWidth(size.cols), !!confirm.running)
    : pendingQuestion
      ? questionPanelLines(pendingQuestion.questions, questionUi, inputTextWidth(size.cols), focus === 'input')
      : null;
  const { cols, rows, tooSmall, sidebarWidth, bodyHeight, transcriptWidth, inputLines } = panel
    ? computeLayout(size.cols, size.rows, panel.length, panel.length, hideSidebar)
    : computeLayout(size.cols, size.rows, inputVisual.length, undefined, hideSidebar, suggestions.length);
  const target = confirm
    ? `${confirm.title} · ${confirm.kind === 'merge' ? 'MERGE' : 'DISCARD'}`
    : !thread
    ? 'new thread'
    : pendingQuestion
      ? `${s!.slug} · QUESTION`
      : awaitingReply
        ? `${s!.slug} · REPLY`
        : `${s!.slug} · ${modeLabel[mode]}`;
  const inputColor = confirm ? (confirm.kind === 'merge' ? 'yellow' : 'red') : !thread ? 'blue' : pendingQuestion || awaitingReply ? 'yellow' : modeColor[mode];

  if (tooSmall) {
    return (
      <Box flexDirection="column" width={cols} height={rows - 1} justifyContent="center" alignItems="center">
        <Text bold>Terminal too small</Text>
        <Text dimColor wrap="truncate">
          {cols}×{rows} · needs {MIN_COLS}×{MIN_ROWS}
        </Text>
        <Text dimColor wrap="truncate">
          Zoom out or enlarge the window
        </Text>
      </Box>
    );
  }

  let mainLines: Line[];
  if (s) {
    const sc = scrollRef.current;
    let view = transcriptView(s.transcript, transcriptWidth, bodyHeight, sc.scroll);
    // Output arrived while scrolled up: shift by the same amount so the lines you're reading stay put.
    if (sc.scroll > 0 && sc.width === transcriptWidth && sc.total > 0 && view.total > sc.total) {
      view = transcriptView(s.transcript, transcriptWidth, bodyHeight, sc.scroll + view.total - sc.total);
    }
    Object.assign(sc, { scroll: view.scroll, total: view.total, width: transcriptWidth });
    mainLines = view.lines;
  } else {
    mainLines = masterLines(manager, transcriptWidth).slice(0, bodyHeight).map((segs) => ({ segs }));
  }
  // The box grows with the text up to a cap; past that it scrolls to keep the cursor's line in view.
  const top = Math.min(Math.max(0, inputVisual.length - inputLines), Math.max(0, caret.row - inputLines + 1));
  const shownRows = inputVisual.slice(top, top + inputLines);
  const hiddenBelow = inputVisual.length - (top + shownRows.length);
  const placeholder = !thread
    ? 'Describe a task to start a new thread…'
    : awaitingReply
      ? "Reply to Claude's question…"
      : mode === 'now' ? 'Redirect the thread now…' : mode === 'followup' ? 'Add a follow-up…' : 'Add a todo…';
  const help = quitting
    ? 'Stopping threads…'
    : confirm
      ? confirm.running ? 'Working…' : 'y confirms · any other key cancels'
    : pickerOpen
      ? '↑/↓ choose · Tab/Enter insert · Esc close'
    : error ?? notice ?? (focus === 'threads'
      ? s?.status === 'setup-failed'
        ? 'r retry setup · s skip setup · ↑/↓ thread · Enter type · q quit'
        : '↑/↓ thread · Enter type · m merge · x discard · n next · → todos · i interrupt · c copy reply · f full width · q quit'
      : focus === 'todos'
        ? '↑/↓ todo · Space expand · ← threads · Enter type · m merge · x discard · c copy reply · f full width'
        : pendingQuestion
          ? questionUi.typing
            ? 'Enter answer · Esc back to options'
            : `↑/↓ choose · Enter select · 1-9 pick${pendingQuestion.questions[questionUi.index]?.multiSelect ? ' · Space toggle' : ''} · Ctrl-X decline · Esc threads`
          : !thread
            ? 'Enter starts a new thread · \\⏎ newline · ↑ history · Esc threads'
            : mode === 'now'
              ? 'Enter interrupts and sends now · Tab mode · Esc threads'
              : 'Enter send · \\⏎ newline · ↑ history · Tab mode · Esc threads');

  // ---- header ----
  const all = manager.threads;
  const totalCost = all.reduce((n, t) => n + t.state.costUsd, 0);
  const rl = all.map((t) => t.state.rateLimit).filter(Boolean);
  const fiveHour = rl.length ? Math.max(...rl.map((r) => r!.fiveHour ?? 0)) : undefined;
  const sevenDay = rl.length ? Math.max(...rl.map((r) => r!.sevenDay ?? 0)) : undefined;
  const needCount = manager.needsYouCount;

  // ---- sidebar ----
  const inner = Math.max(1, sidebarWidth - 4);
  const innerHeight = Math.max(1, bodyHeight - 2);
  const ordered = manager.ordered();
  type Row = { key: string; el: ReactElement };
  const threadRows: Row[] = [];
  threadRows.push({
    key: 'master',
    el: <SideRow glyph="◆" glyphColor="blue" name="Master" label="new thread" width={inner} selected={selectedId === null} active={focus === 'threads'} />,
  });
  for (const p of manager.pending) {
    threadRows.push({ key: p.id, el: <SideRow glyph="⋯" name={p.label} label={p.stage === 'naming' ? 'naming' : 'worktree'} width={inner} selected={false} active={false} dim /> });
  }
  for (const t of ordered) {
    const b = threadBadge(t.state);
    threadRows.push({
      key: t.state.id,
      el: <SideRow glyph={b.glyph} glyphColor={b.color} name={t.state.title} label={b.label} labelColor={b.labelColor} width={inner} selected={selectedId === t.state.id} active={focus === 'threads'} />,
    });
  }
  const listMax = Math.max(3, Math.floor(innerHeight / 2));
  const listHeight = Math.min(threadRows.length, listMax);
  const selRow = Math.max(0, threadRows.findIndex((r) => r.key === (selectedId ?? 'master')));
  const listTop = Math.min(Math.max(0, selRow - listHeight + 1), Math.max(0, threadRows.length - listHeight));
  const shownThreadRows = threadRows.slice(listTop, listTop + listHeight);
  const todoHeight = Math.max(0, innerHeight - listHeight - 1);
  const doneCount = items.filter((i) => i.status === 'done').length;

  return (
    <Box flexDirection="column" width={cols} height={rows - 1}>
      <Box justifyContent="space-between" height={1}>
        <Text bold wrap="truncate">
          baton <Text dimColor>· {basename(repoRoot)} · base {baseBranch}</Text>
          {sidebarWidth === 0 ? <Text dimColor> · {s ? `${s.title} · ${needsYou(s) ?? s.status} · ${doneCount}/${items.length}` : 'Master'}</Text> : null}
        </Text>
        <Box flexShrink={0} marginLeft={1}>
          <Text wrap="truncate">
            {needCount ? <Text color={ATTENTION} bold>{needCount} need{needCount === 1 ? 's' : ''} you · </Text> : null}
            <Text dimColor>
              {manager.runningCount}/{manager.maxRunning} running · 5h {pct(fiveHour)} · 7d {pct(sevenDay)} · ${totalCost.toFixed(3)}
            </Text>
          </Text>
        </Box>
      </Box>
      <Box height={bodyHeight}>
        {sidebarWidth > 0 && (
          <Box flexDirection="column" width={sidebarWidth} flexShrink={0} borderStyle="round" borderColor={focus === 'input' ? 'gray' : 'white'} paddingX={1}>
            {shownThreadRows.map((r) => (
              <Box key={r.key}>{r.el}</Box>
            ))}
            <Text dimColor wrap="truncate">
              {('─ ' + (s ? 'Todos' : 'Master') + ' ').padEnd(inner, '─')}
            </Text>
            {s ? (
              items.length ? (
                layoutTodos(items, focus === 'todos' ? selectedTodoId : undefined, expanded, inner, todoHeight).map((row) => (
                  <Text key={row.key} wrap="truncate" inverse={row.selected}>
                    {row.glyph ? <Text color={row.selected ? undefined : row.glyph.color}>{row.glyph.glyph}</Text> : ' '} {row.text}
                  </Text>
                ))
              ) : (
                <Text dimColor wrap="truncate">No todos yet</Text>
              )
            ) : (
              <Text dimColor wrap="wrap">Typing here starts a new thread.</Text>
            )}
          </Box>
        )}
        <Box flexDirection="column" flexGrow={1} paddingX={1} overflow="hidden">
          {mainLines.map((l, i) => (
            <SegLine key={i} segs={l.segs} />
          ))}
        </Box>
      </Box>
      <Box borderStyle="round" borderColor={focus === 'input' || confirm ? inputColor : 'gray'} paddingX={1} flexDirection="column" height={inputLines + 2}>
        {panel ? panel.slice(0, inputLines).map((segs, i) => <SegLine key={i} segs={segs} />) : shownRows.map((vl, i) => {
          const row = top + i;
          const lineStr = input.slice(vl.start, vl.end);
          const prefix = row === 0 ? '> ' : (i === 0 && top > 0) || (i === shownRows.length - 1 && hiddenBelow > 0) ? '… ' : '  ';
          const hasCaret = focus === 'input' && row === caret.row;
          return (
            <Text key={row} wrap="truncate">
              <Text color={focus === 'input' ? inputColor : 'gray'}>{prefix}</Text>
              {!input ? (
                <>
                  {hasCaret && <Text inverse> </Text>}
                  <Text dimColor>{placeholder}</Text>
                </>
              ) : hasCaret ? (
                <>
                  {lineStr.slice(0, caret.col)}
                  <Text inverse>{lineStr[caret.col] ?? ' '}</Text>
                  {lineStr.slice(caret.col + 1)}
                </>
              ) : (
                lineStr || ' '
              )}
            </Text>
          );
        })}
      </Box>
      {pickerOpen && (
        <Box flexDirection="column" height={suggestions.length} paddingX={2}>
          {suggestions.map((p, i) => (
            <Text key={p} wrap="truncate-start" inverse={i === pickerSel.current} color={i === pickerSel.current ? undefined : p.endsWith('/') ? 'blue' : undefined}>
              {i === pickerSel.current ? '› ' : '  '}@{p}
            </Text>
          ))}
        </Box>
      )}
      <Box justifyContent="space-between" height={1}>
        <Box flexShrink={0} marginRight={2}>
          <Text color={inputColor} wrap="truncate">
            → {target}
          </Text>
        </Box>
        <Text color={error ? 'red' : undefined} dimColor={!error} wrap="truncate">
          {help}
        </Text>
      </Box>
    </Box>
  );
}
