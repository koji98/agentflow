import { execFile, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolvePluginsForGraph } from "../../src/plugins/workflows.js";
import type { CompiledAgentNode, ResolvedTool } from "../../src/graph/compiled.js";
import { pendingOperationGuidance } from "../../src/runtime/tools/operations.js";
import { prepareAgentTools } from "../../src/runtime/tools/setup.js";
import { buildToolReceiptEvidence } from "../../src/runtime/verification/tool_receipts.js";

describe("managed operation recovery through the granted CLI", () => {
  let root: string;
  let tool: ResolvedTool;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "agentflow-managed-operation-"));
    tool = {
      callable_name: "jobs-submit", executable_path: join(root, "submit.mjs"), operation_status_path: join(root, "status.mjs"),
      config: {}, source: { kind: "plugin", alias: "jobs", tool: "submit", plugin_root: root, declared_at: "registry", declaration_path: "$.tools" }
    };
    const prelude = `#!${process.execPath}
import { appendFileSync, writeFileSync, readFileSync } from "node:fs";
const id = process.env.AGENTFLOW_TOOL_OPERATION_ID;
const target = "job-" + id;
const mode = readFileSync("mode", "utf8");
`;
    await writeFile(tool.executable_path, prelude + `
appendFileSync("submissions", id + "\\n");
writeFileSync(target, "remote-42");
// The remote service already accepted the work before the launcher died.
if (mode === "crash") process.kill(process.ppid, "SIGKILL");
else console.log(JSON.stringify({operation_id:id, handle:"remote-42", status:mode}));`);
    await writeFile(tool.operation_status_path!, prelude + `
const handle = readFileSync(target, "utf8");
appendFileSync("observations", JSON.stringify({id,handle:process.env.AGENTFLOW_TOOL_OPERATION_HANDLE,args:process.argv.slice(2)})+"\\n");
if (mode === "bad-json") console.log("oops");
else console.log(JSON.stringify({operation_id:mode === "wrong-id" ? "foreign" : id,
  handle:mode === "wrong-handle" ? "foreign" : handle,
  status:mode.startsWith("wrong") ? "completed" : mode}));`);
    await chmod(tool.executable_path, 0o755);
    await chmod(tool.operation_status_path!, 0o755);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  async function attempt(n: number, iteration = 1) {
    const dir = join(root, "attempt-" + n);
    const setup = await prepareAgentTools({
      node: { compiled_id: "node", authored_id: "node", declared_artifacts: {}, tools: [tool] } as CompiledAgentNode,
      execution_dir: dir, artifacts_root: join(dir,"artifacts"), workspace_path: root, run_root: root,
      run_id: "run", execution_id: "try-" + n, iteration_index: iteration,
    });
    const metadata = JSON.parse(await readFile(setup.env.AGENTFLOW_RUNTIME_METADATA!, "utf8"));
    return {
      bin: join(setup.bin_dir, tool.callable_name),
      invoke: (...args: string[]) => spawnSync(join(setup.bin_dir, tool.callable_name), args, { cwd: root, encoding: "utf8" }),
      pending: () => pendingOperationGuidance(metadata.runtime_dir, metadata.operation_scope, [tool]),
      receipts: () => buildToolReceiptEvidence({ runId:"run", executionId:"try-" + n, executionDir:dir, pluginTools:[tool.callable_name], claims:"" })
    };
  }
  const mode = (value: string) => writeFile(join(root, "mode"), value);
  const submitted = async () => (await readFile(join(root, "submissions"), "utf8")).trim().split("\n");
  it("recovers the exact accepted job after the wrapper is killed and scopes a fresh submission to the next iteration", async () => {
    const first = await attempt(1);
    await mode("crash");
    expect(first.invoke("start").status).not.toBe(0);
    const [id] = await submitted();
    const resumed = await attempt(2);
    expect(await resumed.pending()).toEqual([expect.stringContaining("--agentflow-observe " + id)]);
    await mode("running");
    const changed = resumed.invoke("different", "--help");
    expect(changed.status).toBe(75);
    expect(changed.stderr).toContain("requested action was not started");
    expect(await resumed.receipts()).toContain('"status":"running"');
    expect(resumed.invoke("--agentflow-observe", "foreign").status).not.toBe(0);
    await mode("completed");
    expect(resumed.invoke("--agentflow-observe", id!).status).toBe(0);
    expect(JSON.parse(resumed.invoke("start").stdout)).toMatchObject({operation_id:id, handle:"remote-42", status:"completed"});
    expect(await submitted()).toEqual([id]);
    expect(await resumed.pending()).toEqual([]);
    const observations = (await readFile(join(root,"observations"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(observations).toEqual([{id,args:[]},{id,handle:"remote-42",args:[]}]);
    expect((await attempt(3,2)).invoke("start").status).toBe(0);
    expect(new Set(await submitted()).size).toBe(2);
  });
  it("rejects malformed and foreign observations and reports a confirmed failed external job", async () => {
    await mode("running");
    const first = await attempt(1);
    const args = ["--token","sensitive"];
    expect(first.invoke(...args).status).toBe(75);
    const [id] = await submitted();
    const resumed = await attempt(2);
    for (const bad of ["wrong-handle","wrong-id","bad-json"]) {
      await mode(bad);
      const result = resumed.invoke(...args);
      expect(result.status).toBe(75);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Missing a valid observation");
    }
    await mode("failed");
    const result = resumed.invoke(...args);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({operation_id:id,status:"failed"});
    expect(await resumed.pending()).toEqual([]);
    expect(await submitted()).toEqual([id]);
    expect(await readFile(join(root, "attempt-2/human-debug/tools/index.jsonl"), "utf8")).not.toContain("sensitive");
  });
  it.each([["completed", 0], ["failed", 1]] as const)("replays the committed %s receipt with the observer offline", async (state, code) => {
    const first = await attempt(1);
    await mode("running");
    first.invoke("export");
    const [id] = await submitted();
    await mode(state);
    const settled = first.invoke("--agentflow-observe", id!);
    expect(settled.status).toBe(code);
    const observed = await readFile(join(root, "observations"), "utf8");
    await mode("running");
    expect(first.invoke("different-job").status).toBe(75);
    const alreadyStarted = await submitted();
    await rm(tool.operation_status_path!);
    const resumed = await attempt(2);
    for (const args of [["export"], ["--agentflow-observe", id!]]) {
      const replay = resumed.invoke(...args);
      expect(replay.status).toBe(code);
      expect(replay.stdout).toBe(settled.stdout);
    }
    expect(await submitted()).toEqual(alreadyStarted);
    expect(await readFile(join(root, "observations"), "utf8")).toBe(observed);
  });

  it("recovers a synchronous result committed before its debug receipt could be acknowledged", async () => {
    delete tool.operation_status_path;
    const first = await attempt(1);
    // Break the output sidecar after dispatch. The input and journal are writable.
    const debug = join(root, "attempt-1/human-debug/tools");
    await mkdir(join(debug, "0001-output.json"), { recursive: true });
    await mode("completed");
    expect(first.invoke("export").status).toBe(1);
    const [id] = await submitted();
    const resumed = await attempt(2);
    expect(await resumed.pending()).toEqual([expect.stringContaining("is completed")]);
    expect(resumed.invoke("different").status).toBe(75);
    const replay = resumed.invoke("export");
    expect(replay.status).toBe(0);
    expect(JSON.parse(replay.stdout).operation_id).toBe(id);
    expect(await submitted()).toEqual([id]);
    // An acknowledged ordinary synchronous command can be intentionally repeated.
    expect(resumed.invoke("export").status).toBe(0);
    expect(new Set(await submitted()).size).toBe(2);
  });

  it("allocates unique inputs for concurrent calls and cannot dispatch a second job", async () => {
    const first = await attempt(1);
    await mode("running");
    const results = await Promise.allSettled([1, 2, 3, 4].map(n =>
      promisify(execFile)(first.bin, [String(n)], { cwd: root })
    ));
    expect(results.every(result => result.status === "rejected" && result.reason.code === 75)).toBe(true);
    expect(await submitted()).toHaveLength(1);
    const records = (await readFile(join(root, "attempt-1/human-debug/tools/index.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(new Set(records.map(record => record.input_path)).size).toBe(4);
    expect(new Set(records.map(record => record.operation_id)).size).toBe(1);
  });

  it("pins both package executables and rejects a submit executable disguised as the observer", async () => {
    const plugin = join(root, "plugin");
    await mkdir(plugin);
    const graph = join(root, "graph.json");
    await writeFile(graph, JSON.stringify({ plugins: { jobs: { path: "./plugin" } } }));
    const manifest = join(plugin, "agentflow.plugin.json");
    const descriptor = { description: "Submit an export.", executable: "start", operation_status: "status" };
    await writeFile(manifest, JSON.stringify({
      schema: "agentflow.plugin/1", id: "jobs", version: "1", credentials: {}, workflows: {}, tools: { submit: descriptor }
    }));
    await writeFile(join(plugin, "start"), "#!/bin/sh\nexit 0\n", {mode:0o755});
    const statusPath = join(plugin, "status");
    await writeFile(statusPath, "#!/bin/sh\nexit 1\n", {mode:0o755});
    const resolve = () => resolvePluginsForGraph(root, graph);
    const first = await resolve();
    expect(first.diagnostics).toEqual([]);
    await writeFile(statusPath, "#!/bin/sh\nexit 2\n");
    const second = await resolve();
    expect(second.diagnostics).toEqual([]);
    expect(second.resolved_plugins[0]!.tool_digests!.submit).not.toBe(first.resolved_plugins[0]!.tool_digests!.submit);
    await rm(statusPath);
    await symlink("start", statusPath);
    expect((await resolve()).diagnostics).toEqual([expect.objectContaining({message:expect.stringContaining("separate")})]);
  });

  it("fences an opaque interrupted subprocess with either the original or different arguments", async () => {
    delete tool.operation_status_path;
    const first = await attempt(1);
    await mode("crash");
    first.invoke("start");
    const [id] = await submitted();
    const resumed = await attempt(2);
    await mode("completed");
    for (const args of [["start"],["new-arg"],["--agentflow-observe",id!]]) {
      const result = resumed.invoke(...args);
      expect(result.status).toBe(75);
      expect(result.stderr).toContain("unknown");
    }
    expect(await resumed.receipts()).toContain('"status":"unknown"');
    expect(await submitted()).toEqual([id]);
  });
});
