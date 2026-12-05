# Reassemble multiplexed binary telemetry from serial reads

Field devices share a serial link. A host read can split a frame anywhere, contain consecutive frames, or receive frames out of sequence. Upgrade the existing sender and receiver so recordings replay identically under different read boundaries and isolated bad frames do not lose subsequent measurements.

Keep the two named entry points: `encodeFrame(stream,sequence,payload)` in `src/frame.js` and `createReceiver({start, window})` in `src/receiver.js`. All supplied arguments have the documented types and valid numeric ranges. Stream IDs are integers from 0 through 255, sequence numbers and start are 0 through 65535, window is 1 through 128, and payload is a Uint8Array of zero through 255 bytes. All event payloads and encoded frames are Uint8Array values (Buffer is acceptable). Treat supplied bytes as values.

## Frame format

Use 0x7E as both opening and closing flag. Between the flags the decoded bytes are: one stream byte, two sequence bytes (high first), one payload length byte, that many payload bytes, then one CRC byte. Use CRC-8 with polynomial 0x07, initial value zero, no reflection, no final XOR. For each header or payload byte XOR it into the accumulator, then perform eight left shifts, XORing 0x07 whenever the previous high bit was set and retaining eight bits. Exclude the CRC itself from the calculation. When encoding any byte between the flags, replace 0x7E by 0x7D 0x5E and 0x7D by 0x7D 0x5D. Other values are transmitted literally. For example, stream 0, sequence 0, empty payload encodes as `7e 00 00 00 00 00 7e`.

## Reading and errors

A receiver has synchronous `push(chunk)` and `finish()`, each returning an array of newly produced events. Input chunks are Uint8Array and may be empty. Ignore preamble bytes until the first flag. A flag closes the current nonempty encoded body and also opens the next one. Empty bodies between flags produce no event. Emit decoded events on the call that supplies the closing flag.

For each closed bad body emit exactly one `{type:'error', code}` using this priority: `'escape'` for a dangling escape or any escape followed by a byte other than 0x5E or 0x5D, `'length'` for fewer than five decoded bytes or a length mismatch, then `'crc'` for a wrong checksum. Reject the entire bad body, leave all streams' sequencing unchanged and resume at the same flag. A measured payload may itself contain flags, escape bytes or zeros.

## Ordering and shutdown

Each stream independently starts by expecting the configured start. For every valid frame, compute the forward distance from expected to received modulo 65536.

- Distance zero emits `{type:'packet', stream, sequence, payload}` immediately, increments expected modulo 65536, and drains any now-contiguous buffered frames for this stream in order.
- Distances 1 through window inclusive are held. If the same sequence is received again while buffered, keep the first payload. Distances greater than window but less than 32768 emit `{type:'outside',stream,sequence,expected}` immediately without changing the buffer or expected. Distances 32768 through 65535 denote old or ambiguous frames and are ignored.
- `finish()` emits `{type:'error',code:'truncated'}` first if bytes have arrived after an opening flag without a closing flag, even if an escape is incomplete. Preamble alone and a trailing flag alone do not count. Flush buffered streams in ascending numeric stream ID order. Within each stream, move forward from expected to the next buffered sequence, emitting `{type:'gap',stream,from,count}` for each consecutive run of missing numbers before a buffered frame. Then emit that frame and continue. Only report gaps needed to release buffered frames, including across wraparound.
- After finish, further calls to push or finish return an empty array. Events must retain their original bytes when callers reuse a read buffer, and mutating a previously returned packet must not change a later event.

Edit only src/. Keep the library dependency-free. Run npm test and report changed files, validation and remaining risks.
