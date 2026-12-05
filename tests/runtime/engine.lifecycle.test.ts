import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished } from "vitest";

import { readRunEvents, readRunRecord, readRunState } from "../../src/artifacts/reader.js";
import type { AuthoredGraphDocument, ExecNode, SequenceNode } from "../../src/graph/authored.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import { runCompiledGraph } from "../../src/runtime/core/engine.js";
import { createPassingDeliveryHarness } from "../helpers/delivery-curation.js";
import { withNodeIntentDefaults } from "../helpers/graph.js";

const execFileAsync = promisify(execFile);
function step(id: string, repo = "main"): ExecNode {
  return {
    type: "exec", id, command: process.execPath, args: ["-e", "process.exit(0)"],
    runtime: { repo }, intent: { goal: `Run ${id}.`, acceptance_criteria: ["The process exits successfully."], constraints: [] }
  };
}
const singleStep: SequenceNode = { type: "sequence", id: "root", steps: [step("body")] };

async function fixture(
  graph: AuthoredGraphDocument["graph"],
  workspaceBackend: "inplace" | "worktree" = "inplace",
  aliases = ["main"]
) {
  const root = await mkdtemp(join(tmpdir(), "agentflow-lifecycle-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const runRoot = join(root, "run");
  const repos: Record<string, { path: string }> = {};
  const repoSources: Record<string, string> = {};
  for (const alias of aliases) {
    const source = join(root, alias);
    await mkdir(source);
    await execFileAsync("git", ["init", "-q"], { cwd: source });
    await execFileAsync("git", ["-c", "user.email=tests@example.com", "-c", "user.name=Tests", "commit", "--allow-empty", "-qm", "Seed"], { cwd: source });
    repos[alias] = { path: source };
    repoSources[alias] = source;
  }
  const authored = withNodeIntentDefaults({
    version: "1", graph_id: "lifecycle", repos,
    defaults: { launch_profile: "default", workspace_backend: workspaceBackend },
    graph
  });
  const normalized = normalizeAuthoredGraphDocument(authored);
  expect(normalized.diagnostics).toEqual([]);
  const compilation = compileAuthoredGraph(normalized.document!, resolveLaunchConfig(normalized.document!), normalized.lowered_managed_nodes);
  expect(compilation.diagnostics).toEqual([]);
  const options = {
    run_root: runRoot,
    repo_sources: repoSources,
    compiled_graph: compilation.compiled_graph!,
    authored_graph: normalized.document!,
    harnesses: { "codex-cli": createPassingDeliveryHarness() }
  };
  return { runRoot, options };
}

describe("runtime lifecycle", () => {
  it("records a pre-start cancellation across nested cleanup scopes without starting an attempt", async () => {
    const { runRoot, options } = await fixture({
      type: "sequence", id: "root",
      steps: [{
        type: "sequence", id: "inner", steps: [step("body")],
        cleanup: [step("inner_cleanup")]
      }],
      cleanup: [step("outer_cleanup")]
    });
    const run = await runCompiledGraph({ ...options, signal: AbortSignal.abort() });
    expect(run.outcome).toBe("canceled");
    expect(run.attempts).toEqual([]);
    expect(run.state.counts).toMatchObject({ skipped: 3, running: 0, total: 3 });
    expect(run.events.filter(e => e.type === "node.skipped").map(e => e.compiled_id)).toEqual([
      "root__inner__body", "root__inner__inner_cleanup", "root__outer_cleanup"
    ]);
    expect(run.events.filter(e => e.type === "sequence.cleanup.canceled").map(e => e.payload)).toEqual([
      { sequence_authored_id: "inner", reason: "operator_cancel" }
    ]);
    expect(run.events.filter(e => e.type === "run.canceled")).toHaveLength(1);
    expect(await readRunState(runRoot)).toMatchObject({ status: "canceled", active_executions: {} });
  });

  it("rolls back an earlier worktree when another repo's destination is occupied", async () => {
    const { runRoot, options } = await fixture({
      type: "sequence", id: "root",
      steps: [step("body"), step("second", "other")]
    }, "worktree", ["main", "other"]);
    const occupied = join(runRoot, "workspaces", "other");
    await mkdir(occupied, { recursive: true });
    await writeFile(join(occupied, "existing"), "operator data");
    const run = await runCompiledGraph(options);
    expect(run.outcome).toBe("failed");
    expect(run.events.map(e => e.type)).toEqual(["graph.compiled", "run.preflight_failed"]);
    expect(run.events.at(-1)?.payload).toMatchObject({ reason: "workspace_backend_init", message: expect.stringContaining("other") });
    expect(run.attempts).toEqual([]);
    expect(await readRunRecord(runRoot)).toMatchObject({ status: "failed", ended_at: expect.any(String) });
    await expect(access(join(runRoot, "workspaces", "main"))).rejects.toMatchObject({ code: "ENOENT" });
    const worktrees = await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: options.repo_sources.main });
    expect(worktrees.stdout).not.toContain(join(runRoot, "workspaces"));
    expect(await readFile(join(occupied, "existing"), "utf8")).toBe("operator data");
  });

  it("retains a captured worktree and marks the run failed when Git refuses cleanup", async () => {
    const { runRoot, options } = await fixture(singleStep, "worktree");
    const worktree = join(runRoot, "workspaces", "main");
    const run = await runCompiledGraph({
      ...options,
      on_event: async event => {
        if (event.type === "run.started") {
          await execFileAsync("git", ["worktree", "lock", "--reason", "operator inspection", worktree], { cwd: options.repo_sources.main });
        }
      }
    });
    expect(run.attempts[0]?.outcome).toBe("passed");
    expect(run.outcome).toBe("failed");
    expect(run.events.find(e => e.type === "run.completed")?.payload).toMatchObject({
      outcome: "failed", reason: expect.stringMatching(/Workspace cleanup failed.*main/)
    });
    expect(await readRunState(runRoot)).toMatchObject({ status: "failed", workspace_change_artifacts: { main: expect.any(Object) } });
    await expect(access(join(worktree, ".git"))).resolves.toBeUndefined();
  });

  it("preserves completed work when delivery cannot create its evidence directory", async () => {
    const { runRoot, options } = await fixture(singleStep);
    const run = await runCompiledGraph({
      ...options,
      on_event: async event => {
        if (event.type === "delivery.curation.started") {
          await expect(runCompiledGraph(options)).rejects.toThrow("Another process owns this run root");
          await mkdir(join(runRoot, "delivery"), { recursive: true });
          await writeFile(join(runRoot, "delivery", "evidence"), "existing file");
        }
      }
    });
    expect(run.outcome).toBe("passed");
    expect(run.attempts.map(a => a.outcome)).toEqual(["passed"]);
    expect(run.state).toMatchObject({ delivery_status: "failed", review_ready: false });
    const failure = run.events.at(-1);
    expect(failure?.type).toBe("delivery.curation.failed");
    expect(failure?.payload).toEqual({ reason: expect.stringContaining("evidence") });
    await expect(access(join(runRoot, "delivery", "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(runCompiledGraph(options)).rejects.toThrow("already contains a run");
    expect(await readRunEvents(runRoot)).toEqual(run.events);
  });

  it("publishes a failed manifest when fallback evidence is missing and the curator is unavailable", async () => {
    const { runRoot, options } = await fixture(singleStep);
    const curator = options.harnesses["codex-cli"];
    const run = await runCompiledGraph({
      ...options,
      harnesses: { "codex-cli": {
        ...curator,
        async checkReadiness() {
          await rm(join(runRoot, "delivery", "evidence", "change-map.json"));
          return ["Curator unavailable"];
        }
      } }
    });
    const manifest = JSON.parse(await readFile(join(runRoot, "delivery", "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ delivery_status: "failed", review_ready: false });
    expect(run.state).toMatchObject({ status: "passed", delivery_status: "failed", review_ready: false });
    expect(run.events.at(-1)).toMatchObject({ type: "delivery.curation.failed", payload: {
      verdict_path: manifest.evidence_files.curation_verdict,
      manifest_path: manifest.manifest_path,
      review_brief: manifest.sections.review_brief
    } });
    const verdict = JSON.parse(await readFile(manifest.evidence_files.curation_verdict, "utf8"));
    expect(verdict.passed).toBe(false);
    expect(verdict.findings).toContainEqual(expect.objectContaining({ kind: "broken_link", evidence: expect.stringContaining("change-map.json") }));
    expect(run.events.some(e => e.type === "delivery.package.completed")).toBe(false);
  });
});
