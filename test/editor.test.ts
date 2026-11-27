import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { applyKey, cursorPosition, navigateHistory, wordLeft, wordRight, wrapWithOffsets, type EditorAction, type EditorKey, type EditorState } from '../src/ui/editor.ts';

const st = (text: string, cursor = text.length): EditorState => ({ text, cursor });
const W = 40;
function press(s: EditorState, input: string, key: EditorKey = {}, width = W): EditorState {
  const a = applyKey(s, input, key, width);
  assert.equal(a.type, 'edit', `expected an edit, got ${a.type}`);
  return (a as Extract<EditorAction, { type: 'edit' }>).state;
}
const show = (s: EditorState) => s.text.slice(0, s.cursor) + '|' + s.text.slice(s.cursor);

describe('wrapWithOffsets', () => {
  test('word wraps and keeps offsets', () => {
    const text = 'the quick brown fox';
    const lines = wrapWithOffsets(text, 9);
    assert.deepEqual(lines.map((l) => text.slice(l.start, l.end)), ['the quick', 'brown fox']);
  });
  test('explicit newlines and empty lines', () => {
    const text = 'a\n\nb';
    assert.deepEqual(wrapWithOffsets(text, 10).map((l) => text.slice(l.start, l.end)), ['a', '', 'b']);
  });
  test('long words hard-split', () => {
    assert.deepEqual(wrapWithOffsets('abcdefgh', 3).map((l) => [l.start, l.end]), [[0, 3], [3, 6], [6, 8]]);
  });
  test('a space at the wrap point moves the cursor to a fresh line', () => {
    const lines = wrapWithOffsets('hello ', 5);
    assert.deepEqual(cursorPosition(lines, 6), { row: 1, col: 0 });
  });
});

