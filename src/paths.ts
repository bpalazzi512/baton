import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

/** Root for all harness data: ~/.baton (override with BATON_HOME). */
export function harnessHome(): string {
  return process.env.BATON_HOME ?? join(homedir(), '.baton');
}

/** Per-repo data dir: ~/.baton/<repo-name>-<hash8>. */
export function repoDataDir(repoRoot: string): string {
  const hash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 8);
  return join(harnessHome(), `${basename(repoRoot)}-${hash}`);
}

export function worktreesDir(repoRoot: string): string {
  return join(repoDataDir(repoRoot), 'worktrees');
}

export function slugify(text: string, maxWords = 5): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, maxWords)
    .join('-')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || 'thread';
}
