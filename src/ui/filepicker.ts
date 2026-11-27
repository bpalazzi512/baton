/**
 * The `@` file picker for the input box, like Claude Code's: typing `@` (at the start or after a space)
 * opens a list of repo files and directories fuzzy-matched against what follows; Tab or Enter inserts
 * the highlighted path. The matching and editing helpers are pure so they can be tested without a terminal.
 */
import { execFile } from 'node:child_process';
import type { EditorState } from './editor.ts';

/** The `@query` token the cursor is in: `start` is the offset of the `@`. */
export interface AtToken {
  start: number;
  query: string;
}

/** The `@` token ending at the cursor, if any. `@` must start the text or follow whitespace (so emails don't trigger it). */
export function atToken(state: EditorState): AtToken | null {
  const before = state.text.slice(0, state.cursor);
  const m = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { start: before.length - m[1]!.length - 1, query: m[1]! };
}

/** Replace the `@query` token with the chosen path. Directories keep the picker open to drill in; files end with a space. */
export function insertPath(state: EditorState, token: AtToken, path: string): EditorState {
  const isDir = path.endsWith('/');
  const shown = /\s/.test(path) ? `"${path}"` : path;
  const insert = `@${shown}${isDir ? '' : ' '}`;
  const afterCursor = state.text.slice(state.cursor);
  // Don't double the space if one already follows.
  const tail = !isDir && afterCursor.startsWith(' ') ? afterCursor.slice(1) : afterCursor;
  const text = state.text.slice(0, token.start) + insert + tail;
  return { text, cursor: token.start + insert.length };
}

/** Files plus every directory that contains one (with a trailing `/`). */
export function withDirectories(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) {
    let i = f.indexOf('/');
    while (i !== -1) {
      dirs.add(f.slice(0, i + 1));
      i = f.indexOf('/', i + 1);
    }
  }
  return [...dirs, ...files];
}

const depth = (p: string) => (p.match(/\//g)?.length ?? 0) - (p.endsWith('/') ? 1 : 0);
const baseStart = (p: string) => p.lastIndexOf('/', p.length - 2) + 1;
const isBoundary = (c: string | undefined) => c === undefined || c === '/' || c === '_' || c === '-' || c === '.' || c === ' ';

/**
 * Fuzzy score of `path` for `query` (case-insensitive subsequence), or null if it doesn't match.
 * Higher is better: substring hits in the file name beat hits in the directory, matches on word
 * boundaries and runs of consecutive characters score extra, and shorter paths win ties.
 */
export function scorePath(path: string, query: string): number | null {
  if (!query) return -depth(path) * 10 - path.length / 100;
  const p = path.toLowerCase();
  const q = query.toLowerCase();
  const bs = baseStart(path);
  let score = 0;
  const sub = p.indexOf(q, bs);
  if (sub !== -1) score += sub === bs ? 120 : 80;
  else if (p.includes(q)) score += 40;
  // Greedy subsequence match with bonuses.
  let pi = 0;
  let prev = -2;
  for (const ch of q) {
    const at = p.indexOf(ch, pi);
    if (at === -1) return null;
    if (at === prev + 1) score += 6;
    if (isBoundary(p[at - 1])) score += 4;
    if (at >= bs) score += 2;
    prev = at;
    pi = at + 1;
  }
  return score - path.length / 10 - depth(path);
}

/** The best `limit` matches for `query`, best first. A query ending in `/` lists that directory's contents. */
export function rankPaths(paths: readonly string[], query: string, limit: number): string[] {
  const scored: { path: string; score: number }[] = [];
  const inDir = query.endsWith('/') ? query : null;
  for (const path of paths) {
    if (inDir) {
      if (!path.startsWith(inDir) || path === inDir) continue;
      // Direct children only, like listing a directory.
      if (depth(path) !== depth(inDir) + 1) continue;
      scored.push({ path, score: (path.endsWith('/') ? 1 : 0) - path.length / 1000 });
      continue;
    }
    const score = scorePath(path, query);
    if (score !== null) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((s) => s.path);
}

/** Tracked and untracked-but-not-ignored files under `root`, via git. */
export function listRepoFiles(root: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate'], { cwd: root, maxBuffer: 256 * 1024 * 1024 }, (err, out) => {
      resolve(err ? [] : out.split('\0').filter(Boolean));
    });
  });
}

/** Per-root cache of repo paths (files + directories), refreshed in the background when stale. */
export class FileIndex {
  private cache = new Map<string, { paths: string[]; at: number }>();
  private loading = new Set<string>();
  constructor(private staleMs = 5000, private list: (root: string) => Promise<string[]> = listRepoFiles) {}

  /** Cached paths for `root` (maybe stale). Starts a refresh when stale or missing; `onLoad` fires when it lands. */
  get(root: string, onLoad: () => void): string[] | undefined {
    const hit = this.cache.get(root);
    if ((!hit || Date.now() - hit.at > this.staleMs) && !this.loading.has(root)) {
      this.loading.add(root);
      void this.list(root).then((files) => {
        this.loading.delete(root);
        this.cache.set(root, { paths: withDirectories(files), at: Date.now() });
        onLoad();
      });
    }
    return hit?.paths;
  }
}
