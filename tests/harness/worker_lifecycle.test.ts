import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createCodexCliHarness } from "../../src/runtime/harness/codex_cli.js";
import { createCursorCliHarness } from "../../src/runtime/harness/cursor_cli.js";
import { startSpawnBroker } from "../../src/runtime/harness/spawn_broker.js";
import type { AgentInvocation } from "../../src/runtime/harness/types.js";

let dir: string;
let binary: string;
let invocation: AgentInvocation;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentflow-worker-lifecycle-"));
  binary = join(dir, "worker.mjs");
  invocation = {
    promptKind: "agent", runId: "run", executionId: "worker", repoAlias: "main", repoPath: dir,
    sandbox: "workspace-write", model: "auto", nodeGoal: "Ship the report.",
    contextPacketPath: join(dir, "packet"), contextManifestPath: join(dir, "manifest"),
    contextManifest: "", outputDir: join(dir, "output"), artifacts: {}, timeoutSec: 10,
    signal: undefined, harnessConfig: { isolation: "isolated" }
  };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const thread = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const disconnect = { type: "turn.failed", error: { message: "stream disconnected before completion: connection lost" } };
const threadStarted = { type: "thread.started", thread_id: thread };
const receipt = {
  type: "item.completed",
  item: { type: "mcp_tool_call", id: "tool-1", server: "calendar", tool: "lookup", status: "completed",
    arguments: { private: "secret" }, result: { content: [] } }
};

async function codexFixture(events: unknown[], resumedEvents: unknown[] = []) {
  await writeFile(binary, `#!/usr/bin/env node
import {appendFileSync} from "node:fs";
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const args = process.argv.slice(2);
appendFileSync("calls", JSON.stringify({args, prompt, cwd: process.cwd(), home: process.env.CODEX_HOME}) + "\\n");
if (!args.includes("--json")) process.exit(2);
const events = args.includes("resume") ? ${JSON.stringify(resumedEvents)} : ${JSON.stringify(events)};
for (const event of events) console.log(JSON.stringify(event));
process.exitCode = events.some(e => e.type === "turn.failed") ? 1 : 0;
`, { mode: 0o755 });
}

async function calls() {
  const lines = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
  return lines.map(line => JSON.parse(line));
}

it("continues an interrupted native Codex thread under the same authority and carries receipts", async () => {
  await codexFixture([threadStarted, receipt, disconnect], [
    threadStarted,
    { type: "item.completed", item: { type: "agent_message", id: "answer", text: "finished" } },
    { type: "turn.completed" }
  ]);
  const result = await createCodexCliHarness({ binary }).run(invocation);
  expect(result).toMatchObject({
    status: "passed", stdout: "finished",
    metadata: { native_harness: { session_id: thread, continuations: 1 } },
    toolReceipts: { calls: [{ server: "calendar", tool: "lookup" }] }
  });
  expect(result.stderr).not.toContain("secret");
  const launches = await calls();
  expect(launches).toHaveLength(2);
  const [first, resumed] = launches;
  expect(first.home).toContain("agentflow-codex-home-");
  expect(resumed.home).toBe(first.home);
  expect(resumed.cwd).toBe(first.cwd);
  expect(resumed.args).toEqual([...first.args.slice(0, -1), "resume", thread, "-"]);
  expect(resumed.prompt).toContain("Never repeat an external action");
  expect(resumed.prompt).not.toBe(first.prompt);
});

it.each([
  ["untrusted id", [{ type: "item.completed", item: { id: "response", type: "agent_message", text: thread } }, disconnect]],
  ["thread name", [{ type: "thread.started", thread_id: "project" }, disconnect]],
  ["truncated turn with zero exit", [threadStarted, receipt]],
  ["in-flight command", [threadStarted, { type: "item.started", item: { type: "command_execution", id: "c" } }, disconnect]],
  ["in-flight tool", [threadStarted, { type: "item.started", item: { type: "mcp_tool_call", id: "t" } }, disconnect]],
  ["non-transient failure", [threadStarted, { type: "turn.failed", error: { message: "permission denied" } }]],
  ["completed turn", [threadStarted, { type: "turn.completed" }, disconnect]]
] as const)("does not continue on %s", async (_, events) => {
  await codexFixture([...events]);
  const result = await createCodexCliHarness({ binary }).run(invocation);
  expect(result.status).toBe("failed");
  expect(await calls()).toHaveLength(1);
});

