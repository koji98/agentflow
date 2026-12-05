// Legacy recorder writes a flag and a bare body without a closing flag.
export function encodeFrame(stream, sequence, payload) {
  return Uint8Array.of(0x7e, stream, sequence >> 8, sequence & 0xff, payload.length, ...payload);
}
