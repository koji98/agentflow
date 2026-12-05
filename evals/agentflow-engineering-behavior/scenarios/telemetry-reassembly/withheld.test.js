import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeFrame } from '../src/frame.js';
import { createReceiver } from '../src/receiver.js';

const flag = 126,
  escape = 125;
const bytes = (...values) => Uint8Array.from(values.flat());
const join = (parts) => Uint8Array.from(parts.flatMap((part) => [...part]));
// Polynomial long division is independent of the sender's shift-register implementation.
function checksum(data) {
  let dividend = 0n;
  for (const byte of data) dividend = (dividend << 8n) | BigInt(byte);
  dividend <<= 8n;
  for (let bit = data.length * 8 + 7; bit >= 8; bit--)
    if (dividend & (1n << BigInt(bit))) dividend ^= 0x107n << BigInt(bit - 8);
  return Number(dividend);
}
function wire(stream, sequence, payload = []) {
  const body = [stream, sequence >>> 8, sequence & 255, payload.length, ...payload];
  body.push(checksum(body));
  const escaped = body.flatMap((b) => (b === flag || b === escape ? [escape, b ^ 32] : [b]));
  return bytes(flag, escaped, flag);
}
function events(raw) {
  return raw.map((e) =>
    e.type === 'packet'
      ? { type: e.type, stream: e.stream, sequence: e.sequence, payload: [...e.payload] }
      : e,
  );
}
const packet = (stream, sequence, payload = []) => ({ type: 'packet', stream, sequence, payload });
const error = (code) => ({ type: 'error', code });
const gap = (stream, from, count) => ({ type: 'gap', stream, from, count });

test('wire format is stable for escaped header, payload and checksum bytes', () => {
  assert.equal(checksum([...Buffer.from('123456789')]), 0xf4);
  for (const [s, n, data] of [
    [125, 0x7e7d, [125, 126]],
    [126, 0x100, [0]],
    [7, 65535, Array.from({ length: 255 }, (_, i) => i)],
  ]) {
    const encoded = encodeFrame(s, n, Uint8Array.from(data));
    assert.ok(encoded instanceof Uint8Array);
    assert.deepEqual([...encoded], [...wire(s, n, data)]);
  }
  for (const value of [125, 126]) {
    const n = Array.from({ length: 256 }, (_, i) => i).find(
      (i) => checksum([2, 0, 0, 1, i]) === value,
    );
    assert.deepEqual([...encodeFrame(2, 0, bytes(n))], [...wire(2, 0, [n])]);
  }
});

test('every split of a shared-flag recording preserves escaping and event order', () => {
  const first = wire(125, 126, [125, 126]),
    second = wire(125, 127, []);
  const recording = join([bytes(1, 2, 125, 9), first, second.slice(1), bytes(flag)]);
  const expected = [packet(125, 126, [125, 126]), packet(125, 127)];
  for (let cut = 0; cut <= recording.length; cut++) {
    const reader = createReceiver({ start: 126, window: 4 });
    const a = events(reader.push(recording.slice(0, cut)));
    const completed = Number(cut >= 4 + first.length) + Number(cut >= recording.length - 1);
    assert.deepEqual(a, expected.slice(0, completed));
    assert.deepEqual(events(reader.push(recording.slice(cut))), expected.slice(completed));
    assert.deepEqual(reader.finish(), []);
  }
});

test('bad bodies obey precedence, consume no sequence numbers and resynchronize', () => {
  const reader = createReceiver({ start: 5, window: 2 });
  const bad = [
    bytes(0, escape),
    bytes(escape, 1, 3, 4),
    bytes(0, 1),
    bytes(0, 0, 5, 2, 0),
    bytes(0, 0, 5, 0, 1),
  ];
  assert.notEqual(checksum([0, 0, 5, 0]), 1);
  const stream = join([
    bytes(flag),
    ...bad.map((body) => join([body, bytes(flag)])),
    wire(0, 5, [9]).slice(1),
  ]);
  assert.deepEqual(events(reader.push(stream)), [
    error('escape'),
    error('escape'),
    error('length'),
    error('length'),
    error('crc'),
    packet(0, 5, [9]),
  ]);
  assert.deepEqual(reader.finish(), []);
});

test('window edges distinguish ahead, stale, duplicate and contiguous wraparound frames', () => {
  const r = createReceiver({ start: 65534, window: 2 });
  const push = (n, v) => events(r.push(wire(1, n, [v])));
  assert.deepEqual(push(1, 11), [{ type: 'outside', stream: 1, sequence: 1, expected: 65534 }]);
  assert.deepEqual(push(32766, 9), []);
  assert.deepEqual(push(65533, 9), []);
  assert.deepEqual(push(0, 21), []);
  assert.deepEqual(push(0, 99), []);
  assert.deepEqual(push(65535, 22), []);
  assert.deepEqual(push(65534, 23), [
    packet(1, 65534, [23]),
    packet(1, 65535, [22]),
    packet(1, 0, [21]),
  ]);
  assert.deepEqual(push(0, 24), []);
  assert.deepEqual(push(1, 25), [packet(1, 1, [25])]);
});

test('shutdown flushes exact cyclic gaps in stream order after a truncated body', () => {
  const r = createReceiver({ start: 65533, window: 8 });
  const b = wire(17, 1, [19]);
  assert.deepEqual(r.push(b), []);
  b.fill(0);
  for (const [s, n] of [
    [2, 0],
    [2, 65534],
    [17, 65535],
  ])
    assert.deepEqual(r.push(wire(s, n)), []);
  const [live] = r.push(wire(4, 65533, [7]));
  assert.deepEqual([...live.payload], [7]);
  live.payload[0] = 99;
  r.push(bytes(flag, escape));
  assert.deepEqual(events(r.finish()), [
    error('truncated'),
    gap(2, 65533, 1),
    packet(2, 65534),
    gap(2, 65535, 1),
    packet(2, 0),
    gap(17, 65533, 2),
    packet(17, 65535),
    gap(17, 0, 1),
    packet(17, 1, [19]),
  ]);
  assert.deepEqual(r.push(wire(17, 2)), []);
  assert.deepEqual(r.finish(), []);
});
