import { useStdout } from 'ink';
import { useEffect, useState } from 'react';

export const MIN_COLS = 40;
export const MIN_ROWS = 10;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;

export interface ScreenLayout {
  cols: number;
  rows: number;
  /** Terminal is below the minimum; render a "too small" notice instead of the UI. */
  tooSmall: boolean;
  /** 0 when the sidebar is hidden (narrow terminals). */
  sidebarWidth: number;
  /** Rows available to the sidebar/transcript row. */
  bodyHeight: number;
  /** Input text lines shown inside the input box (it grows with wrapped input, up to a cap). */
  inputLines: number;
  transcriptWidth: number;
}

/** Width available for input text: box borders (2) + padding (2) + the "> " prompt (2). */
export function inputTextWidth(cols: number): number {
  return Math.max(4, (cols || DEFAULT_COLS) - 6);
}

/** The input box grows with wrapped text up to a third of the screen (max 10 lines), like Claude Code's. */
export function maxInputLines(rows: number): number {
  return Math.min(10, Math.max(1, Math.floor((rows || DEFAULT_ROWS) / 3)));
}

/**
 * Size every region from the terminal size. Total height is rows - 1: header (1) + body + input box
 * (wrapped lines + 2 borders) + status line (1), leaving the last row free so the frame never scrolls.
 */
export function computeLayout(cols: number, rows: number, inputLineCount = 1, inputCap?: number, hideSidebar = false, extraRows = 0): ScreenLayout {
  const c = cols || DEFAULT_COLS;
  const r = rows || DEFAULT_ROWS;
  // Question panels may grow taller than typed input, but always leave the transcript a few rows.
  const cap = inputCap === undefined ? maxInputLines(r) : Math.max(1, Math.min(inputCap, r - 10));
  const inputLines = Math.min(Math.max(1, inputLineCount), cap);
  const tooSmall = c < MIN_COLS || r < MIN_ROWS;
  // Sidebar: 34 wide on normal terminals, about a third of the width on smaller ones, hidden below 70 columns.
  // It can also be hidden on purpose (full-width mode), so selecting transcript text doesn't pick up sidebar rows.
  const sidebarWidth = hideSidebar || c < 70 ? 0 : Math.min(34, Math.max(24, Math.floor(c * 0.34)));
  // extraRows: rows shown under the input box (the @ file picker's suggestions).
  const bodyHeight = Math.max(3, r - 5 - inputLines - extraRows);
  // Transcript box has 1 column of padding on each side.
  const transcriptWidth = Math.max(10, c - sidebarWidth - 2);
  return { cols: c, rows: r, tooSmall, sidebarWidth, bodyHeight, transcriptWidth, inputLines };
}

/** Current terminal size; re-renders the component whenever the terminal is resized (including zoom). */
export function useTerminalSize(): { cols: number; rows: number } {
  const { stdout } = useStdout();
  const read = () => ({ cols: stdout?.columns || DEFAULT_COLS, rows: stdout?.rows || DEFAULT_ROWS });
  const [size, setSize] = useState(read);
  useEffect(() => {
    if (!stdout) return;
    const onResize = () => setSize(read());
    stdout.on('resize', onResize);
    onResize();
    return () => {
      stdout.off('resize', onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stdout]);
  return size;
}
