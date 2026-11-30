import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { render } from 'ink-testing-library';
import { ThreadManager } from '../src/manager.ts';
import { Thread } from '../src/thread.ts';
import { App, layoutTodos, layoutTranscript, transcriptView, wheelDirection } from '../src/ui/App.tsx';
import { lineText, renderMarkdown } from '../src/ui/markdown.ts';
import { FAKE_CLAUDE, gitOut, makeRepo, waitFor } from './helpers.ts';

let repo: ReturnType<typeof makeRepo>;
before(() => {
  repo = makeRepo();
});
after(() => repo.cleanup());

const tick = () => new Promise((r) => setTimeout(r, 30));
async function type(stdin: { write: (s: string) => void }, text: string) {
  for (const ch of text) {
    stdin.write(ch);
    await tick();
  }
}

test('typing on Master starts a thread; selecting it targets it; Tab cycles modes; Esc goes to the thread list', async () => {
  let created: Thread | undefined;
  const { lastFrame, stdin, unmount } = render(
    <App
      repoRoot={repo.root}
      baseBranch="main"
      createThread={async (title) => (created = await Thread.create(repo.root, title, 'main', { claudePath: FAKE_CLAUDE }))}
    />,
  );
  try {
    assert.match(lastFrame()!, /No threads yet/);
    assert.match(lastFrame()!, /›◆ Master/, 'Master is selected');
    assert.match(lastFrame()!, /→ new thread/);
    assert.match(lastFrame()!, /> .*Describe a task to start a new thread/, 'placeholder in the empty box');
    await type(stdin, 'hello world');
    stdin.write('\r');
    await waitFor(() => !!created && created.state.items[0]?.status === 'done', 5000, 'first todo');
    await tick();
    let frame = lastFrame()!;
    assert.match(frame, /→ new thread/, 'selection stays on Master so you can keep sending ideas');
    assert.match(frame, /hello world\s+review/, 'the new thread is listed and needs review');
    assert.match(frame, /1 needs you/);
    // Esc to the thread list, ↓ to the thread, Enter to type to it.
    stdin.write('\u001B');
    await tick();
    assert.match(lastFrame()!, /↑\/↓ thread · Enter type · m merge/);
    stdin.write('\u001B[B');
    await tick();
    stdin.write('\r');
    await tick();
    frame = lastFrame()!;
    assert.match(frame, /echo: hello world/, 'main pane shows the selected thread');
    assert.match(frame, /→ hello-world · TODO/);
    assert.match(frame, /5h 12%/);

    stdin.write('\t');
    await tick();
    assert.match(lastFrame()!, /FOLLOW-UP/);
    await type(stdin, 'more');
    stdin.write('\r');
    await waitFor(() => created!.state.items.length === 2 && created!.state.items[1]!.status === 'done', 5000, 'follow-up');
    assert.equal(created!.state.items[1]!.kind, 'followup');

    stdin.write('\t');
    await tick();
    assert.match(lastFrame()!, /→ hello-world · NOW/);
    assert.match(lastFrame()!, /interrupts and sends now/);
    await type(stdin, 'go');
    stdin.write('\r');
    await waitFor(() => created!.state.items.length === 3 && created!.state.items[2]!.status === 'done', 5000, 'now');
    assert.equal(created!.state.items[2]!.kind, 'now');
    stdin.write('\t');
    await tick();
    assert.match(lastFrame()!, /→ hello-world · TODO/, 'Tab cycles back to todo');

    stdin.write('\u001B');
    await tick();
    assert.match(lastFrame()!, /↑\/↓ thread/);
  } finally {
    await created?.stop();
    unmount();
  }
});

const texts = (lines: { segs: any[] }[]) => lines.map((l) => lineText(l.segs));

test('layoutTranscript wraps at word boundaries, with the ⏺ bullet on assistant text', () => {
  const lines = layoutTranscript([{ kind: 'assistant', text: 'the harness checkpoint commits' }], 14, 10);
  assert.deepEqual(texts(lines), ['⏺ the harness', '  checkpoint', '  commits']);
});

test('layoutTranscript renders tool calls like Claude Code and keeps the tail', () => {
  const lines = layoutTranscript(
    [
      { kind: 'user', text: 'first' },
      { kind: 'tool', text: 'Write(a.ts)\nWrote 3 lines to a.ts' },
      { kind: 'harness', text: '✓ checkpoint abc123' },
    ],
    40,
    4,
  );
  assert.deepEqual(texts(lines), ['', '⏺ Write(a.ts)', '  ⎿  Wrote 3 lines to a.ts', '· ✓ checkpoint abc123']);
  const tool = lines[1]!.segs;
  assert.equal(tool[0]!.color, 'green');
  assert.equal(tool[1]!.text, 'Write');
  assert.equal(tool[1]!.bold, true);
});

