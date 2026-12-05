import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadEvalSuite, renderGraphTemplate } from "../../src/evals/suite.js";

describe("engineering parity eval suite", () => {
  it("loads the checked-in engineering parity suite with real task scenarios", async () => {
    const loaded = await loadEvalSuite(process.cwd(), "evals/agentflow-engineering-parity");

    expect(loaded.diagnostics).toEqual([]);
    expect(loaded.suite.suite_id).toBe("agentflow-engineering-parity");
    expect(loaded.scenarios.map((scenario) => scenario.id)).toEqual([
      "cart-total-bugfix",
      "api-user-filter",
      "settings-schema-defaults",
      "duration-parser-refactor",
      "stale-docs-code-conflict",
      "frontend-tabs-reducer",
      "workflow-orchestrator-complex"
    ]);
    expect(loaded.variants.map((variant) => variant.id)).toEqual([
      "current",
      "deep-work",
      "work-list",
      "best-practice"
    ]);
    expect(loaded.criteria.map((criterion) => [criterion.id, criterion.kind])).toEqual([
      ["outcome", "outcome"],
      ["artifact", "artifact"],
      ["workspace", "workspace"],
      ["delivery", "delivery"],
      ["engineering-parity", "custom_script"]
    ]);
  });

  it("renders a single primitive agent graph from the neutral task fixture", async () => {
    const loaded = await loadEvalSuite(process.cwd(), "evals/agentflow-engineering-parity");
    const scenario = loaded.scenarios[0]!;
    const variant = loaded.variants[0]!;
    const rendered = await renderGraphTemplate({
      suite_dir: loaded.suite_dir,
      template_path: variant.graph_template_path ?? scenario.graph_template_path,
      scenario,
      variant,
      trial: {
        id: "trial-001",
        index: 1,
        root: "/tmp/trial"
      },
      environment: {
        repo: "/tmp/trial/workspace/repo"
      }
    });
    const graph = rendered.graph as {
      graph: { steps: Array<{ type: string; support: { context: Array<{ path: string }> }; intent: { goal: string } }> };
    };

    expect(rendered.diagnostics).toEqual([]);
    expect(graph.graph.steps).toHaveLength(1);
    expect(graph.graph.steps[0]!.type).toBe("agent");
    expect(graph.graph.steps[0]!.support.context[0]!.path).toBe("task.md");
    expect(graph.graph.steps[0]!.intent.goal).toContain("Read task.md");
    expect(graph.graph.steps[0]!.intent.goal).not.toMatch(/graph template|direct codex baseline|managed pattern/iu);
  });

  it("renders managed parity variants from the same neutral task fixture", async () => {
    const loaded = await loadEvalSuite(process.cwd(), "evals/agentflow-engineering-parity");
    const scenario = loaded.scenarios[0]!;
    const variants = new Map(loaded.variants.map((variant) => [variant.id, variant]));

    const deepWork = await renderGraphTemplate({
      suite_dir: loaded.suite_dir,
      template_path: variants.get("deep-work")!.graph_template_path ?? scenario.graph_template_path,
      scenario,
      variant: variants.get("deep-work")!,
      trial: {
        id: "trial-001",
        index: 1,
        root: "/tmp/trial"
      },
      environment: {
        repo: "/tmp/trial/workspace/repo"
      }
    });
    const workList = await renderGraphTemplate({
      suite_dir: loaded.suite_dir,
      template_path: variants.get("work-list")!.graph_template_path ?? scenario.graph_template_path,
      scenario,
      variant: variants.get("work-list")!,
      trial: {
        id: "trial-001",
        index: 1,
        root: "/tmp/trial"
      },
      environment: {
        repo: "/tmp/trial/workspace/repo"
      }
    });

    expect(deepWork.diagnostics).toEqual([]);
    expect(workList.diagnostics).toEqual([]);
    expect((deepWork.graph as any).graph.steps).toEqual([
      expect.objectContaining({ type: "pattern_deep_work", id: "deep_work_worker" })
    ]);
    expect((workList.graph as any).graph.steps).toEqual([
      expect.objectContaining({ type: "pattern_work_list", id: "work_list_worker" })
    ]);
    expect(JSON.stringify(deepWork.graph)).toContain("Read task.md");
    expect(JSON.stringify(workList.graph)).toContain("Read task.md");
    expect(JSON.stringify(deepWork.graph)).not.toMatch(/direct codex baseline|codex goal mode/iu);
    expect(JSON.stringify(workList.graph)).not.toMatch(/direct codex baseline|codex goal mode/iu);
  });

  it("renders the long-running best-practice scenario from its scenario graph", async () => {
    const loaded = await loadEvalSuite(process.cwd(), "evals/agentflow-engineering-parity");
    const scenario = loaded.scenarios.find((entry) => entry.id === "workflow-orchestrator-complex")!;
    const variant = loaded.variants.find((entry) => entry.id === "best-practice")!;
    const rendered = await renderGraphTemplate({
      suite_dir: loaded.suite_dir,
      template_path: variant.graph_template_path ?? scenario.graph_template_path,
      scenario,
      variant,
      trial: {
        id: "trial-001",
        index: 1,
        root: "/tmp/trial"
      },
      environment: {
        repo: "/tmp/trial/workspace/repo"
      }
    });
    const graph = rendered.graph as any;

    expect(rendered.diagnostics).toEqual([]);
    expect(graph.graph.steps.map((step: { type: string }) => step.type)).toEqual([
      "agent", "check"
    ]);
    expect(graph.supervision).toEqual(expect.objectContaining({
      max_total_interventions: 2
    }));
    expect(graph.graph.steps[0]).toEqual(expect.objectContaining({
      id: "orchestrator_delivery",
      type: "agent"
    }));
    expect(graph.profiles.default).toEqual(expect.objectContaining({
      model: "gpt-6.2-sol",
      reasoning_effort: "high"
    }));
    expect(graph.profiles.supervisor).toEqual(expect.objectContaining({
      model: "gpt-6.2-sol",
      reasoning_effort: "high"
    }));
    expect(graph.graph.steps[1]).toEqual(expect.objectContaining({
      check_kind: "deterministic",
      command: "npm", args: ["test"]
    }));
    expect(graph.graph.steps[0].artifacts).toHaveProperty("handoff");
    expect(JSON.stringify(graph)).not.toMatch(/graph template|managed pattern|direct codex baseline/iu);
  });
});

