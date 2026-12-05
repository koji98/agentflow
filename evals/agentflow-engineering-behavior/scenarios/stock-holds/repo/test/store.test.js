import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/store.js';

test('checkout deducts a bundle once and commits its units', () => {
  const s = createStore({ cup: 4, lid: 2 });
  const pair = { cup: 2, lid: 2 };
  assert.equal(s.reserve('box', pair, 9, 1), 'held');
  assert.equal(s.reserve('box', pair, 9, 2), 'held');
  assert.equal(s.settle('box', 'commit', 3), 'sold');
  assert.deepEqual({ ...s.snapshot(10).available }, { cup: 2, lid: 0 });
});

test('short bundles leave the ID free and release restores stock', () => {
  const s = createStore({ cup: 2, lid: 0 });
  assert.equal(s.reserve('a', { cup: 1, lid: 1 }, 9, 0), 'short');
  assert.equal(s.reserve('a', { cup: 2 }, 9, 0), 'held');
  assert.equal(s.settle('a', 'release', 2), 'released');
  assert.equal(s.snapshot(3).available.cup, 2);
});

test('expired holds return their units when a shopper reads stock', () => {
  const s = createStore({ cup: 1 });
  s.reserve('a', { cup: 1 }, 2, 0);
  const { available, reservations } = s.snapshot(3);
  assert.equal(available.cup, 1);
  assert.equal(reservations.a, 'expired');
  assert.equal(s.reserve('bad', { cup: -1 }, 7, 4), 'invalid');
});
