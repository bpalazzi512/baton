import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atToken, FileIndex, insertPath, rankPaths, withDirectories } from '../src/ui/filepicker.ts';

const at = (text: string, cursor = text.length) => atToken({ text, cursor });

test('atToken finds an @ at the start or after whitespace, not inside words', () => {
  assert.deepEqual(at('@'), { start: 0, query: '' });
  assert.deepEqual(at('look at @src/ui'), { start: 8, query: 'src/ui' });
  assert.deepEqual(at('line\n@app'), { start: 5, query: 'app' });
  assert.equal(at('mail me@example.com'), null);
  assert.equal(at('@done next'), null, 'a space ends the token');
  assert.deepEqual(at('@abc def', 3), { start: 0, query: 'ab' }, 'only the part before the cursor counts');
});

test('insertPath replaces the token; files get a trailing space, directories stay open', () => {
  assert.deepEqual(insertPath({ text: 'see @ap', cursor: 7 }, { start: 4, query: 'ap' }, 'src/ui/App.tsx'), { text: 'see @src/ui/App.tsx ', cursor: 20 });
  assert.deepEqual(insertPath({ text: '@sr', cursor: 3 }, { start: 0, query: 'sr' }, 'src/'), { text: '@src/', cursor: 5 });
  assert.deepEqual(insertPath({ text: '@a b', cursor: 2 }, { start: 0, query: 'a' }, 'a.ts'), { text: '@a.ts b', cursor: 6 }, 'no doubled space');
  assert.equal(insertPath({ text: '@m', cursor: 2 }, { start: 0, query: 'm' }, 'my file.md').text, '@"my file.md" ');
});

const files = ['README.md', 'package.json', 'src/cli.tsx', 'src/ui/App.tsx', 'src/ui/editor.ts', 'src/ui/filepicker.ts', 'test/app.test.tsx', 'test/editor.test.ts'];
const paths = withDirectories(files);

test('withDirectories adds each containing directory once', () => {
  assert.deepEqual(paths.filter((p) => p.endsWith('/')).sort(), ['src/', 'src/ui/', 'test/']);
});

test('rankPaths prefers file-name hits and filters non-matches', () => {
  assert.equal(rankPaths(paths, 'editor', 5)[0], 'src/ui/editor.ts');
  assert.deepEqual(rankPaths(paths, 'app', 2).sort(), ['src/ui/App.tsx', 'test/app.test.tsx'], 'case-insensitive');
  assert.equal(rankPaths(paths, 'fpk', 5)[0], 'src/ui/filepicker.ts', 'fuzzy subsequence');
  assert.deepEqual(rankPaths(paths, 'zzz', 5), []);
  assert.deepEqual(rankPaths(paths, '', 3), ['src/', 'test/', 'README.md'], 'empty query: shallow paths first');
});

test('rankPaths lists a directory when the query ends in /', () => {
  assert.deepEqual(rankPaths(paths, 'src/', 10), ['src/ui/', 'src/cli.tsx']);
});

test('FileIndex caches per root and refreshes when stale', async () => {
  let calls = 0;
  const idx = new FileIndex(0, async () => (calls++, ['a/b.ts']));
  let loaded = 0;
  assert.equal(idx.get('/r', () => loaded++), undefined);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(idx.get('/r', () => loaded++), ['a/', 'a/b.ts']);
  assert.ok(calls >= 1 && loaded >= 1);
});