test('layoutTodos: collapsed truncates, expanded wraps the full text', () => {
  const items = [
    { id: 'a', kind: 'todo' as const, text: 'Short one', status: 'done' as const },
    { id: 'b', kind: 'todo' as const, text: 'Add a README.md section documenting greet with examples', status: 'active' as const },
  ];
  const collapsed = layoutTodos(items, 'b', new Set(), 24, 10);
  assert.deepEqual(collapsed.map((r) => r.text), ['Short one', 'Add a README.md secti…']);
  assert.equal(collapsed[1]!.selected, true);
  const open = layoutTodos(items, 'b', new Set(['b']), 24, 10);
  assert.deepEqual(open.map((r) => r.text), ['Short one', 'Add a README.md', 'section documenting', 'greet with examples']);
  assert.equal(open[1]!.glyph?.glyph, '▶');
  assert.equal(open[2]!.glyph, undefined);
  // Window keeps the selected item visible.
  const windowed = layoutTodos(items, 'a', new Set(['b']), 24, 2);
  assert.equal(windowed[0]!.text, 'Short one');
});

test('Esc → thread list, → into todos (selects the active one), Space expands', async () => {
  const repo2 = makeRepo();
  const t = await Thread.create(repo2.root, 'expand', 'main', { claudePath: FAKE_CLAUDE });
  t.addTodo('slow');
  t.addTodo('a pending todo whose text is much longer than the sidebar is wide, so it truncates');
  const { lastFrame, stdin, unmount } = render(<App repoRoot={repo2.root} baseBranch="main" initialThread={t} />);
  try {
    await tick();
    assert.doesNotMatch(lastFrame()!, /so it truncates/);
    stdin.write('\u001B'); // thread list
    await tick();
    stdin.write('\u001B[C'); // → into this thread's todos (selects the running one)
    await tick();
    stdin.write('\u001B[B'); // down arrow -> the long todo
    await tick();
    stdin.write(' ');
    await tick();
    assert.match(lastFrame()!, /so it truncates/);
    stdin.write(' ');
    await tick();
    assert.doesNotMatch(lastFrame()!, /so it truncates/);
  } finally {
    await t.stop();
    unmount();
    repo2.cleanup();
  }
});

test('layoutTodos: collapsed shows the title, expanded shows the verbatim text', () => {
  const items = [{ id: 'a', kind: 'todo' as const, text: 'Add a README.md section documenting greet', title: 'Document greet', status: 'done' as const }];
  assert.deepEqual(layoutTodos(items, undefined, new Set(), 30, 10).map((r) => r.text), ['Document greet']);
  assert.deepEqual(layoutTodos(items, undefined, new Set(['a']), 30, 10).map((r) => r.text), ['Add a README.md section', 'documenting greet']);
});

describe('renderMarkdown', () => {
  const md = (src: string, width = 60) => renderMarkdown(src, width);
  const plain = (src: string, width = 60) => md(src, width).map(lineText);

  test('headings lose their # and are bold', () => {
    const lines = md('## Summary\n\nDone.');
    assert.deepEqual(lines.map(lineText), ['Summary', '', 'Done.']);
    assert.equal(lines[0]![0]!.bold, true);
  });

  test('bold, italic and inline code are styled, with markers removed', () => {
    const [line] = md('Use **bold**, *italic* and `code` here');
    assert.equal(lineText(line!), 'Use bold, italic and code here');
    const by = (t: string) => line!.find((s) => s.text === t)!;
    assert.equal(by('bold').bold, true);
    assert.equal(by('italic').italic, true);
    assert.ok(by('code').color);
  });

  test('lists keep markers and indent wrapped lines under the text', () => {
    assert.deepEqual(plain('- alpha beta gamma delta\n- two\n\n1. one\n2. second', 16), [
      '- alpha beta',
      '  gamma delta',
      '- two',
      '',
      '1. one',
      '2. second',
    ]);
  });

  test('a list after a paragraph gets a blank line, even when indented', () => {
    assert.deepEqual(
      renderMarkdown('Intro.\n- a\n- b', 40, [{ text: '⏺ ' }], [{ text: '  ' }]).map((l) => lineText(l).trimEnd()),
      ['⏺ Intro.', '', '  - a', '  - b'],
    );
  });

  test('nested lists indent', () => {
    assert.deepEqual(plain('- a\n  - b\n- c'), ['- a', '  - b', '- c']);
  });

  test('code blocks drop the fences and keep the code verbatim', () => {
    const lines = md('Here:\n\n```js\nconst x = 1;\nconsole.log(x);\n```');
    const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
    assert.deepEqual(lines.map((l) => strip(lineText(l))), ['Here:', '', 'const x = 1;', 'console.log(x);']);
    assert.equal(lines[2]![0]!.ansi, true);
  });

  test('tables render as a grid', () => {
    assert.deepEqual(plain('| a | bb |\n|---|---|\n| 1 | 2 |'), [
      '┌───┬────┐',
      '│ a │ bb │',
      '├───┼────┤',
      '│ 1 │ 2  │',
      '└───┴────┘',
    ]);
  });

  test('first-line prefix and indent (assistant bullet)', () => {
    assert.deepEqual(renderMarkdown('# Title\n\ntext', 40, [{ text: '⏺ ' }], [{ text: '  ' }]).map((l) => lineText(l).trimEnd()), ['⏺ Title', '', '  text']);
  });

  test('HTML entities are unescaped', () => {
    assert.deepEqual(plain('a `<div>` & "b"'), ['a <div> & "b"']);
  });
});

