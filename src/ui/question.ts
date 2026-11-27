import type { AskedQuestion } from '../thread.ts';
import { applyKey, cursorPosition, wrapWithOffsets, type EditorKey, type EditorState } from './editor.ts';
import { wrapSegs, type Seg, type StyledLine } from './markdown.ts';

/** UI state for answering an AskUserQuestion: one question at a time, like Claude Code. */
export interface QuestionUiState {
  index: number;
  /** Highlighted row: 0..options.length (the last row is "Type something else…"). */
  cursor: number;
  /** Toggled options for multi-select questions. */
  checked: number[];
  /** Typing a custom answer. */
  typing: EditorState | null;
  answers: Record<string, string>;
}

export const initialQuestionUi = (): QuestionUiState => ({ index: 0, cursor: 0, checked: [], typing: null, answers: {} });

export type QuestionAction =
  | { type: 'update'; state: QuestionUiState }
  | { type: 'done'; answers: Record<string, string> }
  | { type: 'decline' }
  | { type: 'none' };

/** Label of the extra free-text row under the options. */
export const OTHER_LABEL = 'Type something else…';

function record(state: QuestionUiState, questions: AskedQuestion[], answer: string): QuestionAction {
  const q = questions[state.index]!;
  const answers = { ...state.answers, [q.question]: answer };
  if (state.index + 1 >= questions.length) return { type: 'done', answers };
  return { type: 'update', state: { index: state.index + 1, cursor: 0, checked: [], typing: null, answers } };
}

export function questionKey(state: QuestionUiState, questions: AskedQuestion[], input: string, key: EditorKey, width: number): QuestionAction {
  const q = questions[state.index];
  if (!q) return { type: 'none' };
  if (key.ctrl && input === 'x') return { type: 'decline' };

  // Free-text answer: a one-line editor; Enter submits, Esc goes back to the options.
  if (state.typing) {
    if (key.escape) return { type: 'update', state: { ...state, typing: null } };
    const a = applyKey(state.typing, input, key, width);
    if (a.type === 'submit') return a.text.trim() ? record(state, questions, a.text.trim()) : { type: 'none' };
    if (a.type === 'edit') return { type: 'update', state: { ...state, typing: a.state } };
    return { type: 'none' };
  }

  const rows = q.options.length + 1; // + "Type something else…"
  const otherRow = q.options.length;
  if (key.upArrow) return { type: 'update', state: { ...state, cursor: (state.cursor - 1 + rows) % rows } };
  if (key.downArrow || key.tab) return { type: 'update', state: { ...state, cursor: (state.cursor + 1) % rows } };

  // Number keys pick an option directly (toggle it, for multi-select).
  const n = /^[1-9]$/.test(input) ? Number(input) - 1 : -1;
  if (n >= 0 && n < q.options.length) {
    if (!q.multiSelect) return record(state, questions, q.options[n]!.label);
    return { type: 'update', state: { ...state, cursor: n, checked: toggle(state.checked, n) } };
  }

  if (input === ' ' && q.multiSelect && state.cursor < otherRow) {
    return { type: 'update', state: { ...state, checked: toggle(state.checked, state.cursor) } };
  }

  if (key.return) {
    if (state.cursor === otherRow) return { type: 'update', state: { ...state, typing: { text: '', cursor: 0 } } };
    if (!q.multiSelect) return record(state, questions, q.options[state.cursor]!.label);
    const picked = state.checked.length ? state.checked : [state.cursor];
    return record(state, questions, [...picked].sort((a, b) => a - b).map((i) => q.options[i]!.label).join(', '));
  }
  return { type: 'none' };
}

function toggle(list: number[], n: number): number[] {
  return list.includes(n) ? list.filter((x) => x !== n) : [...list, n];
}

/** Lines for the question panel (rendered inside the input box's border), Claude Code style. */
export function questionPanelLines(questions: AskedQuestion[], ui: QuestionUiState, width: number, focused: boolean): StyledLine[] {
  const q = questions[ui.index];
  if (!q) return [];
  const out: StyledLine[] = [];
  const head: Seg[] = [{ text: `☐ ${q.header || 'Question'}`, color: 'yellow', bold: true }];
  if (questions.length > 1) head.push({ text: `  ${ui.index + 1} of ${questions.length}`, dim: true });
  out.push(head);
  out.push(...wrapSegs([{ text: q.question, bold: true }], width));
  out.push([]);
  q.options.forEach((opt, i) => {
    const active = focused && ui.cursor === i && !ui.typing;
    const box = q.multiSelect ? (ui.checked.includes(i) ? '[x] ' : '[ ] ') : '';
    out.push([
      { text: active ? '❯ ' : '  ', color: 'cyan' },
      { text: `${i + 1}. ${box}${opt.label}`, color: active ? 'cyan' : undefined, bold: active },
    ]);
    if (opt.description) out.push(...wrapSegs([{ text: opt.description, dim: true }], width, [{ text: '     ' }]));
  });
  const otherIdx = q.options.length;
  if (ui.typing) {
    // Inline editor for a custom answer, with a visible caret.
    const lines = wrapWithOffsets(ui.typing.text, Math.max(4, width - 6));
    const pos = cursorPosition(lines, ui.typing.cursor);
    lines.forEach((vl, row) => {
      const str = ui.typing!.text.slice(vl.start, vl.end);
      const segs: Seg[] = [{ text: row === 0 ? '❯ > ' : '    ', color: 'cyan' }];
      if (row === pos.row && focused) {
        segs.push({ text: str.slice(0, pos.col) }, { text: str[pos.col] ?? ' ', inverse: true }, { text: str.slice(pos.col + 1) });
      } else segs.push({ text: str });
      out.push(segs);
    });
  } else {
    const active = focused && ui.cursor === otherIdx;
    out.push([
      { text: active ? '❯ ' : '  ', color: 'cyan' },
      { text: `${otherIdx + 1}. ${OTHER_LABEL}`, color: active ? 'cyan' : undefined, dim: !active },
    ]);
  }
  return out;
}
