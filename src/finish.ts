import {
  changedFiles,
  commitAll,
  conflictedFiles,
  currentBranch,
  deleteBranch,
  diffStat,
  dirtyFiles,
  git,
  GitError,
  removeWorktree,
  type DiffStat,
} from './git.ts';
import type { QueueItem, Thread } from './thread.ts';

/** Everything the merge confirmation panel shows. */
export interface MergePreview {
  title: string;
  branch: string;
  base: string;
  commitMessage: string;
  stat: DiffStat;
  commitsAhead: number;
  /** Todos that aren't done (pending, failed, interrupted): flagged red. */
  unfinished: QueueItem[];
  /** Notes that don't stop the merge. */
  warnings: string[];
  /** Reasons the merge can't happen right now; `y` is disabled while any exist. */
  blockers: string[];
}

export interface DiscardPreview {
  title: string;
  branch: string;
  commitsAhead: number;
  stat: DiffStat;
  running: boolean;
}

const firstLine = (s: string) => s.split('\n')[0]!.trim();

export function commitMessageFor(thread: Thread): string {
  const done = thread.state.items.filter((i) => i.status === 'done' && !(i.kind === 'followup' && i.title === 'Resolve merge conflicts'));
  const body = done.map((i) => `- ${firstLine(i.title ?? i.text).slice(0, 100)}`);
  return [thread.state.title, ...(body.length ? ['', ...body] : [])].join('\n');
}

/** Why a thread can't be merged right now (it must be at rest first), or null. */
function busyReason(thread: Thread): string | null {
  const s = thread.state;
  if (s.status === 'running') return 'It is running a turn. Wait for it to finish, or press i to interrupt.';
  if (s.status === 'setting-up') return 'Its worktree setup is still running.';
  if (s.status === 'merging') return 'A merge is already in progress.';
  if (s.question || s.awaitingReply) return 'Claude is waiting on your answer to a question.';
  if (s.merge) return 'Its merge conflicts are not resolved yet.';
  if (s.queued || s.items.some((i) => i.status === 'pending')) return 'It still has queued todos. Let them run first, or merge later.';
  return null;
}

export async function previewMerge(thread: Thread, repoRoot: string): Promise<MergePreview> {
  const s = thread.state;
  const base = s.baseBranch;
  const blockers: string[] = [];
  const warnings: string[] = [];
  const busy = busyReason(thread);
  if (busy) blockers.push(busy);

  // Uncommitted work in the worktree is included: it gets committed as part of the merge.
  const wtDirty = await dirtyFiles(s.worktreePath).catch(() => []);
  if (wtDirty.length) warnings.push(`${wtDirty.length} uncommitted file${wtDirty.length === 1 ? '' : 's'} in the worktree will be included.`);

  const stat = await diffStat(repoRoot, base, s.branch);
  const commitsAhead = Number(await git(repoRoot, ['rev-list', '--count', `${base}..${s.branch}`]));
  if (!stat.files && !commitsAhead && !wtDirty.length) blockers.push('There is nothing to merge: the branch has no changes. Press x to discard the thread instead.');

  const rootBranch = await currentBranch(repoRoot);
  if (rootBranch !== base) {
    blockers.push(`Your main checkout is on "${rootBranch}", not "${base}". Switch it to ${base} first (git switch ${base}).`);
  } else {
    const rootDirty = await dirtyFiles(repoRoot);
    // The merge includes the worktree's uncommitted files too, not just the branch's commits.
    const touched = new Set([...(await changedFiles(repoRoot, base, s.branch)), ...wtDirty]);
    const overlap = rootDirty.filter((f) => touched.has(f));
    if (overlap.length) {
      blockers.push(`Your main checkout has uncommitted changes to files this merge touches: ${overlap.slice(0, 5).join(', ')}${overlap.length > 5 ? ', …' : ''}. Commit or stash them first.`);
    } else if (rootDirty.length) {
      warnings.push(`Your main checkout has ${rootDirty.length} uncommitted change${rootDirty.length === 1 ? '' : 's'} in other files; they're left alone.`);
    }
  }

  const unfinished = s.items.filter((i) => i.status !== 'done');
  if (unfinished.length) warnings.push(`${unfinished.length} todo${unfinished.length === 1 ? ' is' : 's are'} not done (shown in red); merging takes the work as it is.`);
  return { title: s.title, branch: s.branch, base, commitMessage: commitMessageFor(thread), stat, commitsAhead, unfinished, warnings, blockers };
}

export type MergeResult =
  | { type: 'merged'; sha: string }
  | { type: 'conflict'; files: string[] }
  | { type: 'error'; message: string };

/**
 * Squash the thread's branch into one commit, rebase it onto the base branch, and fast-forward the base
 * in the main checkout. Conflicts are handed back to the thread to resolve. The caller removes the
 * worktree and branch after a successful merge.
 */
export async function executeMerge(thread: Thread, repoRoot: string): Promise<MergeResult> {
  const preview = await previewMerge(thread, repoRoot);
  if (preview.blockers.length) return { type: 'error', message: preview.blockers[0]! };
  if (!thread.beginMerging()) return { type: 'error', message: 'The thread is busy.' };
  const wt = thread.state.worktreePath;
  const base = preview.base;
  try {
    await commitAll(wt, 'wip: uncommitted work before merge');
    // One commit for the whole thread, so a conflict only has to be resolved once.
    const mergeBase = await git(wt, ['merge-base', base, 'HEAD']);
    await git(wt, ['reset', '--soft', mergeBase]);
    await git(wt, ['commit', '-q', '--no-verify', '--allow-empty', '-m', preview.commitMessage]);
    try {
      await git(wt, ['rebase', base]);
    } catch (err) {
      const files = await conflictedFiles(wt);
      if (files.length) {
        thread.resolveConflicts(files, base);
        return { type: 'conflict', files };
      }
      throw err;
    }
    // Fast-forward only: the base gets exactly the rebased commit, never a merge commit, and git refuses
    // rather than touch uncommitted work in your checkout.
    await git(repoRoot, ['merge', '--ff-only', '-q', thread.state.branch]);
    const sha = await git(repoRoot, ['rev-parse', '--short', 'HEAD']);
    return { type: 'merged', sha };
  } catch (err: any) {
    thread.endMerging();
    const msg = err instanceof GitError ? err.stderr.trim().split('\n').slice(-2).join(' ') : String(err?.message ?? err);
    return { type: 'error', message: `Merge failed: ${msg}` };
  }
}

export async function previewDiscard(thread: Thread, repoRoot: string): Promise<DiscardPreview> {
  const s = thread.state;
  const stat = await diffStat(repoRoot, s.baseBranch, s.branch).catch(() => ({ files: 0, insertions: 0, deletions: 0, lines: [] }));
  const commitsAhead = Number(await git(repoRoot, ['rev-list', '--count', `${s.baseBranch}..${s.branch}`]).catch(() => '0'));
  return { title: s.title, branch: s.branch, commitsAhead, stat, running: s.status === 'running' };
}

/** Stop the session, then delete the worktree and branch. */
export async function removeThreadFiles(thread: Thread, repoRoot: string): Promise<void> {
  await thread.stop();
  await removeWorktree(repoRoot, thread.state.worktreePath).catch(() => {});
  await git(repoRoot, ['worktree', 'prune']).catch(() => {});
  await deleteBranch(repoRoot, thread.state.branch).catch(() => {});
}