describe('computeLayout', () => {
  test('normal terminal: full sidebar, frame is rows - 1 tall', async () => {
    const { computeLayout } = await import('../src/ui/layout.ts');
    const l = computeLayout(120, 40);
    assert.equal(l.sidebarWidth, 34);
    assert.equal(l.bodyHeight, 34);
    assert.equal(1 + l.bodyHeight + 3 + 1, 40 - 1, 'header + body + input + help fits with a spare row');
    assert.equal(l.tooSmall, false);
  });
  test('zoomed in: sidebar shrinks, then hides', async () => {
    const { computeLayout } = await import('../src/ui/layout.ts');
    assert.equal(computeLayout(80, 24).sidebarWidth, 27);
    assert.equal(computeLayout(60, 24).sidebarWidth, 0);
    assert.equal(computeLayout(60, 24).transcriptWidth, 58);
  });
  test('full-width mode hides the sidebar at any size', async () => {
    const { computeLayout } = await import('../src/ui/layout.ts');
    const l = computeLayout(120, 40, 1, undefined, true);
    assert.equal(l.sidebarWidth, 0);
    assert.equal(l.transcriptWidth, 118);
  });
  test('too small', async () => {
    const { computeLayout } = await import('../src/ui/layout.ts');
    assert.equal(computeLayout(39, 30).tooSmall, true);
    assert.equal(computeLayout(80, 9).tooSmall, true);
  });
});

describe('input box', () => {
  test('computeLayout: the box grows with input and the body shrinks, up to a cap', async () => {
    const { computeLayout, maxInputLines } = await import('../src/ui/layout.ts');
    assert.equal(computeLayout(100, 30, 1).bodyHeight, 24);
    assert.equal(computeLayout(100, 30, 4).bodyHeight, 21);
    assert.equal(maxInputLines(30), 10);
    assert.equal(computeLayout(100, 30, 50).inputLines, 10);
    assert.equal(computeLayout(100, 12, 50).inputLines, 4);
  });

  test('long input wraps in the rendered box instead of running off the line', async () => {
    const repo3 = makeRepo();
    const { lastFrame, stdin, unmount } = render(<App repoRoot={repo3.root} baseBranch="main" />);
    try {
      const text = 'please refactor the session runner so that it supports multiple concurrent threads and add tests for every edge case you find';
      stdin.write(text); // arrives as one chunk, like a paste
      await tick();
      const frame = lastFrame()!;
      const all = frame.split('\n');
      const start = all.findIndex((l) => l.startsWith('│ > '));
      const end = all.findIndex((l, i) => i > start && l.startsWith('╰'));
      const boxLines = all.slice(start, end);
      assert.ok(boxLines.length >= 2, `expected the input to wrap onto several lines:\n${frame}`);
      assert.match(boxLines[0]!, /^│ > please refactor/);
      assert.match(frame, /every edge case you find/);
      assert.ok(frame.split('\n').every((l) => l.length <= 100), 'nothing runs past the terminal width');
      stdin.write('\nsecond line');
      await tick();
      assert.match(lastFrame()!, /│   second line/);
    } finally {
      unmount();
      repo3.cleanup();
    }
  });
});

