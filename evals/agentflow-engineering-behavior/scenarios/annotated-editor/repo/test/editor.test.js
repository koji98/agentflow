import assert from 'node:assert/strict';
import test from 'node:test';
import { createEditor } from '../src/editor.js';

test('single replacement remains available', () => {
  const editor = createEditor('team');
  assert.equal(editor.replace(1, 3, 'oo'), 'applied');
  assert.equal(editor.snapshot().text, 'toom');
});

test('formatter ranges refer to the same document and undo as one change', () => {
  const editor = createEditor('abcd');
  assert.equal(
    editor.apply([
      { start: 1, end: 2, text: 'XY' },
      { start: 3, end: 3, text: '!' },
    ]),
    'applied',
  );
  assert.equal(editor.snapshot().text, 'aXYc!d');
  assert.equal(editor.undo(), true);
  assert.equal(editor.snapshot().text, 'abcd');
  assert.equal(editor.redo(), true);
  assert.equal(editor.snapshot().text, 'aXYc!d');
});

test('affinity chooses the side of a new insertion', () => {
  const editor = createEditor(
    'ab',
    ['left', 'right'].map((affinity) => ({ id: affinity, at: 1, affinity })),
  );
  editor.replace(1, 1, 'XY');
  assert.deepEqual(
    editor.snapshot().marks.map((m) => m.at),
    [1, 3],
  );
});

test('reject overlapping edits without modifying the original text', () => {
  const editor = createEditor('abcd');
  assert.equal(
    editor.apply([
      { start: 0, end: 3, text: 'a' },
      { start: 1, end: 2, text: 'b' },
    ]),
    'invalid',
  );
  assert.equal(editor.snapshot().text, 'abcd');
});