it("stops on cancellation during Codex reconnect backoff", async () => {
  await codexFixture([threadStarted, disconnect]);
  const harness = createCodexCliHarness({ binary });
  const result = await harness.run({
    ...invocation,
    onStderrChunk: line => {
      if (line.includes("Resuming interrupted")) void harness.cancel("worker");
    }
  });
  expect(result.status).toBe("canceled");
  expect(await calls()).toHaveLength(1);
});

it.each([true, false])("classifies unavailable models only from the structured catalog rejection (structured %s)", async structured => {
  const rejection = {
    type: "error", status: 400,
    error: { type: "invalid_request_error", code: "model_not_found", subreason: "model_not_in_accessible_catalog" }
  };
  const message = structured ? JSON.stringify(rejection) : "model_not_found model_not_in_accessible_catalog";
  await codexFixture([threadStarted, { type: "turn.failed", error: { message } }]);
  const result = await createCodexCliHarness({ binary }).run({ ...invocation, model: "unavailable" });
  expect(result.status).toBe("failed");
  if (structured) {
    expect(result.metadata).toMatchObject({
      failure_code: "harness_configuration_unsupported", error: expect.stringContaining('cannot access model "unavailable"')
    });
  } else {
    expect(result.metadata?.failure_code).toBeUndefined();
  }
  expect(await calls()).toHaveLength(1);
});

it("limits a recurring stream disconnect to two native continuations", async () => {
  await codexFixture([threadStarted, disconnect], [threadStarted, disconnect]);
  const result = await createCodexCliHarness({ binary }).run(invocation);
  expect(result).toMatchObject({ status: "failed", metadata: { native_harness: { continuations: 2 } } });
  expect(await calls()).toHaveLength(3);
});

it("does not renew the worker wall time on reconnect", async () => {
  await codexFixture([threadStarted, disconnect]);
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const result = await createCodexCliHarness({ binary }).run({
      ...invocation,
      onStderrChunk: line => {
        // Leave less time than the first reconnect delay, independent of process startup speed.
        if (line.includes("turn.failed")) clock.mockReturnValue(start + invocation.timeoutSec * 1000 - 400);
      }
    });
    expect(result.status).toBe("failed");
    expect(await calls()).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
});

it.each([true, false])("detects a repeated native command failure only without a changed result (stuck %s)", async stuck => {
  const events = Array.from({ length: 12 }, (_, i) => ({
    type: "item.completed", item: { type: "command_execution", id: String(i), command: "test", exit_code: 1,
      aggregated_output: !stuck && i === 6 ? "new evidence" : "same failure" }
  }));
  await codexFixture([threadStarted, ...events, { type: "turn.completed" }]);
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const result = await createCodexCliHarness({ binary }).run({
      ...invocation, idleTimeoutSec: 3600, timeoutSec: 7200,
      onStderrChunk: line => {
        if (line.includes("same failure")) clock.mockReturnValue(start + 3600001);
      }
    });
    expect(result.metadata?.timed_out).toBe(stuck);
    if (stuck) expect(result.metadata?.error).toContain("12 identical command failures");
  } finally {
    clock.mockRestore();
  }
});

it("fails closed if the resumed thread changes", async () => {
  await codexFixture([threadStarted, disconnect], [{ type: "thread.started", thread_id: "other" }, { type: "turn.completed" }]);
  const result = await createCodexCliHarness({ binary }).run(invocation);
  expect(result).toMatchObject({ status: "failed", metadata: { error: expect.stringContaining("original thread") } });
  expect(await calls()).toHaveLength(2);
});