describe('input editing in the app', () => {
  const LEFT = '\u001B[D';
  const UP = '\u001B[A';
  const DOWN = '\u001B[B';
  const boxText = (frame: string) => {
    const all = frame.split('\n');
    const start = all.findIndex((l) => l.startsWith('│ > '));
    const end = all.findIndex((l, i) => i > start && l.startsWith('╰'));
    return all.slice(start, end).map((l) => l.replace(/^│ /, '').replace(/\s*│$/, '')).join('\n');
  };

  test('cursor movement edits in the middle; backslash-Enter adds a newline; Enter sends', async () => {
    const repo4 = makeRepo();
    let sent: string | undefined;
    const fakeThread = { state: { id: 'fake', title: 'fake', slug: 'x', status: 'idle', branch: 'b', items: [], transcript: [], costUsd: 0, thinking: false, createdAt: 0 }, on() {}, off() {}, addTodo(t: string) { sent = t; } } as any;
    const { lastFrame, stdin, unmount } = render(<App repoRoot={repo4.root} baseBranch="main" initialThread={fakeThread} />);
    try {
      stdin.write('helo world');
      await tick();
      for (let i = 0; i < 7; i++) {
        stdin.write(LEFT);
        await tick();
      }
      stdin.write('l');
      await tick();
      assert.match(boxText(lastFrame()!), /> hello world/);
      stdin.write('\u001B[F'); // End
      await tick();
      stdin.write('\\');
      await tick();
      stdin.write('\r'); // backslash + Enter -> newline, not send
      await tick();
      stdin.write('line two');
      await tick();
      assert.equal(sent, undefined);
      assert.match(boxText(lastFrame()!), /> hello world\n {2}line two/);
      stdin.write('\r');
      await tick();
      assert.equal(sent, 'hello world\nline two');
    } finally {
      unmount();
      repo4.cleanup();
    }
  });

  test('↑/↓ recall history, restore the draft, and history survives a relaunch', async () => {
    const repo5 = makeRepo();
    const sent: string[] = [];
    const mk = () => ({ state: { id: 'fake', title: 'fake', slug: 'x', status: 'idle', branch: 'b', items: [], transcript: [], costUsd: 0, thinking: false, createdAt: 0 }, on() {}, off() {}, addTodo(t: string) { sent.push(t); } }) as any;
    let app = render(<App repoRoot={repo5.root} baseBranch="main" initialThread={mk()} />);
    try {
      for (const msg of ['first message', 'second message']) {
        app.stdin.write(msg);
        await tick();
        app.stdin.write('\r');
        await tick();
      }
      app.stdin.write('draft');
      await tick();
      app.stdin.write(UP);
      await tick();
      assert.match(boxText(app.lastFrame()!), /> second message/);
      app.stdin.write(UP);
      await tick();
      assert.match(boxText(app.lastFrame()!), /> first message/);
      app.stdin.write(DOWN);
      await tick();
      app.stdin.write(DOWN);
      await tick();
      assert.match(boxText(app.lastFrame()!), /> draft/, 'stepping past the newest restores the draft');
      app.unmount();
      app = render(<App repoRoot={repo5.root} baseBranch="main" initialThread={mk()} />);
      await tick();
      app.stdin.write(UP);
      await tick();
      assert.match(boxText(app.lastFrame()!), /> second message/, 'history persisted to disk');
    } finally {
      app.unmount();
      repo5.cleanup();
    }
  });
});

describe('thread naming', () => {
  const run = async (props: { nameThread: (t: string) => Promise<string | null>; nameTimeoutMs?: number }, message: string) => {
    const repo6 = makeRepo();
    const createdWith: string[] = [];
    let thread: Thread | undefined;
    const app = render(
      <App
        repoRoot={repo6.root}
        baseBranch="main"
        {...props}
        createThread={async (title) => {
          createdWith.push(title);
          return (thread = await Thread.create(repo6.root, title, 'main', { claudePath: FAKE_CLAUDE }));
        }}
      />,
    );
    return { repo6, createdWith, app, get thread() { return thread; } };
  };

  test('the worktree waits for the AI name, which also titles the first todo', async () => {
    let release!: (name: string) => void;
    const ctx = await run({ nameThread: () => new Promise((r) => (release = r)) }, '');
    try {
      ctx.app.stdin.write('the login endpoint needs rate limiting per IP and per account');
      await tick();
      ctx.app.stdin.write('\r');
      await tick();
      assert.match(ctx.app.lastFrame()!, /⋯ the login endpoint.*naming/, 'a pending row while it is being named');
      assert.match(ctx.app.lastFrame()!, /> /, 'the input stays usable meanwhile');
      assert.deepEqual(ctx.createdWith, [], 'no worktree before the name arrives');
      release('Add login rate limiting');
      await waitFor(() => !!ctx.thread, 3000, 'thread');
      assert.deepEqual(ctx.createdWith, ['Add login rate limiting']);
      assert.equal(ctx.thread!.state.branch, 'baton/add-login-rate-limiting');
      assert.equal(ctx.thread!.state.items[0]!.title, 'Add login rate limiting');
      assert.equal(ctx.thread!.state.items[0]!.text, 'the login endpoint needs rate limiting per IP and per account');
      await tick();
      assert.match(ctx.app.lastFrame()!, /│ +. Add login rate limiting/, 'listed in the sidebar by its AI name');
    } finally {
      await ctx.thread?.stop();
      ctx.app.unmount();
      ctx.repo6.cleanup();
    }
  });

  test('falls back to the first words if naming fails or times out', async () => {
    for (const nameThread of [async () => null, () => new Promise<string | null>(() => {})]) {
      const ctx = await run({ nameThread, nameTimeoutMs: 100 }, '');
      try {
        ctx.app.stdin.write('fix the flaky upload test');
        await tick();
        ctx.app.stdin.write('\r');
        await waitFor(() => !!ctx.thread, 3000, 'thread');
        assert.deepEqual(ctx.createdWith, ['fix the flaky upload test']);
        assert.equal(ctx.thread!.state.items[0]!.title, undefined);
      } finally {
        await ctx.thread?.stop();
        ctx.app.unmount();
        ctx.repo6.cleanup();
      }
    }
  });
});

