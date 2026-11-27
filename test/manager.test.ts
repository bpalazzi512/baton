import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { stripJsonComments } from '../src/config.ts';
import { ThreadManager } from '../src/manager.ts';
import { expandPattern } from '../src/setup.ts';
import { needsYou, Thread } from '../src/thread.ts';
import { FAKE_CLAUDE, gitOut, makeRepo, waitFor } from './helpers.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function setup(opts: Partial<ConstructorParameters<typeof ThreadManager>[0]> = {}) {
  const repo = makeRepo();
  const m = new ThreadManager({
    repoRoot: repo.root,
    baseBranch: 'main',
    createThread: (title) => Thread.create(repo.root, title, 'main', { claudePath: FAKE_CLAUDE }),
    nameThread: async (text) => `Named ${text.split(' ')[0]}`,
    config: {},
    ...opts,
  });
  cleanups.push(() => repo.cleanup(), () => m.stopAll());
  return { repo, m };
}

const settled = (t: Thread) => t.state.items.length > 0 && t.state.items.every((i) => i.status === 'done' || i.status === 'failed');

describe('ThreadManager', () => {
  test('createFromMessage shows a pending row, then a named thread with the message as its first todo', async () => {
    const { m } = setup();
    const p = m.createFromMessage('alpha do the thing');
    assert.equal(m.pending.length, 1);
    assert.equal(p.stage, 'naming');
    await waitFor(() => m.threads.length === 1, 5000, 'thread');
    assert.equal(m.pending.length, 0);
    const t = m.threads[0]!;
    assert.equal(t.state.title, 'Named alpha');
    assert.equal(t.state.items[0]!.text, 'alpha do the thing');
    assert.equal(t.state.items[0]!.title, 'Named alpha');
    await waitFor(() => settled(t), 5000, 'ran');
  });

  test('the cap limits running threads; a waiting thread gets the next free slot before others continue', async () => {
    const { repo, m } = setup({ maxRunning: 1 });
    const order: string[] = [];
    let maxConcurrent = 0;
    const seen = new Map<Thread, number>();
    const mk = async (name: string) => {
      const t = m.adopt(await Thread.create(repo.root, name, 'main', { claudePath: FAKE_CLAUDE }));
      t.on('change', () => {
        const users = t.state.transcript.filter((e) => e.kind === 'user');
        for (const e of users.slice(seen.get(t) ?? 0)) order.push(`${name}:${e.text}`);
        seen.set(t, users.length);
        maxConcurrent = Math.max(maxConcurrent, m.runningCount);
      });
      return t;
    };
    const a = await mk('a');
    const b = await mk('b');
    a.addTodo('one');
    a.addTodo('two');
    b.addTodo('one');
    assert.equal(b.state.queued, true, 'b waits for the only slot');
    assert.equal(needsYou(b.state), null, 'queued threads do not need you');
    await waitFor(() => settled(a) && settled(b), 8000, 'all done');
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(order, ['a:one', 'b:one', 'a:two'], 'b got the slot before a continued');
  });

  test('a thread waiting on a question gives up its slot; answering resumes it right away', async () => {
    const { repo, m } = setup({ maxRunning: 1 });
    const a = m.adopt(await Thread.create(repo.root, 'asker', 'main', { claudePath: FAKE_CLAUDE }));
    const b = m.adopt(await Thread.create(repo.root, 'worker', 'main', { claudePath: FAKE_CLAUDE }));
    a.addTodo('ask');
    b.addTodo('slow');
    assert.equal(b.state.queued, true, 'b waits while a runs');
    await waitFor(() => !!a.state.question, 3000, 'question');
    await waitFor(() => b.state.status === 'running', 3000, 'b takes the freed slot');
    assert.equal(m.runningCount, 1, 'the waiting question does not count');
    a.answerQuestion({ 'Which store?': 'Redis' });
    assert.equal(m.runningCount, 2, 'answering resumes immediately, briefly over the cap');
    await waitFor(() => settled(a), 3000, 'a done');
    assert.equal(m.runningCount, 1);
    b.interrupt();
    await waitFor(() => b.state.status === 'stopped', 3000, 'b stopped');
    assert.equal(m.runningCount, 0);
  });

  test('worktree setup copies files and runs commands before the first turn', async () => {
    const { repo, m } = setup({ config: { worktreeSetup: { copy: ['.env*'], run: ['echo ok > setup-ran.txt'] } } });
    writeFileSync(join(repo.root, '.env'), 'SECRET=1\n');
    writeFileSync(join(repo.root, '.env.local'), 'LOCAL=1\n');
    m.createFromMessage('write a.txt hi');
    await waitFor(() => m.threads.length === 1, 5000, 'thread');
    const t = m.threads[0]!;
    await waitFor(() => settled(t), 8000, 'ran');
    const wt = t.state.worktreePath;
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'SECRET=1\n');
    assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'LOCAL=1\n');
    assert.ok(existsSync(join(wt, 'setup-ran.txt')));
    const texts = t.state.transcript.map((e) => e.text);
    const setupIdx = texts.findIndex((x) => x.startsWith('Setup(echo ok'));
    const firstTurn = texts.findIndex((x) => x === 'write a.txt hi');
    assert.ok(setupIdx !== -1 && setupIdx < firstTurn, 'setup ran before the first turn');
    assert.ok(texts.some((x) => x.startsWith('Setup(copy .env*)\nCopied 2 paths')));
  });

  test('a failed setup needs you; s skips it and the todo runs', async () => {
    const { m } = setup({ config: { worktreeSetup: { run: ['echo boom; exit 3'] } } });
    m.createFromMessage('write a.txt hi');
    await waitFor(() => m.threads[0]?.state.status === 'setup-failed', 5000, 'failed');
    const t = m.threads[0]!;
    assert.equal(needsYou(t.state), 'setup failed');
    assert.match(t.state.setupError!, /boom/);
    assert.equal(t.state.items[0]!.status, 'pending', 'the todo waits');
    t.skipSetup();
    await waitFor(() => settled(t), 5000, 'ran');
    assert.equal(needsYou(t.state), 'review');
  });

  test('suggests a setup once for a repo with gitignored .env and node_modules', async () => {
    const { repo, m } = setup();
    writeFileSync(join(repo.root, '.gitignore'), '.env\nnode_modules/\n');
    writeFileSync(join(repo.root, '.env'), 'X=1\n');
    writeFileSync(join(repo.root, 'package-lock.json'), '{}');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(repo.root, 'node_modules'));
    gitOut(repo.root, 'add', '.gitignore', 'package-lock.json');
    gitOut(repo.root, 'commit', '-q', '-m', 'add ignore');
    m.createFromMessage('first');
    await waitFor(() => m.threads.length === 1 && m.threads[0]!.state.transcript.some((e) => e.text.startsWith('Tip:')), 5000, 'hint');
    const hint = m.threads[0]!.state.transcript.find((e) => e.text.startsWith('Tip:'))!.text;
    assert.match(hint, /"copy": \[\s*"\.env"\s*\]/);
    assert.match(hint, /npm ci/);
    m.createFromMessage('second');
    await waitFor(() => m.threads.length === 2, 5000, 'second');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!m.threads[1]!.state.transcript.some((e) => e.text.startsWith('Tip:')), 'shown once per repo');
  });

  test('attention fires when a thread starts needing you', async () => {
    const { m } = setup();
    const flagged: string[] = [];
    m.on('attention', (t) => flagged.push(`${t.state.title}:${needsYou(t.state)}`));
    m.createFromMessage('beta write b.txt x');
    await waitFor(() => flagged.length > 0, 5000, 'attention');
    assert.deepEqual(flagged, ['Named beta:review']);
    assert.equal(m.needsYouCount, 1);
  });
});