describe('applyKey', () => {
  test('typing inserts at the cursor', () => {
    assert.equal(show(press(st('helo', 3), 'l')), 'hell|o');
  });
  test('← → move by character, clamped', () => {
    assert.equal(show(press(st('ab', 0), '', { leftArrow: true })), '|ab');
    assert.equal(show(press(st('ab', 1), '', { rightArrow: true })), 'ab|');
    assert.equal(show(press(st('ab'), '', { rightArrow: true })), 'ab|');
  });
  test('word jumps: Option+arrow, Ctrl+arrow, and Esc-b / Esc-f', () => {
    const s = st('git worktree add', 16);
    assert.equal(show(press(s, '', { leftArrow: true, meta: true })), 'git worktree |add');
    assert.equal(show(press(s, 'b', { meta: true })), 'git worktree |add');
    assert.equal(show(press(st('git worktree add', 0), '', { rightArrow: true, ctrl: true })), 'git| worktree add');
    assert.equal(show(press(st('git worktree add', 0), 'f', { meta: true })), 'git| worktree add');
  });
  test('Home/End and Ctrl-A/Ctrl-E work on the visual line', () => {
    const s = st('one two three four', 10); // wraps at 9: "one two" / "three" / "four"
    assert.equal(show(press(s, '', { home: true }, 9)), 'one two |three four');
    assert.equal(show(press(s, 'e', { ctrl: true }, 9)), 'one two three| four');
    assert.equal(show(press(s, 'a', { ctrl: true }, 9)), 'one two |three four');
  });
  test('Backspace (reported as delete on macOS) deletes before the cursor; Ctrl-D after', () => {
    assert.equal(show(press(st('abc', 2), '', { delete: true })), 'a|c');
    assert.equal(show(press(st('abc', 2), '', { backspace: true })), 'a|c');
    assert.equal(show(press(st('abc', 1), 'd', { ctrl: true })), 'a|c');
    assert.equal(applyKey(st('abc', 0), '', { delete: true }, W).type, 'none');
  });
  test('Option+Backspace / Ctrl-W delete a word; Ctrl-U / Ctrl-K delete to line start / end', () => {
    assert.equal(show(press(st('git worktree add'), '', { delete: true, meta: true })), 'git worktree |');
    assert.equal(show(press(st('git worktree add'), 'w', { ctrl: true })), 'git worktree |');
    assert.equal(show(press(st('one\ntwo three', 8), 'u', { ctrl: true })), 'one\n|three');
    assert.equal(show(press(st('one two\nthree', 3), 'k', { ctrl: true })), 'one|\nthree');
  });
  test('Enter submits; Shift/Option+Enter and backslash+Enter insert a newline', () => {
    assert.deepEqual(applyKey(st('hi'), '\r', { return: true }, W), { type: 'submit', text: 'hi' });
    assert.equal(show(press(st('hi'), '\r', { return: true, shift: true })), 'hi\n|');
    assert.equal(show(press(st('hi'), '\r', { return: true, meta: true })), 'hi\n|');
    assert.equal(show(press(st('hi\\'), '\r', { return: true })), 'hi\n|');
  });
  test('↑/↓ move between lines, keeping the column; at the edges they ask for history', () => {
    const s = st('abcdef\nxy\nlonger line', 9); // on "xy", col 2
    assert.equal(show(press(s, '', { upArrow: true })), 'ab|cdef\nxy\nlonger line');
    assert.equal(show(press(s, '', { downArrow: true })), 'abcdef\nxy\nlo|nger line');
    assert.deepEqual(applyKey(st('abc', 1), '', { upArrow: true }, W), { type: 'history', direction: 'prev' });
    assert.deepEqual(applyKey(st('abc', 1), '', { downArrow: true }, W), { type: 'history', direction: 'next' });
  });
  test('a batched chunk of Backspaces deletes (key repeat sends them together)', () => {
    assert.equal(show(press(st('second line'), '\x7f\x7f\x7f\x7f')), 'second |');
    assert.equal(show(press(st('ab'), 'c\x7fd')), 'abd|');
  });
  test('control bytes are dropped, tabs become spaces', () => {
    assert.equal(press(st(''), 'a\x01b\tc').text, 'ab    c');
    assert.equal(applyKey(st('x'), '\x01', {}, W).type, 'none');
  });
  test('pasted text keeps line breaks', () => {
    assert.equal(press(st(''), 'a\r\nb\rc').text, 'a\nb\nc');
  });
  test('control keys and Esc never insert text', () => {
    assert.equal(applyKey(st('x'), 'z', { ctrl: true }, W).type, 'none');
    assert.equal(applyKey(st('x'), '', { escape: true, meta: true }, W).type, 'none');
  });
});

test('wordLeft / wordRight skip punctuation', () => {
  assert.equal(wordLeft('foo.bar(baz)', 12), 8);
  assert.equal(wordRight('foo.bar(baz)', 3), 7);
});

describe('navigateHistory', () => {
  const h = ['one', 'two', 'three'];
  test('↑ walks back, saving the draft; ↓ walks forward and restores it', () => {
    let nav = { index: null as number | null, draft: '' };
    let r = navigateHistory(h, nav, 'my draft', 'prev')!;
    assert.equal(r.text, 'three');
    nav = r.nav;
    r = navigateHistory(h, nav, r.text, 'prev')!;
    assert.equal(r.text, 'two');
    nav = r.nav;
    r = navigateHistory(h, nav, r.text, 'next')!;
    assert.equal(r.text, 'three');
    nav = r.nav;
    r = navigateHistory(h, nav, r.text, 'next')!;
    assert.equal(r.text, 'my draft');
    assert.equal(r.nav.index, null);
  });
  test('stops at the oldest; ↓ with no browsing does nothing; empty history does nothing', () => {
    assert.equal(navigateHistory(h, { index: 0, draft: '' }, 'one', 'prev'), null);
    assert.equal(navigateHistory(h, { index: null, draft: '' }, 'x', 'next'), null);
    assert.equal(navigateHistory([], { index: null, draft: '' }, 'x', 'prev'), null);
  });
});
