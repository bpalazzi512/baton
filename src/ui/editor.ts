/**
 * Line editor for the input box, modeled on Claude Code's prompt input:
 * cursor movement, word jumps, readline-style shortcuts, `\`+Enter / Shift+Enter / Option+Enter for
 * a newline, and ↑/↓ that move between lines and fall through to history at the top/bottom.
 * Pure functions only, so every key can be tested without a terminal.
 */

export interface EditorState {
  text: string;
  /** Offset into `text`, 0..text.length. */
  cursor: number;
}

/** The subset of Ink's key info the editor uses. */
export interface EditorKey {
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  home?: boolean;
  end?: boolean;
  return?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  tab?: boolean;
  escape?: boolean;
}

export type EditorAction =
  | { type: 'edit'; state: EditorState }
  | { type: 'submit'; text: string }
  | { type: 'history'; direction: 'prev' | 'next' }
  | { type: 'none' };

export interface VisualLine {
  /** Offsets into the full text; `text.slice(start, end)` is what's shown. */
  start: number;
  end: number;
}

/**
 * Word-wrap `text` to `width` columns, keeping offsets so the cursor can be placed and moved.
 * A space at a wrap point is consumed by the break; explicit newlines always start a new line.
 */
export function wrapWithOffsets(text: string, width: number): VisualLine[] {
  const w = Math.max(1, width);
  const lines: VisualLine[] = [];
  let ps = 0;
  while (true) {
    const nl = text.indexOf('\n', ps);
    const pe = nl === -1 ? text.length : nl;
    if (ps === pe) lines.push({ start: ps, end: pe });
    let s = ps;
    while (s < pe) {
      if (pe - s <= w) {
        lines.push({ start: s, end: pe });
        break;
      }
      const br = text.lastIndexOf(' ', s + w);
      if (br > s) {
        lines.push({ start: s, end: br });
        s = br + 1;
        // A break right at the paragraph's end leaves the cursor on a fresh, empty line.
        if (s === pe) lines.push({ start: s, end: s });
      } else {
        lines.push({ start: s, end: s + w });
        s += w;
      }
    }
    if (nl === -1) break;
    ps = nl + 1;
  }
  return lines;
}

/** Row and column of `cursor` within the wrapped lines. */
export function cursorPosition(lines: VisualLine[], cursor: number): { row: number; col: number } {
  let row = 0;
  for (let i = 0; i < lines.length; i++) if (lines[i]!.start <= cursor) row = i;
  return { row, col: cursor - lines[row]!.start };
}

const isWordChar = (c: string | undefined) => !!c && /[\p{L}\p{N}_]/u.test(c);

export function wordLeft(text: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && !isWordChar(text[i - 1])) i--;
  while (i > 0 && isWordChar(text[i - 1])) i--;
  return i;
}

export function wordRight(text: string, cursor: number): number {
  let i = cursor;
  while (i < text.length && !isWordChar(text[i])) i++;
  while (i < text.length && isWordChar(text[i])) i++;
  return i;
}

const edit = (text: string, cursor: number): EditorAction => ({ type: 'edit', state: { text, cursor } });

/**
 * Apply one keypress. `width` is the wrap width (so ↑/↓/Home/End work on what you see).
 * Returns what happened; the caller owns history and submission.
 */
