import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { worktreesDir } from './paths.ts';

const execFileAsync = promisify(execFile);

export class GitError extends Error {
  constructor(public args: string[], public stderr: string) {
    super(`git ${args.join(' ')} failed: ${stderr.trim()}`);
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trimEnd();
  } catch (err: any) {
    throw new GitError(args, err?.stderr?.toString() ?? String(err));
  }
}

export async function repoRoot(cwd: string): Promise<string> {
  return git(cwd, ['rev-parse', '--show-toplevel']);
}

async function branchExists(cwd: string, branch: string): Promise<boolean> {
  try {
    await git(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** The configured main branch if it exists, otherwise the repo root's current branch. */
export async function resolveMainBranch(root: string, preferred = 'main'): Promise<string> {
  if (await branchExists(root, preferred)) return preferred;
  return git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

export interface Worktree {
  path: string;
  branch: string;
  slug: string;
}

/** Create `harness/<slug>` from `base` in a worktree outside the repo. Picks a free slug. */
export async function createWorktree(root: string, slug: string, base: string): Promise<Worktree> {
  const dir = worktreesDir(root);
  mkdirSync(dir, { recursive: true });
  let candidate = slug;
  for (let n = 2; existsSync(join(dir, candidate)) || (await branchExists(root, `harness/${candidate}`)); n++) {
    candidate = `${slug}-${n}`;
  }
  const path = join(dir, candidate);
  const branch = `harness/${candidate}`;
  await git(root, ['worktree', 'add', '-b', branch, path, base]);
  // Resolve symlinks (macOS /var -> /private/var) so paths match what Claude reports.
  return { path: realpathSync(path), branch, slug: candidate };
}

/** Stage everything and commit. Returns the new commit sha, or null if there was nothing to commit. */
export async function commitAll(cwd: string, message: string): Promise<string | null> {
  await git(cwd, ['add', '-A']);
  const status = await git(cwd, ['status', '--porcelain']);
  if (!status) return null;
  await git(cwd, ['commit', '-q', '--no-verify', '-m', message]);
  return git(cwd, ['rev-parse', '--short', 'HEAD']);
}

// ---- merging / cleanup ----

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
  /** `git diff --stat` lines, one per file (without the summary line). */
  lines: string[];
}

/** Changes on `branch` since it left `base` (three-dot), as a diffstat. */
export async function diffStat(root: string, base: string, branch: string, width = 60): Promise<DiffStat> {
  const out = await git(root, ['diff', `--stat=${width}`, `${base}...${branch}`]);
  const all = out.split('\n').filter(Boolean);
  const summary = all.length ? all[all.length - 1]! : '';
  const num = (re: RegExp) => Number(re.exec(summary)?.[1] ?? 0);
  return {
    files: num(/(\d+) files? changed/),
    insertions: num(/(\d+) insertions?/),
    deletions: num(/(\d+) deletions?/),
    lines: all.slice(0, -1).map((l) => l.trimEnd()),
  };
}

export async function changedFiles(root: string, base: string, branch: string): Promise<string[]> {
  const out = await git(root, ['diff', '--name-only', `${base}...${branch}`]);
  return out.split('\n').filter(Boolean);
}

export async function currentBranch(cwd: string): Promise<string> {
  return git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

/** Paths with uncommitted changes (tracked or untracked) in a checkout. */
export async function dirtyFiles(cwd: string): Promise<string[]> {
  const out = await git(cwd, ['status', '--porcelain', '--untracked-files=all']);
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3).replace(/^.* -> /, ''));
}

export async function rebaseInProgress(worktree: string): Promise<boolean> {
  const dir = await git(worktree, ['rev-parse', '--git-dir']);
  const abs = (p: string) => (p.startsWith('/') ? p : join(worktree, p));
  return existsSync(join(abs(dir), 'rebase-merge')) || existsSync(join(abs(dir), 'rebase-apply'));
}

export async function conflictedFiles(worktree: string): Promise<string[]> {
  const out = await git(worktree, ['diff', '--name-only', '--diff-filter=U']);
  return out.split('\n').filter(Boolean);
}

/** Remove a worktree even if it has untracked files (e.g. a copied .env). */
export async function removeWorktree(root: string, path: string): Promise<void> {
  await git(root, ['worktree', 'remove', '--force', path]);
}

export async function deleteBranch(root: string, branch: string): Promise<void> {
  await git(root, ['branch', '-D', branch]);
}
