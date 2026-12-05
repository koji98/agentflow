import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { buildToolReceiptEvidence, captureMcpReceipt } from "../../../src/runtime/verification/tool_receipts.js";

const scope = { runId: "r", executionId: "e" };
const lookup = {
  type: "mcp_tool_call",
  server: "documents",
  tool: "lookup",
  status: "completed",
  arguments: { query: "private-query" },
  result: {
    content: [{ type: "text", text: JSON.stringify({
      doc: { receipt: "aa-123", apiToken: "token-44", note: "private note" }
    }) }],
    structured_content: null
  },
  error: null
};
const request = { ...scope, executionDir: "/unused", pluginTools: [], claims: "Receipt aa-123. token-44" };

describe("attempt tool receipts", () => {
  it("corroborates exact visible claims without forwarding unrelated result data or arguments", async () => {
    const native = { ...scope, calls: [captureMcpReceipt(lookup)!], omitted: 0 };
    const match = await buildToolReceiptEvidence({ ...request, native });
    expect(match).toContain('"doc.receipt":"aa-123"');
    expect(match).not.toMatch(/apiToken|token-44|private/);
    const mismatch = await buildToolReceiptEvidence({ ...request, claims: "Receipt aa-124", native });
    expect(mismatch).toContain('"absent_from_excerpts":["doc.receipt"]');
    const partial = await buildToolReceiptEvidence({ ...request, claims: "Receipt aa-1234", native });
    expect(partial).not.toContain("doc.receipt");
    expect(mismatch).not.toContain("aa-123");
    for (const changes of [{ runId: "other" }, { executionId: "other" }]) {
      expect(await buildToolReceiptEvidence({ ...request, ...changes, native })).toBeUndefined();
    }
  });

  it("separates failures and opaque results from matches, and reports omitted calls", async () => {
    const failed = captureMcpReceipt({ ...lookup, status: "failed", error: { message: "private failure" } })!;
    const large = captureMcpReceipt({ ...lookup, result: { structured_content: { raw: "x".repeat(300000) } } })!;
    const native = { ...scope, calls: [failed, large], omitted: 11 };
    const evidence = await buildToolReceiptEvidence({ ...request, native });
    expect(evidence).toContain('"status":"failed"');
    expect(evidence).toContain('"omitted_calls":11');
    expect(evidence).not.toMatch(/private|aa-123|xxxx/);
    expect(captureMcpReceipt({ ...lookup, status: "in_progress" })).toBeUndefined();
    const result = { ...lookup.result, isError: true };
    expect(captureMcpReceipt({ ...lookup, result })?.status).toBe("failed");
  });

  it("prefers structured results and counts calls omitted at the prompt budget", async () => {
    const fields = Object.fromEntries(Array.from({ length: 9 }, (_, index) => ["field" + index, "x".repeat(79) + index]));
    const result = { ...lookup.result, structured_content: fields };
    const receipt = captureMcpReceipt({ ...lookup, result })!;
    const native = { ...scope, calls: Array.from({ length: 8 }, () => receipt), omitted: 0 };
    const text = await buildToolReceiptEvidence({ ...request, claims: Object.values(fields).join(" "), native });
    const evidence = JSON.parse(text!);
    expect(Object.keys(evidence.calls[0].matched)).toHaveLength(6);
    expect(evidence.omitted_calls).toBeGreaterThan(0);
    expect(evidence.omitted_calls + evidence.calls.length).toBe(8);
    expect(Buffer.byteLength(text!)).toBeLessThan(4200);
    expect(text).not.toContain("doc.receipt");
  });

  it("reads only the granted plugin's current attempt and refuses redirected outputs", async () => {
    const executionDir = await mkdtemp(join(tmpdir(), "tool-receipt-"));
    const dir = join(executionDir, "human-debug", "tools");
    const result = (value: string) => JSON.stringify({ exit_code: 0, stdout: JSON.stringify({ receipt: value }) });
    const path = (id: string) => join(dir, id + "-output.json");
    const record = (id: string) => ({
      kind: "plugin_tool", tool: "lookup", run_id: "r", execution_id: "e", argv: [], exit_code: 0, output_path: path(id)
    });
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(path("0001"), result("aa-123"));
      await writeFile(path("0002"), result("stale"));
      await symlink(path("0002"), path("0003"));
      const index = [
        record("0001"),
        { ...record("0002"), execution_id: "previous" },
        record("0003"),
        { ...record("0004"), tool: "ungranted" },
        { ...record("0005"), argv: ["--help"] }
      ];
      await writeFile(join(dir, "index.jsonl"), index.map(entry => JSON.stringify(entry)).join("\n") + "\ninvalid");
      const evidence = await buildToolReceiptEvidence({
        ...request, executionDir, pluginTools: ["lookup"], claims: "aa-123 stale"
      });
      expect(evidence).toContain('"receipt":"aa-123"');
      expect(evidence).not.toMatch(/stale|ungranted/);
      expect(evidence?.match(/"tool":"lookup"/g)).toHaveLength(2);
    } finally {
      await rm(executionDir, { recursive: true, force: true });
    }
  });
});
