import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { endsWithQuestion, Thread, summarizeToolUse, threadSystemPrompt } from '../src/thread.ts';
import { FAKE_CLAUDE, gitOut, makeRepo, waitFor } from './helpers.ts';

const opts = { claudePath: FAKE_CLAUDE };
let repo: ReturnType<typeof makeRepo>;
const threads: Thread[] = [];

before(() => {
  repo = makeRepo();
});
after(async () => {
  await Promise.all(threads.map((t) => t.stop()));
  repo.cleanup();
});

async function newThread(title: string) {
  const t = await Thread.create(repo.root, title, 'main', opts);
  threads.push(t);
  return t;
}

const allSettled = (t: Thread) => t.state.items.every((i) => i.status !== 'pending' && i.status !== 'active') && t.state.status !== 'running';

describe('Thread', () => {
  test('creates a worktree outside the repo on baton/<slug>', async () => {
    const t = await newThread('Add Login Rate Limit!');
    assert.equal(t.state.slug, 'add-login-rate-limit');
    assert.equal(t.state.branch, 'baton/add-login-rate-limit');
    assert.ok(t.state.worktreePath.startsWith(repo.home));
    assert.ok(!t.state.worktreePath.startsWith(repo.root));
    assert.equal(gitOut(t.state.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'), 'baton/add-login-rate-limit');
  });

  test('picks a free slug when one is taken', async () => {
    const t = await newThread('Add login rate limit');
    assert.equal(t.state.slug, 'add-login-rate-limit-2');
  });

  test('runs todos in order, one per turn, with a checkpoint commit each', async () => {
    const t = await newThread('checkpoints');
    t.addTodo('write a.txt alpha');
    t.addTodo('write b.txt beta');
    t.addTodo('just talk');
    await waitFor(() => allSettled(t), 5000, 'todos');
    assert.deepEqual(t.state.items.map((i) => i.status), ['done', 'done', 'done']);
    assert.equal(readFileSync(join(t.state.worktreePath, 'a.txt'), 'utf8'), 'alpha\n');
    const log = gitOut(t.state.worktreePath, 'log', '--format=%s', 'main..HEAD').split('\n');
    assert.deepEqual(log, ['todo: write b.txt beta', 'todo: write a.txt alpha']);
    assert.equal(t.state.items[2]!.commit, null, 'no changes -> no commit');
    assert.ok(t.state.transcript.some((e) => e.kind === 'tool' && e.text === 'Write(a.txt)\nWrote 1 line to a.txt'));
    assert.equal(t.state.rateLimit?.fiveHour, 0.12);
    assert.ok(Math.abs(t.state.costUsd - 0.003) < 1e-9);
    assert.equal(existsSync(join(repo.root, 'a.txt')), false, 'main checkout untouched');
  });

  test('a follow-up jumps ahead of pending todos', async () => {
    const t = await newThread('followups');
    t.addTodo('slow');
    t.addTodo('second');
    t.addFollowup('urgent');
    assert.deepEqual(t.state.items.map((i) => i.text), ['slow', 'urgent', 'second']);
    t.interrupt();
    await waitFor(() => t.state.status === 'stopped', 5000, 'interrupt');
    assert.equal(t.state.items[0]!.status, 'interrupted');
    assert.equal(t.state.items[1]!.status, 'pending', 'queue pauses after an interrupt');
    t.addTodo('third');
    await waitFor(() => allSettled(t), 5000, 'resume');
    const userLines = t.state.transcript.filter((e) => e.kind === 'user').map((e) => e.text);
    assert.deepEqual(userLines, ['slow', '↪ urgent', 'second', 'third']);
  });

  test('several follow-ups run in the order sent, all ahead of pending todos', async () => {
    const t = await newThread('followup order');
    t.addTodo('slow');
    t.addTodo('todo two');
    t.addFollowup('fu one');
    t.addFollowup('fu two');
    t.addTodo('todo three');
    assert.deepEqual(t.state.items.map((i) => i.text), ['slow', 'fu one', 'fu two', 'todo two', 'todo three']);
    t.interrupt();
    await waitFor(() => t.state.status === 'stopped', 5000, 'interrupt');
  });

  test('sendNow interrupts the running turn, runs next, and the queue keeps going', async () => {
    const t = await newThread('send now');
    t.addTodo('slow');
    t.addTodo('later todo');
    t.addFollowup('a follow-up');
    await waitFor(() => t.state.status === 'running', 2000, 'running');
    t.sendNow('redirect');
    assert.deepEqual(t.state.items.map((i) => `${i.kind}:${i.text}`), ['todo:slow', 'now:redirect', 'followup:a follow-up', 'todo:later todo']);
    await waitFor(() => allSettled(t), 5000, 'settled');
    assert.deepEqual(t.state.items.map((i) => i.status), ['interrupted', 'done', 'done', 'done']);
    const userLines = t.state.transcript.filter((e) => e.kind === 'user').map((e) => e.text);
    assert.deepEqual(userLines, ['slow', '» redirect', '↪ a follow-up', 'later todo']);
    assert.equal(t.state.status, 'idle', 'not stopped: the queue continued');
    assert.ok(!t.state.transcript.some((e) => e.kind === 'tool-error' || e.kind === 'error'), 'no error noise from the interrupt');
  });

  test('partial work from an interrupted turn gets its own checkpoint', async () => {
    const t = await newThread('partial');
    t.addTodo('slow partial.txt');
    await waitFor(() => t.state.status === 'running', 2000, 'running');
    await new Promise((r) => setTimeout(r, 200));
    t.sendNow('write next.txt done');
    await waitFor(() => allSettled(t), 5000, 'settled');
    const log = gitOut(t.state.worktreePath, 'log', '--format=%s', 'main..HEAD').split('\n');
    assert.deepEqual(log, ['now: write next.txt done', 'todo (interrupted): slow partial.txt']);
    assert.equal(gitOut(t.state.worktreePath, 'show', '--format=', '--name-only', 'HEAD'), 'next.txt');
  });

  test('sendNow while idle just runs it; several keep their order', async () => {
    const t = await newThread('send now idle');
    t.sendNow('first now');
    await waitFor(() => allSettled(t), 5000, 'first');
    t.addTodo('slow');
    await waitFor(() => t.state.status === 'running', 2000, 'running');
    t.sendNow('now a');
    t.sendNow('now b');
    await waitFor(() => allSettled(t), 5000, 'settled');
    const userLines = t.state.transcript.filter((e) => e.kind === 'user').map((e) => e.text);
    assert.deepEqual(userLines, ['» first now', 'slow', '» now a', '» now b']);
  });

  test('a plain interrupt still pauses the queue', async () => {
    const t = await newThread('plain interrupt');
    t.addTodo('slow');
    t.addTodo('waiting');
    await waitFor(() => t.state.status === 'running', 2000, 'running');
    t.interrupt();
    await waitFor(() => t.state.status === 'stopped', 5000, 'stopped');
    assert.equal(t.state.items[1]!.status, 'pending');
  });

  test('AskUserQuestion pauses the turn until answered; the answer reaches Claude', async () => {
    const t = await newThread('ask');
    t.addTodo('ask');
    t.addTodo('next todo');
    await waitFor(() => !!t.state.question, 3000, 'question');
    assert.equal(t.state.question!.questions[0]!.question, 'Which store?');
    assert.deepEqual(t.state.question!.questions[0]!.options.map((o) => o.label), ['Redis', 'Memory']);
    assert.equal(t.state.status, 'running', 'the turn is still open');
    assert.equal(t.state.items[1]!.status, 'pending', 'the queue waits');
    t.answerQuestion({ 'Which store?': 'Redis' });
    await waitFor(() => allSettled(t), 5000, 'settled');
    assert.ok(t.state.transcript.some((e) => e.kind === 'assistant' && e.text === 'answers: {"Which store?":"Redis"}'));
    assert.equal(t.state.question, undefined);
  });

  test('declining a question lets Claude continue', async () => {
    const t = await newThread('decline');
    t.addTodo('ask');
    await waitFor(() => !!t.state.question, 3000, 'question');
    t.declineQuestion();
    await waitFor(() => allSettled(t), 5000, 'settled');
    assert.ok(t.state.transcript.some((e) => e.text === 'declined, assuming Memory'));
  });

  test('a plain-text question pauses the queue; the next message is the reply and goes first', async () => {
    const t = await newThread('plain question');
    t.addTodo('askplain');
    t.addTodo('second todo');
    await waitFor(() => !!t.state.awaitingReply, 3000, 'awaiting');
    assert.equal(t.state.items[1]!.status, 'pending', 'did not run past the question');
    t.addTodo('use redis'); // typed in todo mode, but it is the reply
    await waitFor(() => allSettled(t), 5000, 'settled');
    const userLines = t.state.transcript.filter((e) => e.kind === 'user').map((e) => e.text);
    assert.deepEqual(userLines, ['askplain', '↪ use redis', 'second todo']);
    assert.equal(t.state.awaitingReply, false);
  });

  test('a failed turn stops the queue', async () => {
    const t = await newThread('fails');
    t.addTodo('fail');
    t.addTodo('never yet');
    await waitFor(() => t.state.status === 'stopped', 5000, 'stopped');
    assert.deepEqual(t.state.items.map((i) => i.status), ['failed', 'pending']);
  });

  test('a crash marks the thread errored, and the next message respawns with --resume', async () => {
    const argvLog = join(repo.home, 'argv.jsonl');
    process.env.FAKE_CLAUDE_ARGV_LOG = argvLog;
    try {
      const t = await newThread('crashes');
      t.addTodo('crash');
      await waitFor(() => t.state.status === 'error', 5000, 'error');
      assert.ok(t.state.transcript.some((e) => e.kind === 'error' && e.text.includes('fake crash')));
      t.addTodo('hello again');
      await waitFor(() => allSettled(t) && t.state.items[1]!.status === 'done', 5000, 'resume');
      const argvs = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
      const mine = argvs.filter((a) => a.includes(t.state.sessionId));
      assert.equal(mine.length, 2);
      assert.ok(mine[0]!.includes('--session-id'));
      assert.ok(mine[1]!.includes('--resume'));
      assert.ok(mine[0]!.includes('--strict-mcp-config'));
    } finally {
      delete process.env.FAKE_CLAUDE_ARGV_LOG;
    }
  });
});

test('summarizeToolUse', () => {
  assert.equal(summarizeToolUse('Edit', { file_path: '/w/src/a.ts', old_string: 'a', new_string: 'b\nc' }, '/w'), 'Update(src/a.ts)\nUpdated src/a.ts with 2 additions and 1 removal');
  assert.equal(summarizeToolUse('Bash', { command: 'npm test\necho hi' }, '/w'), 'Bash(npm test)');
  assert.equal(summarizeToolUse('Grep', { pattern: 'foo', path: '/w/src' }, '/w'), 'Search(pattern: "foo", path: "src")');
});

test('long todos get a background title; short ones keep their text', async () => {
  const seen: string[] = [];
  const t = await Thread.create(repo.root, 'titles', 'main', {
    claudePath: FAKE_CLAUDE,
    titler: async (text) => {
      seen.push(text);
      return 'Document greet in README';
    },
  });
  threads.push(t);
  const long = t.addTodo('Add a README.md section documenting greet: inputs, outputs, one example');
  const short = t.addTodo('write x.txt hi');
  await waitFor(() => long.title !== undefined, 2000, 'title');
  assert.equal(long.title, 'Document greet in README');
  assert.equal(long.text, 'Add a README.md section documenting greet: inputs, outputs, one example', 'verbatim text kept');
  assert.equal(short.title, undefined);
  assert.deepEqual(seen, [long.text]);
});

test('cleanTitle / needsTitle', async () => {
  const { cleanTitle, needsTitle } = await import('../src/titles.ts');
  assert.equal(cleanTitle('"Document greet in README."\n'), 'Document greet in README');
  assert.equal(cleanTitle(''), null);
  assert.equal(cleanTitle('Todo label: Fix login redirect'), 'Fix login redirect');
  assert.equal(cleanTitle('"Label: Fix login redirect."'), 'Fix login redirect');
  assert.equal(cleanTitle('**Title:** Add retry to fetch'), 'Add retry to fetch');
  assert.equal(cleanTitle('Name things better'), 'Name things better');
  assert.equal(cleanTitle('Title-case the headers'), 'Title-case the headers');
  assert.equal(cleanTitle('Title - Fix X'), 'Fix X');
  assert.equal(needsTitle('fix typo'), false);
  assert.equal(needsTitle('line one\nline two'), true);
});

test('endsWithQuestion', () => {
  assert.equal(endsWithQuestion('Done.\n\nShould I use **Redis**?'), true);
  assert.equal(endsWithQuestion('Want me to add tests?**'), true);
  assert.equal(endsWithQuestion('I fixed it. Why? Because the cache was stale.'), false);
  assert.equal(endsWithQuestion(''), false);
});

test('the thread prompt tells Claude where its work is visible and how to point the user there', () => {
  const p = threadSystemPrompt({ title: 'Greet', worktreePath: '/h/wt/greet', branch: 'baton/greet', baseBranch: 'main' });
  assert.match(p, /NOT in the user's main checkout/);
  assert.match(p, /`cd \/h\/wt\/greet`/);
  assert.match(p, /git diff main\.\.\.baton\/greet/);
  assert.match(p, /Never suggest `git checkout baton\/greet`/);
});