test('needsYou reasons', () => {
  const base = { id: 'x', title: 't', slug: 't', branch: 'b', worktreePath: '/w', baseBranch: 'main', sessionId: 's', transcript: [], costUsd: 0, thinking: false, createdAt: 0 };
  const item = (status: any) => ({ id: status, kind: 'todo' as const, text: 'x', status });
  assert.equal(needsYou({ ...base, status: 'running', items: [item('active')] }), null);
  assert.equal(needsYou({ ...base, status: 'idle', items: [] }), null);
  assert.equal(needsYou({ ...base, status: 'idle', items: [item('done')] }), 'review');
  assert.equal(needsYou({ ...base, status: 'idle', queued: true, items: [item('pending')] }), null);
  assert.equal(needsYou({ ...base, status: 'stopped', items: [item('interrupted'), item('pending')] }), 'interrupted');
  assert.equal(needsYou({ ...base, status: 'stopped', items: [item('failed')] }), 'turn failed');
  assert.equal(needsYou({ ...base, status: 'error', items: [item('failed')] }), 'turn failed');
  assert.equal(needsYou({ ...base, status: 'running', items: [item('active')], question: { requestId: 'r', input: {}, questions: [] } }), 'question');
  assert.equal(needsYou({ ...base, status: 'setup-failed', items: [item('pending')] }), 'setup failed');
});

test('config: JSONC comments and trailing commas; globs', () => {
  assert.deepEqual(JSON.parse(stripJsonComments('{\n // c\n "a": "x // not a comment", /* b */ "b": [1,2,],\n}')), { a: 'x // not a comment', b: [1, 2] });
  const repo = makeRepo();
  try {
    writeFileSync(join(repo.root, '.env'), '');
    writeFileSync(join(repo.root, '.env.local'), '');
    writeFileSync(join(repo.root, 'env.txt'), '');
    assert.deepEqual(expandPattern(repo.root, '.env*'), ['.env', '.env.local']);
    assert.deepEqual(expandPattern(repo.root, 'missing'), []);
  } finally {
    repo.cleanup();
  }
});

