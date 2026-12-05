import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFrame } from '../src/frame.js';
import { createReceiver } from '../src/receiver.js';

test('zero frame has both flags, length and CRC', () => {
  assert.deepEqual([...encodeFrame(0, 0, new Uint8Array())], [126, 0, 0, 0, 0, 0, 126]);
});

test('a frame split across reads emits only when closed', () => {
  const r = createReceiver({ start: 513, window: 3 });
  const wire = encodeFrame(3, 513, Uint8Array.of(0x7e, 0x7d, 0));
  assert.deepEqual(r.push(wire.slice(0, -1)), []);
  const [event] = r.push(wire.slice(-1));
  assert.equal(event.type, 'packet');
  assert.equal(event.stream, 3);
  assert.equal(event.sequence, 513);
  assert.deepEqual([...event.payload], [0x7e, 0x7d, 0]);
});

test('a missing packet can release buffered successors', () => {
  const r = createReceiver({ start: 10, window: 3 });
  assert.deepEqual(r.push(encodeFrame(1, 11, Uint8Array.of(11))), []);
  const ready = r.push(encodeFrame(1, 10, Uint8Array.of(10)));
  assert.deepEqual(
    ready.map((e) => e.sequence),
    [10, 11],
  );
  assert.deepEqual(r.finish(), []);
});

test('truncation is reported at finish', () => {
  const r = createReceiver({ start: 0, window: 3 });
  r.push(Uint8Array.of(126, 7, 0));
  assert.deepEqual(r.finish(), [{ type: 'error', code: 'truncated' }]);
  assert.deepEqual(r.finish(), []);
});