export function applyKey(state: EditorState, input: string, key: EditorKey, width: number): EditorAction {
  const { text, cursor } = state;
  const before = text.slice(0, cursor);
  const after = text.slice(cursor);

  // ---- Enter: newline or submit ----
  if (key.return) {
    // Shift+Enter / Option+Enter (terminals that report them) insert a newline, like Claude Code.
    if (key.shift || key.meta) return edit(before + '\n' + after, cursor + 1);
    // `\` right before the cursor + Enter: replace the backslash with a newline.
    if (before.endsWith('\\')) return edit(before.slice(0, -1) + '\n' + after, cursor);
    return { type: 'submit', text };
  }

  const lines = wrapWithOffsets(text, width);
  const pos = cursorPosition(lines, cursor);
  const line = lines[pos.row]!;

  // ---- vertical movement / history ----
  if (key.upArrow) {
    if (pos.row === 0) return { type: 'history', direction: 'prev' };
    const target = lines[pos.row - 1]!;
    return edit(text, Math.min(target.start + pos.col, target.end));
  }
  if (key.downArrow) {
    if (pos.row === lines.length - 1) return { type: 'history', direction: 'next' };
    const target = lines[pos.row + 1]!;
    return edit(text, Math.min(target.start + pos.col, target.end));
  }

  // ---- word jumps: Option/Ctrl+←/→, or Esc-b / Esc-f (macOS Option as Meta) ----
  if ((key.leftArrow && (key.meta || key.ctrl)) || (key.meta && input === 'b')) return edit(text, wordLeft(text, cursor));
  if ((key.rightArrow && (key.meta || key.ctrl)) || (key.meta && input === 'f')) return edit(text, wordRight(text, cursor));

  // ---- character movement ----
  if (key.leftArrow || (key.ctrl && input === 'b')) return edit(text, Math.max(0, cursor - 1));
  if (key.rightArrow || (key.ctrl && input === 'f')) return edit(text, Math.min(text.length, cursor + 1));
  if (key.home || (key.ctrl && input === 'a')) return edit(text, line.start);
  if (key.end || (key.ctrl && input === 'e')) return edit(text, line.end);

  // ---- deletion ----
  // Option+Backspace / Ctrl+W: delete the word before the cursor.
  if (((key.backspace || key.delete) && key.meta) || (key.ctrl && input === 'w')) {
    const to = wordLeft(text, cursor);
    return edit(text.slice(0, to) + after, to);
  }
  // On macOS, Backspace arrives as "delete" (\x7f); both mean delete-backward.
  if (key.backspace || key.delete) {
    if (cursor === 0) return { type: 'none' };
    return edit(before.slice(0, -1) + after, cursor - 1);
  }
  if (key.ctrl && input === 'd') {
    if (cursor === text.length) return { type: 'none' };
    return edit(before + after.slice(1), cursor);
  }
  // Ctrl+U: delete to the start of the line. Ctrl+K: delete to the end of the line.
  if (key.ctrl && input === 'u') {
    const from = text.lastIndexOf('\n', cursor - 1) + 1;
    return edit(text.slice(0, from) + after, from);
  }
  if (key.ctrl && input === 'k') {
    const nl = text.indexOf('\n', cursor);
    const to = nl === -1 ? text.length : nl;
    return edit(before + text.slice(to), cursor);
  }

  // ---- typing / paste ----
  if (input && !key.ctrl && !key.meta && !key.tab && !key.escape) return typeChunk(state, input);
  return { type: 'none' };
}

/**
 * Apply a chunk of typed or pasted bytes. Terminals batch input (paste, key repeat, fast typing),
 * so a chunk can mix text with Backspace bytes. Line breaks in a chunk are pasted newlines (they don't
 * submit), tabs become spaces, and other control bytes are dropped rather than inserted invisibly.
 */
export function typeChunk(state: EditorState, chunk: string): EditorAction {
  let text = state.text;
  let cursor = state.cursor;
  const normalized = chunk.replace(/\r\n?/g, '\n');
  let changed = false;
  for (const ch of normalized) {
    if (ch === '\x7f' || ch === '\b') {
      if (cursor > 0) {
        text = text.slice(0, cursor - 1) + text.slice(cursor);
        cursor--;
        changed = true;
      }
      continue;
    }
    const insert = ch === '\t' ? '    ' : ch === '\n' || ch >= ' ' ? ch : '';
    if (!insert) continue;
    text = text.slice(0, cursor) + insert + text.slice(cursor);
    cursor += insert.length;
    changed = true;
  }
  return changed ? edit(text, cursor) : { type: 'none' };
}

/**
 * Recall history, Claude Code style: ↑ steps back through earlier messages, ↓ steps forward,
 * and stepping past the newest one brings back what you were typing (the draft).
 */
export interface HistoryNav {
  /** Index into history while browsing; null when editing the draft. */
  index: number | null;
  draft: string;
}

export function navigateHistory(
  history: readonly string[],
  nav: HistoryNav,
  current: string,
  direction: 'prev' | 'next',
): { nav: HistoryNav; text: string } | null {
  if (!history.length) return null;
  if (direction === 'prev') {
    if (nav.index === 0) return null;
    const index = nav.index === null ? history.length - 1 : nav.index - 1;
    const draft = nav.index === null ? current : nav.draft;
    return { nav: { index, draft }, text: history[index]! };
  }
  if (nav.index === null) return null;
  if (nav.index >= history.length - 1) return { nav: { index: null, draft: '' }, text: nav.draft };
  return { nav: { index: nav.index + 1, draft: nav.draft }, text: history[nav.index + 1]! };
}