it.each([
  ["codex", createCodexCliHarness],
  ["cursor", createCursorCliHarness]
] as const)("allows a quiet %s shell command, then restores the ordinary worker idle limit", async (_, createHarness) => {
  await writeFile(binary, `#!/usr/bin/env node
const codex = process.argv.includes("--json");
if (!codex && !process.argv.includes("stream-json")) process.exit(2);
process.stdin.resume();
function shell(phase) {
  console.log(JSON.stringify(codex
    ? { type: "item." + phase, item: { id: "1", type: "command_execution" } }
    : { type: "tool_call", subtype: phase, call_id: "1", tool_call: { shellToolCall: {} } }));
}
shell("started");
setTimeout(() => {
  shell("completed");
  setInterval(() => console.error("unrelated stderr"), 50);
}, 900);
`, { mode: 0o755 });
  const result = await createHarness({ binary }).run({ ...invocation, idleTimeoutSec: 0.6, commandIdleTimeoutSec: 4, timeoutSec: 3 });
  expect(result.stderr).toContain("completed");
  expect(result).toMatchObject({ status: "failed", metadata: { timed_out: true,
    error: "Worker stalled after 0.6s without native progress or a milestone update." } });
});

it("keeps Cursor partial replies and tool data out of the final answer", async () => {
  await writeFile(binary, `#!/usr/bin/env node
console.log(JSON.stringify({type:"system", session_id:"chat-1"}));
console.log(JSON.stringify({type:"thinking", text:"private"}));
console.log(JSON.stringify({type:"tool_call", tool_call:{readToolCall:{args:{path:"private"}}}}));
console.log(JSON.stringify({type:"assistant", text:"partial"}));
console.log(JSON.stringify({type:"result", subtype:"success", result:"delivered"}));
`, { mode: 0o755 });
  const result = await createCursorCliHarness({ binary }).run(invocation);
  expect(result).toMatchObject({ status: "passed", metadata: { native_harness: { session_id: "chat-1" } },
    transcript: { last_message: "delivered" } });
  expect(JSON.stringify(result)).not.toMatch(/private|partial/);
});

it("bounds multi-hour diagnostic retention while preserving the tail and streaming live", async () => {
  await writeFile(binary, `#!/usr/bin/env node
process.stdin.resume();
process.stderr.write("start" + "x".repeat(9 * 1024 * 1024) + "end");
console.log(JSON.stringify({type: "item.completed", item: {type:"command_execution", id:"1", command:"check", exit_code:0,
  aggregated_output:"z".repeat(10000) + "passed"}}));
`, { mode: 0o755 });
  let bytes = 0;
  const result = await createCodexCliHarness({ binary }).run({
    ...invocation, onStderrChunk: text => { bytes += text.length; }
  });
  expect(bytes).toBeGreaterThan(9 * 1024 * 1024);
  expect(result.stderr?.length).toBeLessThan(8 * 1024 * 1024 + 100);
  expect(result.stderr).toMatch(/^\[omitted \d+ earlier diagnostic bytes\]/u);
  expect(result.stderr).toContain("end");
});

it("starts only the owning worker's helper and waits for it to stop", async () => {
  const runtimeDir = join(dir, "runtime");
  for (const name of ["own", "sibling"]) {
    const helper = join(runtimeDir, "helpers", name);
    await mkdir(helper, { recursive: true });
    await writeFile(join(helper, "session.json"), JSON.stringify({
      status: "starting", agent_id: name, parent_metadata_path: join(dir, name)
    }));
  }
  await writeFile(binary, `
import { appendFileSync } from "node:fs";
process.on("SIGTERM", () => { appendFileSync("started", " stopped"); process.exit(); });
appendFileSync("started", process.argv[process.argv.indexOf("--helper")+1]);
setTimeout(() => {}, 10000);
`);
  const broker = startSpawnBroker({
    ...invocation, runtimeDir,
    toolEnv: { AGENTFLOW_RUNTIME_METADATA: join(dir, "own"), AGENTFLOW_AF_RUNNER: process.execPath, AGENTFLOW_AF_CLI: binary }
  });
  try {
    await vi.waitFor(async () => expect(await readFile(join(dir, "started"), "utf8")).toBe("own"));
  } finally {
    await broker.stop();
  }
  expect(await readFile(join(dir, "started"), "utf8")).toBe("own stopped");
});