describe('question panel', () => {
  test('shows the question in place of the input; ↓ + Enter answers', async () => {
    const repo7 = makeRepo();
    const t = await Thread.create(repo7.root, 'questions', 'main', { claudePath: FAKE_CLAUDE });
    const { lastFrame, stdin, unmount } = render(<App repoRoot={repo7.root} baseBranch="main" initialThread={t} />);
    try {
      t.addTodo('ask');
      await waitFor(() => !!t.state.question, 3000, 'question');
      await tick();
      const frame = lastFrame()!;
      assert.match(frame, /☐ Store/);
      assert.match(frame, /Which store\?/);
      assert.match(frame, /❯ 1\. Redis/);
      assert.match(frame, /Shared, survives restarts/);
      assert.match(frame, /3\. Type something else…/);
      assert.match(frame, /→ questions · QUESTION/);
      assert.match(frame, /● questions\s+question/, 'sidebar flags the thread as waiting on a question');
      stdin.write('\u001B[B');
      await tick();
      assert.match(lastFrame()!, /❯ 2\. Memory/);
      stdin.write('\r');
      await waitFor(() => t.state.items[0]?.status === 'done', 3000, 'answered');
      assert.ok(t.state.transcript.some((e) => e.text === 'answers: {"Which store?":"Memory"}'));
      await tick();
      assert.match(lastFrame()!, /> .*Add a todo/, 'input box is back');
    } finally {
      await t.stop();
      unmount();
      repo7.cleanup();
    }
  });

  test('"Type something else" takes a free-text answer', async () => {
    const repo8 = makeRepo();
    const t = await Thread.create(repo8.root, 'freetext', 'main', { claudePath: FAKE_CLAUDE });
    const { stdin, unmount } = render(<App repoRoot={repo8.root} baseBranch="main" initialThread={t} />);
    try {
      t.addTodo('ask');
      await waitFor(() => !!t.state.question, 3000, 'question');
      await tick();
      stdin.write('\u001B[A'); // wraps to the last row: Type something else…
      await tick();
      stdin.write('\r');
      await tick();
      stdin.write('sqlite');
      await tick();
      stdin.write('\r');
      await waitFor(() => t.state.items[0]?.status === 'done', 3000, 'answered');
      assert.ok(t.state.transcript.some((e) => e.text === 'answers: {"Which store?":"sqlite"}'));
    } finally {
      await t.stop();
      unmount();
      repo8.cleanup();
    }
  });
});

describe('questionKey', async () => {
  const { questionKey, initialQuestionUi } = await import('../src/ui/question.ts');
  const qs = [
    { question: 'Pick colors', options: [{ label: 'Red' }, { label: 'Green' }, { label: 'Blue' }], multiSelect: true },
    { question: 'Size?', options: [{ label: 'S' }, { label: 'L' }] },
  ];
  test('multi-select toggles with Space/digits, Enter moves to the next question, digits answer single-select', () => {
    let ui = initialQuestionUi();
    let a = questionKey(ui, qs, ' ', {}, 40);
    assert.equal(a.type, 'update');
    ui = (a as any).state;
    a = questionKey(ui, qs, '3', {}, 40);
    ui = (a as any).state;
    assert.deepEqual(ui.checked, [0, 2]);
    a = questionKey(ui, qs, '', { return: true }, 40);
    ui = (a as any).state;
    assert.equal(ui.index, 1);
    assert.deepEqual(ui.answers, { 'Pick colors': 'Red, Blue' });
    a = questionKey(ui, qs, '2', {}, 40);
    assert.deepEqual(a, { type: 'done', answers: { 'Pick colors': 'Red, Blue', 'Size?': 'L' } });
  });
  test('Ctrl-X declines', () => {
    assert.deepEqual(questionKey(initialQuestionUi(), qs, 'x', { ctrl: true }, 40), { type: 'decline' });
  });
});

