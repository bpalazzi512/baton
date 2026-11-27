import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { repoDataDir } from './paths.ts';

/** Input history per repo, like Claude Code's: survives restarts, newest last. */
export function historyFile(repoRoot: string): string {
  return join(repoDataDir(repoRoot), 'input-history.jsonl');
}

export function loadHistory(repoRoot: string, limit = 200): string[] {
  try {
    const lines = readFileSync(historyFile(repoRoot), 'utf8').split('\n').filter(Boolean);
    const out: string[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        const text = JSON.parse(line);
        if (typeof text === 'string') out.push(text);
      } catch {
        // skip corrupt lines
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function appendHistory(repoRoot: string, text: string): void {
  try {
    const file = historyFile(repoRoot);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(text) + '\n');
  } catch {
    // History is a convenience; never fail a submit over it.
  }
}
