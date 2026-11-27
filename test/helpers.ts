import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));

/** A throwaway git repo on `main` with one commit, plus an isolated HARNESS_HOME. */
export function makeRepo(): { root: string; home: string; cleanup: () => void } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'harness-test-')));
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const g = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test');
  g('commit', '-q', '--allow-empty', '-m', 'init');
  process.env.HARNESS_HOME = home;
  return { root, home, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

export function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export async function waitFor(cond: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