describe('many threads', () => {
  const DOWN = '\u001B[B';
  const ESC = '\u001B';
  const mkApp = (opts: { maxRunning?: number; config?: any } = {}) => {
    const r = makeRepo();
    const manager = new ThreadManager({
      repoRoot: r.root,
      baseBranch: 'main',
      maxRunning: opts.maxRunning,
      config: opts.config ?? {},
      createThread: (title) => Thread.create(r.root, title, 'main', { claudePath: FAKE_CLAUDE }),
      nameThread: async (text) => `T ${text.split(' ')[1] ?? text}`,
    });
    const app = render(<App repoRoot={r.root} baseBranch="main" manager={manager} />);
    return { r, manager, app, done: async () => { await manager.stopAll(); app.unmount(); r.cleanup(); } };
  };
  const send = async (stdin: { write: (s: string) => void }, text: string) => {
    stdin.write(text);
    await tick();
    stdin.write('\r');
    await tick();
  };

  test('ideas sent on Master become separate threads; the cap queues the extra one', async () => {
    const ctx = mkApp({ maxRunning: 1 });
    try {
      await send(ctx.app.stdin, 'slow one');
      await send(ctx.app.stdin, 'slow two');
      await waitFor(() => ctx.manager.threads.length === 2 && ctx.manager.threads.some((t) => t.state.queued), 5000, 'queued');
      await tick();
      const frame = ctx.app.lastFrame()!;
      assert.match(frame, /1\/1 running/);
      assert.match(frame, /▶ T one\s+0\/1/);
      assert.match(frame, /… T two\s+queued/);
      assert.match(frame, /→ new thread/, 'still on Master');
    } finally {
      await ctx.done();
    }
  });

  test('n jumps to the next thread that needs you; ↑/↓ switch the main pane', async () => {
    const ctx = mkApp();
    try {
      await send(ctx.app.stdin, 'write a.txt hi');
      await send(ctx.app.stdin, 'echo second');
      await waitFor(() => ctx.manager.needsYouCount === 2, 5000, 'both done');
      ctx.app.stdin.write(ESC);
      await tick();
      ctx.app.stdin.write('n');
      await tick();
      let frame = ctx.app.lastFrame()!;
      assert.match(frame, /›● T a\.txt/, 'jumped to the first flagged thread');
      assert.match(frame, /⏺ Write\(a\.txt\)/);
      ctx.app.stdin.write('n');
      await tick();
      frame = ctx.app.lastFrame()!;
      assert.match(frame, /›● T second/);
      assert.match(frame, /echo: echo second/);
      ctx.app.stdin.write('\u001B[A');
      await tick();
      assert.match(ctx.app.lastFrame()!, /›● T a\.txt/);
      assert.match(ctx.app.lastFrame()!, /2 need you/);
    } finally {
      await ctx.done();
    }
  });

  test("a question on another thread flags it without stealing your focus", async () => {
    const ctx = mkApp();
    try {
      await send(ctx.app.stdin, 'ask');
      await waitFor(() => !!ctx.manager.threads[0]?.state.question, 5000, 'question');
      await tick();
      const frame = ctx.app.lastFrame()!;
      assert.match(frame, /● T ask\s+question/);
      assert.match(frame, /→ new thread/, 'still typing to Master');
      assert.doesNotMatch(frame, /☐ Store/, 'the panel only opens on that thread');
      ctx.app.stdin.write(ESC);
      await tick();
      ctx.app.stdin.write('n');
      await tick();
      assert.match(ctx.app.lastFrame()!, /☐ Store/, 'the panel shows on that thread');
      assert.match(ctx.app.lastFrame()!, /↑\/↓ thread/, 'browsing onto it does not grab focus');
      ctx.app.stdin.write('\r'); // Enter: start answering
      await tick();
      assert.match(ctx.app.lastFrame()!, /Enter select · 1-9 pick/);
      assert.equal(ctx.manager.threads[0]!.state.question !== undefined, true, 'not answered by accident');
    } finally {
      await ctx.done();
    }
  });

  test('failed setup: the thread needs you; s skips setup and runs', async () => {
    const ctx = mkApp({ config: { worktreeSetup: { run: ['exit 1'] } } });
    try {
      await send(ctx.app.stdin, 'write b.txt hi');
      await waitFor(() => ctx.manager.threads[0]?.state.status === 'setup-failed', 5000, 'failed');
      ctx.app.stdin.write(ESC);
      await tick();
      ctx.app.stdin.write(DOWN);
      await tick();
      assert.match(ctx.app.lastFrame()!, /setup failed/);
      assert.match(ctx.app.lastFrame()!, /r retry setup · s skip setup/);
      ctx.app.stdin.write('s');
      await waitFor(() => ctx.manager.threads[0]!.state.items[0]!.status === 'done', 5000, 'ran');
    } finally {
      await ctx.done();
    }
  });
});

