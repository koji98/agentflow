import type { AgentInvocation } from "./types.js";

const maxWorkerLogBytes = 8 * 1024 * 1024;

// A worker can emit diagnostics for days. Stream the full log live, but retain a
// bounded tail for the attempt's final stderr artifact and verification.
export function harnessDiagnostics(invocation: AgentInvocation) {
  const chunks: Buffer[] = [];
  const limit = invocation.promptKind === "agent" ? maxWorkerLogBytes : Infinity;
  let bytes = 0;
  let omitted = 0;

  return {
    write(chunk: Buffer) {
      invocation.onStderrChunk?.(chunk.toString("utf8"));
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes <= limit * 2 && chunks.length < 4096) return;
      const joined = Buffer.concat(chunks);
      const keep = Math.min(bytes, limit);
      omitted += bytes - keep;
      bytes = keep;
      chunks.length = 0;
      chunks.push(joined.subarray(-keep));
    },
    text() {
      const buffer = Buffer.concat(chunks);
      const dropped = Math.max(0, bytes - limit);
      const total = omitted + dropped;
      const prefix = total ? `[omitted ${total} earlier diagnostic bytes]\n` : "";
      return prefix + buffer.toString("utf8", dropped);
    }
  };
}