describe('finishing threads', () => {
  const mkThread = async (m: ThreadManager, root: string, title: string) =>
    m.adopt(await Thread.create(root, title, 'main', { claudePath: FAKE_CLAUDE }));

  test('merge: squashes into one commit on main, then removes the worktree, branch and thread', async () => {
    const { repo, m } = setup();
    const t = await mkThread(m, repo.root, 'Add greeting');
    t.addTodo('write a.txt hello');
    t.addTodo('write b.txt world');
    await waitFor(() => settled(t), 5000, 'done');
    const p = await m.previewMerge(t);
    assert.deepEqual(p.blockers, []);
    assert.equal(p.stat.files, 2);
    assert.equal(p.commitsAhead, 2);
    assert.equal(p.commitMessage, 'Add greeting\n\n- write a.txt hello\n- write b.txt world');
    const res = await m.merge(t);
    assert.equal(res.type, 'merged');
    assert.equal(readFileSync(join(repo.root, 'a.txt'), 'utf8'), 'hello\n', 'main checkout has the work');
    assert.deepEqual(gitOut(repo.root, 'log', '--format=%s', '-2').split('\n'), ['Add greeting', 'init'], 'one squashed commit');
    assert.equal(existsSync(t.state.worktreePath), false, 'worktree removed');
    assert.equal(gitOut(repo.root, 'branch', '--list', 'harness/*'), '', 'branch deleted');
    assert.equal(m.threads.length, 0, 'thread removed from the list');
  });

  test('merge is blocked while running, with nothing to merge, off main, or with overlapping local edits', async () => {
    const { repo, m } = setup();
    const t = await mkThread(m, repo.root, 'Blocked');
    assert.match((await m.previewMerge(t)).blockers.join(' '), /nothing to merge/);
    t.addTodo('slow');
    await waitFor(() => t.state.status === 'running', 3000, 'running');
    assert.match((await m.previewMerge(t)).blockers.join(' '), /running a turn/);
    t.interrupt();
    await waitFor(() => t.state.status === 'stopped', 3000, 'stopped');
    writeFileSync(join(t.state.worktreePath, 'c.txt'), 'thread\n');
    writeFileSync(join(repo.root, 'c.txt'), 'local edit\n');
    assert.match((await m.previewMerge(t)).blockers.join(' '), /uncommitted changes to files this merge touches: c\.txt/);
    gitOut(repo.root, 'switch', '-q', '-c', 'other');
    assert.match((await m.previewMerge(t)).blockers.join(' '), /on "other", not "main"/);
    assert.equal((await m.merge(t)).type, 'error');
    assert.equal(m.threads.length, 1, 'nothing was removed');
  });

  test('conflicts go back to the thread; once it resolves them, m merges cleanly', async () => {
    const { repo, m } = setup();
    const t = await mkThread(m, repo.root, 'Conflicting');
    t.addTodo('write shared.txt from-thread');
    await waitFor(() => settled(t), 5000, 'done');
    writeFileSync(join(repo.root, 'shared.txt'), 'from-main\n');
    gitOut(repo.root, 'add', 'shared.txt');
    gitOut(repo.root, 'commit', '-q', '-m', 'main edits shared');
    const res = await m.merge(t);
    assert.deepEqual(res, { type: 'conflict', files: ['shared.txt'] });
    assert.equal(m.threads.length, 1);
    await waitFor(() => !t.state.merge && t.state.status === 'idle', 5000, 'resolved');
    assert.equal(needsYou(t.state), 'review', 'back to review: press m again');
    const again = await m.merge(t);
    assert.equal(again.type, 'merged');
    assert.equal(readFileSync(join(repo.root, 'shared.txt'), 'utf8'), 'resolved\n');
  });

  test('unresolved conflicts flag the thread', async () => {
    process.env.FAKE_CLAUDE_NO_RESOLVE = '1';
    try {
      const { repo, m } = setup();
      const t = await mkThread(m, repo.root, 'Stuck');
      t.addTodo('write shared.txt from-thread');
      await waitFor(() => settled(t), 5000, 'done');
      writeFileSync(join(repo.root, 'shared.txt'), 'from-main\n');
      gitOut(repo.root, 'add', 'shared.txt');
      gitOut(repo.root, 'commit', '-q', '-m', 'main edits shared');
      await m.merge(t);
      await waitFor(() => t.state.merge?.phase === 'unresolved', 5000, 'unresolved');
      assert.equal(needsYou(t.state), 'conflict');
      assert.match((await m.previewMerge(t)).blockers.join(' '), /conflicts are not resolved/);
    } finally {
      delete process.env.FAKE_CLAUDE_NO_RESOLVE;
    }
  });

  test('discard deletes the worktree and branch without touching main', async () => {
    const { repo, m } = setup();
    const t = await mkThread(m, repo.root, 'Throwaway');
    t.addTodo('write junk.txt x');
    await waitFor(() => settled(t), 5000, 'done');
    const p = await m.previewDiscard(t);
    assert.equal(p.commitsAhead, 1);
    await m.discard(t);
    assert.equal(existsSync(t.state.worktreePath), false);
    assert.equal(gitOut(repo.root, 'branch', '--list', 'harness/*'), '');
    assert.equal(existsSync(join(repo.root, 'junk.txt')), false);
    assert.equal(m.threads.length, 0);
  });
});
