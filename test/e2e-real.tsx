// Manual end-to-end check against the real `claude` CLI (costs a few cents on Haiku).
// Usage: npx tsx test/e2e-real.tsx
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from 'ink-testing-library';
import { Thread } from '../src/thread.ts';
import { App } from '../src/ui/App.tsx';
import { gitOut, makeRepo, waitFor } from './helpers.ts';

const repo = makeRepo();
let created: Thread | undefined;
const { lastFrame, stdin, unmount } = render(
  <App
    repoRoot={repo.root}
    baseBranch="main"
    createThread={async (title) => (created = await Thread.create(repo.root, title, 'main', { model: 'haiku' }))}
  />,
);
const tick = () => new Promise((r) => setTimeout(r, 20));
try {
  for (const ch of 'Create greet.js exporting a function greet(name) that returns "Hello, <name>!"') {
    stdin.write(ch);
    await tick();
  }
  stdin.write('\r');
  await waitFor(() => !!created, 10000, 'thread');
  created!.addTodo('Add a README.md section documenting greet. Keep it to 3 lines.');
  await waitFor(() => created!.state.items.every((i) => i.status === 'done' || i.status === 'failed'), 240000, 'todos');
  await tick();
  console.log(lastFrame());
  console.log('\nitems:', created!.state.items.map((i) => `${i.status} ${i.commit ?? '-'} ${i.text.slice(0, 40)}`));
  console.log('branch log:\n' + gitOut(created!.state.worktreePath, 'log', '--oneline', 'main..HEAD'));
  console.log('greet.js:\n' + readFileSync(join(created!.state.worktreePath, 'greet.js'), 'utf8'));
  console.log('main checkout status:', JSON.stringify(gitOut(repo.root, 'status', '--porcelain')));
} finally {
  await created?.stop();
  unmount();
  repo.cleanup();
}
