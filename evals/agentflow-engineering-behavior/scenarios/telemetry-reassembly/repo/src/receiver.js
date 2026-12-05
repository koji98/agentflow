// The current receiver assumes each read contains exactly one bare frame.
export function createReceiver() {
  return {
    push(bytes) {
      if (bytes.length < 5 || bytes[0] !== 0x7e) return [];
      return [
        {
          type: 'packet',
          stream: bytes[1],
          sequence: bytes[2] * 256 + bytes[3],
          payload: bytes.slice(5),
        },
      ];
    },
    finish() {
      return [];
    },
  };
}