describe('finishing threads in the UI', () => {
  const ESC = '\u001B';
  const DOWN = '\u001B[B';
  const mk = () => {
    const r = makeRepo();
    const manager = new ThreadManager({
      repoRoot: r.root,
      baseBranch: 'main',
      config: {},
      createThread: (title) => Thread.create(r.root, title, 'main', { claudePath: FAKE_CLAUDE }),
      nameThread: async () => 'Add greeting',
    });
    const app = render(<App repoRoot={r.root} baseBranch="main" manager={manager} />);
    return { r, manager, app, done: async () => { await manager.stopAll(); app.unmount(); r.cleanup(); } };
  };
  const start = async (ctx: ReturnType<typeof mk>, text: string) => {
    ctx.app.stdin.write(text);
    await tick();
    ctx.app.stdin.write('\r');
    await waitFor(() => ctx.manager.threads[0]?.state.items[0]?.status === 'done', 5000, 'done');
    ctx.app.stdin.write(ESC);
    await tick();
    ctx.app.stdin.write(DOWN);
    await tick();
  };

  test('m shows the merge panel; any other key cancels; y merges and the thread leaves the list', async () => {
    const ctx = mk();
    try {
      await start(ctx, 'write hello.txt hi');
      ctx.app.stdin.write('m');
      await waitFor(() => /y merge · any other key cancels/.test(ctx.app.lastFrame()!), 3000, 'panel');
      let frame = ctx.app.lastFrame()!;
      assert.match(frame, /⇢ Merge "Add greeting" into main/);
      assert.match(frame, /baton\/add-greeting · 1 commit → 1 squashed commit · 1 file \+1 −0/);
      assert.match(frame, /Commit message/);
      assert.match(frame, /hello\.txt/);
      assert.match(frame, /→ Add greeting · MERGE/);
      ctx.app.stdin.write('n'); // anything but y cancels
      await tick();
      assert.doesNotMatch(ctx.app.lastFrame()!, /⇢ Merge/);
      assert.equal(ctx.manager.threads.length, 1, 'still there');
      ctx.app.stdin.write('m');
      await waitFor(() => /y merge/.test(ctx.app.lastFrame()!), 3000, 'panel again');
      ctx.app.stdin.write('y');
      await waitFor(() => ctx.manager.threads.length === 0, 5000, 'merged');
      await tick();
      frame = ctx.app.lastFrame()!;
      assert.match(frame, /Merged "Add greeting" into main as [0-9a-f]+/);
      assert.match(frame, /›◆ Master/, 'selection moves to Master');
      assert.equal(gitOut(ctx.r.root, 'log', '-1', '--format=%s'), 'Add greeting');
    } finally {
      await ctx.done();
    }
  });

  test('a blocked merge explains why, and y does nothing', async () => {
    const ctx = mk();
    try {
      await start(ctx, 'echo nothing to write');
      ctx.app.stdin.write('m');
      await waitFor(() => /Can't merge yet/.test(ctx.app.lastFrame()!), 3000, 'blocked');
      assert.match(ctx.app.lastFrame()!, /✗ There is nothing to merge/);
      ctx.app.stdin.write('y');
      await tick();
      assert.equal(ctx.manager.threads.length, 1, 'y did not merge');
      assert.doesNotMatch(ctx.app.lastFrame()!, /⇢ Merge/, 'any key closes it');
    } finally {
      await ctx.done();
    }
  });

  test('x then y discards the thread', async () => {
    const ctx = mk();
    try {
      await start(ctx, 'write junk.txt x');
      ctx.app.stdin.write('x');
      await waitFor(() => /y discard/.test(ctx.app.lastFrame()!), 3000, 'panel');
      assert.match(ctx.app.lastFrame()!, /✗ Discard "Add greeting"\?/);
      assert.match(ctx.app.lastFrame()!.replace(/\s*│\n│\s*/g, ' '), /with 1 unmerged commit \(1 file \+1 −0\)/);
      ctx.app.stdin.write('y');
      await waitFor(() => ctx.manager.threads.length === 0, 5000, 'discarded');
      await tick();
      assert.match(ctx.app.lastFrame()!, /Discarded "Add greeting"/);
    } finally {
      await ctx.done();
    }
  });
});

test('f toggles full-width mode; c copies only with a thread selected', async () => {
  const { lastFrame, stdin, unmount } = render(<App repoRoot={repo.root} baseBranch="main" />);
  try {
    assert.match(lastFrame()!, /›◆ Master/, 'sidebar shown');
    stdin.write('\u001B');
    await tick();
    stdin.write('f');
    await tick();
    assert.doesNotMatch(lastFrame()!, /›◆ Master/, 'sidebar hidden');
    assert.match(lastFrame()!, /baton .*· Master/, 'header summarises the selection instead');
    stdin.write('c');
    await tick();
    assert.match(lastFrame()!, /Select a thread to copy from/);
    stdin.write('f');
    await tick();
    assert.match(lastFrame()!, /›◆ Master/, 'sidebar back');
  } finally {
    unmount();
  }
});

test('osc52 encodes the text for the terminal clipboard', async () => {
  const { osc52 } = await import('../src/clipboard.ts');
  assert.equal(osc52('hi ✓'), `\x1b]52;c;${Buffer.from('hi ✓').toString('base64')}\x07`);
});

test('@ opens a file picker over the repo; ↓ moves, Tab inserts, Esc closes it', async () => {
  const r = makeRepo();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(`${r.root}/src/ui`, { recursive: true });
  writeFileSync(`${r.root}/src/ui/editor.ts`, '');
  writeFileSync(`${r.root}/src/ui/App.tsx`, '');
  writeFileSync(`${r.root}/notes.md`, '');
  const { lastFrame, stdin, unmount } = render(<App repoRoot={r.root} baseBranch="main" />);
  try {
    await type(stdin, 'look at @edit');
    await waitFor(() => /› @src\/ui\/editor\.ts/.test(lastFrame()!), 3000, 'suggestions');
    assert.match(lastFrame()!, /Tab\/Enter insert/);
    stdin.write('\t');
    await tick();
    assert.match(lastFrame()!, /> look at @src\/ui\/editor\.ts /);
    assert.doesNotMatch(lastFrame()!, /Tab\/Enter insert/, 'picker closes after a file');
    // A directory keeps the picker open on its contents; Enter inserts rather than submits.
    await type(stdin, '@sr');
    await waitFor(() => /› @src\//.test(lastFrame()!), 3000, 'dir suggestion');
    stdin.write('\r');
    await tick();
    await waitFor(() => /@src\/ui\//.test(lastFrame()!), 3000, 'dir contents');
    stdin.write('\r');
    await tick();
    assert.match(lastFrame()!, /› @src\/ui\/App\.tsx/);
    stdin.write('\u001B[B');
    await tick();
    assert.match(lastFrame()!, /› @src\/ui\/editor\.ts/);
    stdin.write('\u001B');
    await tick();
    assert.doesNotMatch(lastFrame()!, /Tab\/Enter insert/, 'Esc closes the picker');
    assert.match(lastFrame()!, /→ new thread/, 'and keeps focus in the input');
  } finally {
    unmount();
    r.cleanup();
  }
});

test('wheelDirection reads SGR mouse-wheel events and ignores other input', () => {
  assert.equal(wheelDirection('[<64;10;5M'), -1, 'wheel up (ESC already stripped by Ink)');
  assert.equal(wheelDirection('\u001B[<65;10;5M'), 1, 'wheel down');
  assert.equal(wheelDirection('[<69;1;1M'), 1, 'wheel down with shift held');
  assert.equal(wheelDirection('[<66;10;5M'), 0, 'horizontal wheel is a no-op');
  assert.equal(wheelDirection('[<0;10;5M'), 0, 'a click is a no-op');
  assert.equal(wheelDirection('[<0;10;5m'), 0, 'a release is a no-op');
  assert.equal(wheelDirection('a'), null);
  assert.equal(wheelDirection(''), null);
});

const numbered = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'harness' as const, text: `line ${i + 1}` }));

