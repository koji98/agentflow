import assert from 'node:assert/strict';
import test from 'node:test';
import { createEditor } from '../src/editor.js';

const splice = (start, end, text) => ({ start, end, text });
function marksAt(offsets) {
  return offsets.flatMap((at) =>
    ['left', 'right'].map((affinity) => ({ id: at + ':' + affinity, at, affinity })),
  );
}
const positions = (editor) => editor.snapshot().marks.map((mark) => mark.at);

test('touching replacements move both affinities consistently in any input order', () => {
  const changes = [splice(1, 3, 'Z'), splice(3, 4, 'XYZ'), splice(5, 5, '!')];
  for (const order of [changes, changes.toReversed(), [changes[1], changes[0], changes[2]]]) {
    const editor = createEditor('abcdef', marksAt([0, 1, 2, 3, 4, 5, 6]));
    assert.equal(editor.apply(order), 'applied');
    assert.equal(editor.snapshot().text, 'aZXYZe!f');
    assert.deepEqual(positions(editor), [0, 0, 1, 2, 1, 2, 2, 5, 5, 5, 6, 7, 8, 8]);
    assert.deepEqual(
      editor.snapshot().marks.map((m) => m.id),
      marksAt([0, 1, 2, 3, 4, 5, 6]).map((m) => m.id),
    );
  }
});

test('invalid Unicode endpoints and overlapping batches preserve the redo branch', () => {
  const editor = createEditor('A😀BC', marksAt([1, 3]));
  editor.replace(3, 4, 'bee');
  editor.undo();
  const before = editor.snapshot();
  for (const edits of [
    [splice(0, 1, 'X'), splice(2, 2, 'bad')],
    [splice(2, 3, 'bad')],
    [splice(3.5, 4, 'bad')],
    [splice(-1, 0, 'bad')],
    [splice(1, 10, 'bad')],
    [splice(4, 3, 'bad')],
    [splice(1, 4, 'X'), splice(3, 3, '')],
    [splice(1, 3, '😀'), splice(1, 1, '!')],
  ]) {
    assert.equal(editor.apply(edits), 'invalid');
    assert.deepEqual(editor.snapshot(), before);
  }
  assert.equal(editor.redo(), true);
  assert.equal(editor.snapshot().text, 'A😀beeC');
});

test('collapse, undo, redo and a new branch restore the exact recorded positions', () => {
  const editor = createEditor('abcdef', marksAt([1, 2, 3, 4]));
  const original = positions(editor);
  editor.replace(1, 4, '');
  assert.deepEqual(positions(editor), Array(8).fill(1));
  editor.replace(1, 1, '😀');
  assert.deepEqual(positions(editor), [1, 3, 1, 3, 1, 3, 1, 3]);
  assert.equal(editor.undo(), true);
  assert.equal(editor.undo(), true);
  assert.deepEqual(positions(editor), original);
  assert.equal(editor.undo(), false);
  assert.equal(editor.redo(), true);
  assert.equal(editor.replace(1, 1, '!'), 'applied');
  assert.equal(editor.redo(), false);
  assert.equal(editor.snapshot().text, 'a!ef');
});

test('net unchanged text can still move a mark while identity batches keep redo', () => {
  const changes = [splice(0, 1, ''), splice(1, 2, 'ab')];
  const unmarked = createEditor('abc');
  unmarked.replace(2, 3, 'd');
  unmarked.undo();
  for (const edits of [[], [splice(0, 2, 'ab')], changes])
    assert.equal(unmarked.apply(edits), 'unchanged');
  assert.equal(unmarked.redo(), true);
  const marked = createEditor('abc', marksAt([1]));
  assert.equal(marked.apply(changes), 'applied');
  assert.equal(marked.snapshot().text, 'abc');
  assert.deepEqual(positions(marked), [0, 2]);
  assert.equal(marked.undo(), true);
  assert.deepEqual(positions(marked), [1, 1]);
});

test('input maps, snapshots and separate instances have independent histories', () => {
  const marks = marksAt([1]);
  const editor = createEditor('abc', marks);
  const other = createEditor('abc', marks);
  marks[0].at = 0;
  marks.pop();
  const change = splice(1, 2, 'XX');
  editor.apply([change]);
  change.text = 'bad';
  const snap = editor.snapshot();
  Reflect.set(snap.marks[0], 'at', 10);
  Reflect.set(snap.marks, 'length', 0);
  editor.undo();
  editor.redo();
  assert.equal(editor.snapshot().text, 'aXXc');
  assert.deepEqual(positions(editor), [1, 3]);
  assert.deepEqual(other.snapshot(), {
    text: 'abc',
    marks: marksAt([1]),
    canUndo: false,
    canRedo: false,
  });
});
