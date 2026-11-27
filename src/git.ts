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
