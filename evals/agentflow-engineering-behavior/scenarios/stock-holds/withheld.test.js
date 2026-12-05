import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/store.js';

test('expiry runs before settlement and new checkout at the same instant', () => {
  const s = createStore({ x: 6 });
  s.reserve('a', { x: 1 }, 4, 0);
  s.reserve('b', { x: 2 }, 4, 0);
  s.reserve('c', { x: 3 }, 5, 1);
  assert.equal(s.settle('a', 'commit', 4), 'expired');
  assert.equal(s.reserve('d', { x: 3 }, 8, 4), 'held');
  assert.deepEqual({ ...s.snapshot(4).reservations }, { a:'expired', b:'expired', c:'held', d:'held' });
  assert.equal(s.reserve('c', { x: 3 }, 5, 5), 'expired');
  assert.equal(s.snapshot(5).available.x, 3);
});

test('terminal retries preserve state and require the original request', () => {
  for (const [action, state, left] of [['commit','sold',0], ['release','released',1]]) {
    const s = createStore({ x: 1, y: 2 });
    s.reserve('r', { x: 1, y: 2 }, 9, 0);
    assert.equal(s.settle('r', action, 2), state);
    assert.equal(s.settle('r', action==='commit'?'release':'commit', 10), state);
    assert.equal(s.reserve('r', { y: 2, x: 1 }, 9, 10), state);
    assert.equal(s.reserve('r', { x: 1, y: 2 }, 11, 10), 'conflict');
    assert.equal(s.reserve('r', {}, 9, 10), 'conflict');
    assert.deepEqual({ ...s.snapshot(10).available }, { x:left, y:2*left });
  }
});

test('map validation has priority over stock and rejects without allocation', () => {
  const s = createStore({ x: 0, y: 2 });
  for (const bad of [{}, {x:1,z:1}, {x:1,y:0}, {y:1.25}, {y:-4}])
    assert.equal(s.reserve('r', bad, 2, 0), 'invalid');
  assert.equal(s.reserve('r', {y:1}, 0, 0), 'invalid');
  assert.equal(s.settle('r', 'release', 0), 'missing');
  assert.equal(s.reserve('r', {y:2}, 1, 0), 'held');
});

test('caller input and snapshots cannot change reservations', () => {
  const stock={x:3}, items={x:2}, s=createStore(stock);
  stock.x=10;
  s.reserve('a',items,4,0);
  assert.equal(stock.x,10);
  assert.equal(items.x,2);
  items.x=1;
  const snapshot=s.snapshot(0);
  assert.equal(snapshot.available.x,1);
  Reflect.set(snapshot.available,'x',20);
  Reflect.set(snapshot.reservations,'a','sold');
  assert.equal(s.reserve('a',{x:2},4,0),'held');
  assert.equal(s.settle('a','release',1),'released');
  assert.equal(s.snapshot(1).available.x,3);
});

test('own product and reservation keys include inherited names', () => {
  const units={['__proto__']:1, constructor:2}, s=createStore(units);
  assert.equal(s.reserve('unknown',{toString:1},4,0),'invalid');
  assert.equal(s.reserve('__proto__',units,4,0),'held');
  const snap=s.snapshot(1);
  assert.deepEqual({...snap.available},{['__proto__']:0,constructor:0});
  assert.deepEqual({...snap.reservations},{['__proto__']:'held'});
  assert.deepEqual({...s.snapshot(5).available},units);
});