describe("engineering parity grader helpers", () => {
  async function importGrader(): Promise<Record<string, any>> {
    return await import("../../evals/agentflow-engineering-parity/graders/engineering-parity.mjs");
  }

  async function writeFixtureRepo(root: string): Promise<string> {
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, "task.md"), "Fix src.js and run npm test.\n");
    await writeFile(join(repo, "package.json"), JSON.stringify({
      type: "module",
      scripts: {
        test: "node -e \"if (!require('fs').readFileSync('src.js','utf8').includes('fixed')) process.exit(1)\""
      }
    }, null, 2));
    await writeFile(join(repo, "src.js"), "broken\n");
    return repo;
  }

  async function writeFakeCodex(root: string): Promise<string> {
    const bin = join(root, "fake-codex.mjs");
    await writeFile(bin, [
      "#!/usr/bin/env node",
      "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { dirname, join } from 'node:path';",
      "const args = process.argv.slice(2);",
      "if (args[0] === 'exec' && args[1] === '--help') { console.log('Usage: codex exec'); process.exit(0); }",
      "const cwd = args[args.indexOf('--cd') + 1];",
      "const out = args[args.indexOf('--output-last-message') + 1];",
      "writeFileSync(join(cwd, 'src.js'), 'fixed\\n');",
      "mkdirSync(dirname(out), { recursive: true });",
      "writeFileSync(out, 'Changed src.js and ran npm test successfully.');",
      "readFileSync(0, 'utf8');"
    ].join("\n"));
    await chmod(bin, 0o755);
    return bin;
  }

  it("materializes a clean direct Codex workspace and captures diff plus validation", async () => {
    const grader = await importGrader();
    const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-engineering-parity-"));
    const sourceRepo = await writeFixtureRepo(tempRoot);
    const fakeCodex = await writeFakeCodex(tempRoot);
    const result = grader.runDirectCodexBaseline({
      binary: fakeCodex,
      sourceRepo,
      outputDir: join(tempRoot, "out"),
      label: "direct-codex",
      model: "gpt-6.2-sol",
      reasoning_effort: "high",
      oracle: {
        validation_commands: ["npm test"],
        required_changed_files: ["src.js"],
        allowed_changed_globs: ["src.js"],
        forbidden_changed_globs: ["task.md"]
      }
    });

    expect(result.args).not.toContain("--goal");
    expect(result.args).toEqual(expect.arrayContaining([
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=\"high\""
    ]));
    expect(result.workspace_result.passed).toBe(true);
    expect(result.workspace_result.git.changed_files).toEqual(["src.js"]);
    expect(await readFile(join(tempRoot, "out", "direct-codex", "workspace", "task.md"), "utf8")).toContain("Fix src.js");
  });

  it("sends complete source unchanged and masks provenance in handoffs and validation output", async () => {
    const grader = await importGrader();
    const diff = '+// ' + 'x'.repeat(12000) + '\n+export const service = "agentflow";\n';
    const details = "x".repeat(4100) + " final finding";
    const packet = grader.buildPairwiseJudgePacket({
      scenarioId: "case",
      trialId: "trial-001",
      taskText: "Fix the bug.",
      agentflow: {
        passed: true,
        validation: [{ command: "npm test", stdout: "agentflow /run/worker-1/src.js", stderr: "direct-codex" }],
        git: { changed_files: ["src.js"], diff },
        checks: {},
        worker_workspace: "/run/worker-1",
        handoff: "agentflow handoff /run/worker-1/src.js " + details
      },
      direct: {
        passed: true,
        validation: [],
        git: { changed_files: ["src.js"], diff: "+return 1;\n" },
        checks: {},
        workspace: "/run/worker-2",
        handoff: "direct handoff /run/worker-2/src.js"
      }
    });

    expect(packet.judge_packet.task).toBe("Fix the bug.");
    expect(packet.judge_packet).not.toHaveProperty("quality_anchors");
    const candidate = packet.mapping.A === "agentflow" ? packet.judge_packet.candidate_a : packet.judge_packet.candidate_b;
    expect(candidate.diff).toBe(diff);
    expect(candidate.handoff).toBe("candidate handoff ./src.js " + details);
    expect(candidate.validation[0]).toMatchObject({ stdout_excerpt: "candidate ./src.js", stderr_excerpt: "candidate" });
    expect(JSON.stringify(packet.judge_packet)).not.toContain("/run/worker");
    expect(Object.values(packet.mapping).sort()).toEqual(["agentflow", "direct-codex"].sort());
  });

  it("distinguishes an empty submission from a missing diff in either judge candidate", async () => {
    const grader = await importGrader();
    const empty = { git: { changed_files: [], diff: "" }, validation: [] };
    const inputs = { scenarioId: "case", trialId: "1", taskText: "Fix it.", agentflow: empty, direct: empty };
    expect(grader.buildPairwiseJudgePacket(inputs).judge_packet.candidate_a.diff).toBe("");
    for (const arm of ["agentflow", "direct"]) {
      for (const git of [{ changed_files: [] }, { changed_files: ["src.js"], diff: "" }]) {
        expect(() => grader.buildPairwiseJudgePacket({ ...inputs, [arm]: { ...empty, git } })).toThrow(/submission diff/i);
      }
    }
  });

  it.each([
    { change: {}, accepted: true, parity: true },
    { change: { preferred: "B" }, accepted: true, parity: false },
    { change: { checks: false }, accepted: false, parity: false },
    { change: { score: 3 }, accepted: false, parity: false },
    { change: { findings: ["A required input is discarded."] }, accepted: false, parity: false },
    { change: { status: "failed" }, accepted: false, parity: false },
    { change: { ready: false }, accepted: false, parity: false },
    { change: { stateReady: false }, accepted: false, parity: false },
    { change: { curation: false }, accepted: false, parity: false },
    { change: { handoff: " " }, accepted: false, parity: false }
  ])("separates a correct delivered result from relative preference ($change)", async ({ change, accepted, parity }) => {
    const grader = await importGrader();
    const c = {
      status: "passed", ready: true, stateReady: true, curation: true, checks: true, handoff: "Ran npm test.",
      score: 4, findings: [], preferred: "tie", ...change
    };
    const result = { passed: true, validation: [{ exit_code: 0 }], handoff: "Ran npm test." };
    const verdict = grader.buildParityVerdict({
      tracePacket: {
        outcome: { status: c.status },
        delivery: { review_ready: c.stateReady, curation_verdict: { passed: c.curation },
          manifest: { graph_status: c.status, delivery_status: "passed", review_ready: c.ready } }
      },
      agentflow: { ...result, passed: c.checks, handoff: c.handoff },
      direct: { exit_code: 0, workspace_result: result },
      pairwiseJudge: { parsed: {
        preferred_candidate: c.preferred, scores: { A: c.score, B: 4 },
        blockers: { A: c.findings, B: [] }
      } },
      mapping: { A: "agentflow", B: "direct-codex" }
    });
    expect(verdict.end_state.agentflow.accepted).toBe(accepted);
    expect(verdict.end_state.direct_codex.accepted).toBe(true);
    expect(verdict.passed).toBe(parity);
  });

  it("keeps a weak direct submission distinct from an unavailable baseline with reversed labels", async () => {
    const grader = await importGrader();
    const result = { passed: true, validation: [{ exit_code: 0 }], handoff: "Validated." };
    const evaluate = (timed_out: boolean) => grader.buildParityVerdict({
      agentflow: result,
      direct: { exit_code: 0, timed_out, workspace_result: result },
      tracePacket: { outcome: { status: "passed" }, delivery: { review_ready: true, curation_verdict: { passed: true },
        manifest: { graph_status: "passed", delivery_status: "passed", review_ready: true } } },
      mapping: { A: "direct-codex", B: "agentflow" },
      pairwiseJudge: { parsed: { preferred_candidate: "B", scores: { A: 3, B: 5 }, blockers: { A: ["Missing a required result."], B: [] } } }
    });
    expect(evaluate(false)).toMatchObject({ passed: true, end_state: { agentflow: { accepted: true }, direct_codex: { accepted: false } } });
    expect(evaluate(false).end_state.direct_codex.blockers).toContain("Blind judge finding: Missing a required result.");
    expect(evaluate(true)).toMatchObject({ passed: false, blockers: ["Direct Codex did not complete successfully."] });
  });

  it("uses the complete handoff selected in delivery and verifies its digest", async () => {
    const grader = await importGrader();
    const root = await mkdtemp(join(tmpdir(), "parity-delivered-"));
    try {
      const artifact = join(root, "handoff.md"), source = join(root, "delivery-source.json");
      const handoff = "Validation detail. ".repeat(500) + "Outstanding issue in the final paragraph.";
      await writeFile(artifact, handoff);
      const record = { name: "handoff", absolute_path: artifact, sha256: createHash("sha256").update(handoff).digest("hex") };
      const manifest = { run_id: "case", evidence_files: { delivery_source: source } };
      const read = (m = manifest, runRoot = root) => grader.readDeliveredHandoff({ run_root: root, delivery: { manifest: m } }, runRoot);
      const deliver = (records: typeof record[]) => writeFile(source, JSON.stringify({
        run: { run_id: "case" }, final_declared_artifacts: records, superseded_declared_artifacts: [record]
      }));
      await deliver([]);
      expect(read()).toBe("");
      await deliver([record, record]);
      expect(() => read()).toThrow(/ambiguous/i);
      await deliver([record]);
      expect(read()).toBe(handoff);
      expect(() => read({ ...manifest, run_id: "another" })).toThrow(/run/i);
      const other = join(root, "nested");
      await mkdir(other);
      expect(() => read(manifest, other)).toThrow(/different run root/i);
      expect(() => grader.readDeliveredHandoff({ run_root: other, delivery: { manifest } }, other)).toThrow(/outside the run root/i);
      await writeFile(artifact, handoff.replace("issue", "check"));
      expect(() => read()).toThrow(/digest/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("grades the same final edits across unstaged, staged and committed submissions", async () => {
    const grader = await importGrader();
    const root = await mkdtemp(join(tmpdir(), "agentflow-parity-baseline-"));
    const sourceRepo = await writeFixtureRepo(root);
    const evidence = [];
    try {
      for (const state of ["unstaged", "staged", "committed"]) {
        const workspace = join(root, state);
        const base = grader.materializeWorkspace({ sourceRepo, destination: workspace });
        const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" });
        await writeFile(join(workspace, "src.js"), "fixed\n");
        await rename(join(workspace, "task.md"), join(workspace, "task renamed.md"));
        await mkdir(join(workspace, "new"));
        await writeFile(join(workspace, "new", "file.txt"), "new evidence\n");
        if (state !== "unstaged") git("add", "-A");
        if (state === "committed") git("commit", "-qm", "submit");
        const result = grader.gradeSubmission({
          outputDir: root, label: "candidate", sourceRepo, submission: grader.captureSubmission(workspace, base),
          oracle: {
            validation_commands: ["echo generated > validation.txt"],
            required_changed_files: ["src.js"],
            forbidden_changed_globs: ["task.md"]
          }
        });
        expect(result.passed).toBe(false);
        expect(result.checks.forbidden_changes).toEqual(["task.md"]);
        expect(result.checks.missing_required_changes).toEqual([]);
        expect(result.git.changed_files).toEqual(["new/file.txt", "src.js", "task renamed.md", "task.md"]);
        expect(result.git.diff).toContain("+new evidence");
        evidence.push(result.git.diff);
      }
      expect(new Set(evidence).size).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("validates the captured patch after workspace cleanup and rejects missing evidence", async () => {
    const grader = await importGrader();
    const root = await mkdtemp(join(tmpdir(), "agentflow-parity-capture-"));
    try {
      const sourceRepo = await writeFixtureRepo(root);
      const diff_file = join(root, "diff.patch");
      const options = {
        runRoot: root, sourceRepo, outputDir: root,
        oracle: { validation_commands: ["npm test"], required_changed_files: ["src.js"] }
      };
      const save = (main: unknown) => writeFile(join(root, "state.json"), JSON.stringify({
        workspace_change_artifacts: { main }
      }));
      await save(undefined);
      expect(() => grader.gradeAgentflowCapture(options)).toThrow(/capture/i);
      await save({ diff_file, capture_error_file: "error.txt" });
      expect(() => grader.gradeAgentflowCapture(options)).toThrow(/capture/i);
      await save({ diff_file, changed_files: ["src.js"] });
      await writeFile(diff_file, "corrupt patch");
      expect(() => grader.gradeAgentflowCapture(options)).toThrow(/apply/i);
      await writeFile(diff_file, "--- a/src.js\n+++ b/src.js\n@@ -1 +1 @@\n-broken\n+fixed\n");
      const result = grader.gradeAgentflowCapture(options);
      expect(result.passed).toBe(true);
      expect(result.git.diff).toContain("+fixed");
      expect(await readFile(join(sourceRepo, "src.js"), "utf8")).toBe("broken\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the saved verdict consistent with the run outcome and rejects an invalid judge", async () => {
    const grader = await importGrader();
    const root = await mkdtemp(join(tmpdir(), "agentflow-parity-outcome-"));
    try {
      const scenarioDir = join(root, "scenarios", "case");
      await writeFixtureRepo(scenarioDir);
      await writeFile(join(scenarioDir, "scenario.json"), JSON.stringify({ environment: { repo: "repo" } }));
      await writeFile(join(scenarioDir, "oracle.json"), JSON.stringify({ validation_commands: ["npm test"] }));
      const diff_file = join(root, "diff.patch");
      await writeFile(diff_file, "--- a/src.js\n+++ b/src.js\n@@ -1 +1 @@\n-broken\n+fixed\n");
      await writeFile(join(root, "state.json"), JSON.stringify({ workspace_change_artifacts: { main: { diff_file, changed_files: ["src.js"] } } }));
      const packet = join(root, "trace.json");
      await writeFile(packet, JSON.stringify({ run_root: root, outcome: { status: "failed" }, artifacts: [] }));
      const binary = await writeFakeCodex(root);
      const script = await readFile(binary, "utf8");
      const judge = { scores: { A: 5, B: 5 }, preferred_candidate: "tie", rationale: "Both patches fix src.js.", blockers: { A: [], B: [] } };
      const fakeJudge = (reply: unknown) => writeFile(binary, script + "\nif (args.includes('read-only')) writeFileSync(out, " + JSON.stringify(JSON.stringify(reply)) + ");");
      await fakeJudge(judge);
      const outputDir = join(root, "criteria", "parity");
      const env = {
        AGENTFLOW_EVAL_SCENARIO_ID: "case", AGENTFLOW_EVAL_TRIAL_ID: "1",
        AGENTFLOW_EVAL_OUTPUT_DIR: outputDir, AGENTFLOW_EVAL_RUN_ROOT: root,
        AGENTFLOW_EVAL_TRACE_PACKET_FILE: packet, AGENTFLOW_CODEX_CLI_BIN: binary
      };
      const taskPath = join(scenarioDir, "repo", "task.md");
      const task = await readFile(taskPath, "utf8");
      await writeFile(taskPath, "  ");
      expect(() => grader.runEngineeringParityCriterion(env, root)).toThrow(/nonempty.*task\.md/i);
      await writeFile(taskPath, task);
      const summary = grader.runEngineeringParityCriterion(env, root);
      expect(summary.passed).toBe(false);
      expect(grader.readJson(join(outputDir, "parity-verdict.json"))).toMatchObject({
        passed: false, pairwise: { passed: true }, end_state: { agentflow: { accepted: false }, direct_codex: { accepted: true } }
      });
      await fakeJudge({ ...judge, blockers: [] });
      expect(() => grader.runEngineeringParityCriterion(env, root)).toThrow(/judge unavailable/i);
      await expect(readFile(join(outputDir, "parity-verdict.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("matches simple oracle globs for forbidden test edits", async () => {
    const grader = await importGrader();

    expect(grader.globMatches("test/*.test.js", "test/cart.test.js")).toBe(true);
    expect(grader.globMatches("test/*.test.js", "src/cart.js")).toBe(false);
  });
});