test('transcriptView scrolls up from the tail, clamps at the top, and marks what is below', () => {
  const entries = numbered(20);
  assert.deepEqual(texts(transcriptView(entries, 40, 3, 0).lines), ['· line 18', '· line 19', '· line 20']);
  const up = transcriptView(entries, 40, 3, 5);
  assert.equal(up.scroll, 5);
  assert.deepEqual(texts(up.lines), ['· line 14', '· line 15', '↓ 5 more lines · scroll down or PgDn to return']);
  const top = transcriptView(entries, 40, 3, 999);
  assert.equal(top.scroll, 18, 'clamped so the first line stays at the top');
  assert.deepEqual(texts(top.lines).slice(0, 2), ['· line 1', '· line 2']);
  assert.equal(transcriptView(numbered(2), 40, 3, 5).scroll, 0, 'nothing to scroll when it all fits');
});

test('the mouse wheel scrolls the transcript, not input history or the thread list', async () => {
  const repo2 = makeRepo();
  const t = await Thread.create(repo2.root, 'scroll', 'main', { claudePath: FAKE_CLAUDE });
  t.state.transcript.push(...numbered(200));
  const { lastFrame, stdin, unmount } = render(<App repoRoot={repo2.root} baseBranch="main" initialThread={t} />);
  try {
    await tick();
    assert.match(lastFrame()!, /line 200/);
    for (let i = 0; i < 4; i++) {
      stdin.write('\u001B[<64;40;10M');
      await tick();
    }
    let frame = lastFrame()!;
    assert.doesNotMatch(frame, /line 200/, 'scrolled up off the tail');
    assert.match(frame, /↓ 12 more lines/);
    assert.match(frame, /→ scroll · TODO/, 'still typing to the same thread');
    assert.doesNotMatch(frame, /\[<64/, 'the escape code never reaches the input box');

    // New output while scrolled up doesn't move the view.
    const before = frame.match(/line \d+/g)!.join(',');
    t.state.transcript.push(...numbered(3).map((e) => ({ ...e, text: `new ${e.text}` })));
    (t as any).changed();
    await tick();
    frame = lastFrame()!;
    assert.equal(frame.match(/line \d+/g)!.join(','), before, 'same lines in view');
    assert.match(frame, /↓ 15 more lines/);

    // In the thread list the wheel still scrolls the transcript, not the selection.
    stdin.write('\u001B');
    await tick();
    stdin.write('\u001B[<65;40;10M');
    await tick();
    assert.match(lastFrame()!, /↓ 12 more lines/);
    assert.match(lastFrame()!, /›.* scroll/, 'the thread stays selected');

    stdin.write('\u001B[6~'); // PgDn back to the tail
    await tick();
    stdin.write('\u001B[6~');
    await tick();
    assert.match(lastFrame()!, /new line 3/);
    assert.doesNotMatch(lastFrame()!, /more lines/);
  } finally {
    await t.stop();
    unmount();
    repo2.cleanup();
  }
});

test('full-width mode releases the mouse so the terminal can select text; leaving it captures again', async () => {
  const calls: boolean[] = [];
  const { lastFrame, stdin, unmount } = render(<App repoRoot={repo.root} baseBranch="main" onMouseCapture={(on) => calls.push(on)} />);
  try {
    await tick();
    assert.deepEqual(calls, [true], 'captured at start');
    stdin.write('\u001B');
    await tick();
    stdin.write('f');
    await tick();
    assert.deepEqual(calls, [true, false]);
    assert.match(lastFrame()!, /drag to select text/);
    stdin.write('f');
    await tick();
    assert.deepEqual(calls, [true, false, true]);
  } finally {
    unmount();
  }
});
