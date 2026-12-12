import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

describe("validate:real-harness contract", () => {
  it.each(["codex-cli", "cursor-cli"])("builds a valid live eval with a required quality grade for %s", async (harness) => {
    const { writeRealEvalSuite } = await import("../../scripts/validate-real-evals.mjs");
    const { loadEvalSuite } = await import("../../src/evals/suite.js");
    const root = await mkdtemp(join(tmpdir(), "agentflow-real-eval-spec-"));
    try {
      const path = await writeRealEvalSuite(root, harness, "auto");
      const loaded = await loadEvalSuite(root, path);
      expect(loaded.diagnostics).toEqual([]);
      expect(loaded.criteria).toContainEqual(expect.objectContaining({ kind: "quality", harness, required: true, threshold: 4 }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pins the optional real-harness smoke contract and package script", async () => {
    const scriptModule = await import("../../scripts/validate-real-harness.mjs");
    const packageJson = JSON.parse(
      await readFile(new URL("../../package.json", import.meta.url), "utf8")
    ) as {
      scripts: Record<string, string>;
    };

    expect(scriptModule.realHarnessContract).toEqual({
      builtCliRelativePath: "dist/cli/index.js",
      selectionEnvVar: "AGENTFLOW_REAL_HARNESS",
      smokeGraph: {
        workspaceBackend: "inplace",
        nodeKind: "agent"
      },
      artifactChecks: [
        "run.json status",
        "state.json status",
        "summary.md status",
        "run.completed event",
        "agent_response artifact"
      ],
      scenarios: ["smoke", "supervisor-recovery", "project-recovery"],
      supportedHarnesses: [
        {
          kind: "codex-cli",
          envVar: "AGENTFLOW_CODEX_CLI_BIN",
          defaultBinary: "codex",
          modelEnvVar: "AGENTFLOW_CODEX_MODEL"
        },
        {
          kind: "cursor-cli",
          envVar: "AGENTFLOW_CURSOR_CLI_BIN",
          defaultBinary: "agent",
          modelEnvVar: "AGENTFLOW_CURSOR_MODEL"
        }
      ]
    });
    expect(packageJson.scripts["validate:real-harness"]).toBe("node scripts/validate-real-harness.mjs");
  });

  it("parses harness selection from CLI flags and environment with CLI precedence", async () => {
    const scriptModule = await import("../../scripts/validate-real-harness.mjs");

    const { parseRealHarnessOptions } = scriptModule;
    expect(parseRealHarnessOptions(["--harness", "cursor-cli"], {
      AGENTFLOW_REAL_HARNESS: "codex-cli"
    }).kinds).toEqual(["cursor-cli"]);
    expect(parseRealHarnessOptions([], {
      AGENTFLOW_REAL_HARNESS: "codex-cli,cursor-cli"
    }).kinds).toEqual(["codex-cli", "cursor-cli"]);
    expect(parseRealHarnessOptions(["--harness=all"], {})).toEqual({ kinds: ["codex-cli", "cursor-cli"], scenario: "smoke" });
    expect(parseRealHarnessOptions(["--scenario", "supervisor-recovery", "--harness", "codex-cli"], {}))
      .toEqual({ kinds: ["codex-cli"], scenario: "supervisor-recovery" });
    expect(parseRealHarnessOptions(["--scenario", "project-recovery", "--harness", "codex-cli"], {}))
      .toEqual({ kinds: ["codex-cli"], scenario: "project-recovery" });
    expect(parseRealHarnessOptions([], { AGENTFLOW_REAL_HARNESS_SCENARIO: "supervisor-recovery" }).scenario).toBe("supervisor-recovery");
    expect(() => parseRealHarnessOptions(["--harness", "unknown-cli"], {})).toThrow('Unsupported harness "unknown-cli"');
    expect(() => parseRealHarnessOptions(["--scenario", "unknown"], {})).toThrow('Unsupported scenario "unknown"');
    expect(() => parseRealHarnessOptions(["--typo"], {})).toThrow();
  });

  it("requires project repair and fresh evidence before testing the applied ledger patch", async () => {
    const { assertProjectRecovery, createRecoveryFixture, probeDeliveredLedger, realHarnessSpecs } =
      await import("../../scripts/validate-real-harness.mjs");
    const { normalizeAuthoredGraphDocument } = await import("../../src/graph/normalize.js");
    const { compileAuthoredGraph } = await import("../../src/graph/compile.js");
    const { resolveLaunchConfig } = await import("../../src/graph/profiles.js");
    const { runCompiledGraph } = await import("../../src/runtime/core/engine.js");
    const { markInvocationRuntimeReady, projectCoverage } = await import("../helpers/agentflow-runtime.js");
    const { createPassingDeliveryHarness } = await import("../helpers/delivery-curation.js");
    const { applyCommand } = await import("../../src/cli/commands/apply.js");
    const fixture = await createRecoveryFixture(realHarnessSpecs[0], "project-recovery");
    try {
      const graph = JSON.parse(await readFile(fixture.graphPath, "utf8"));
      const normalized = normalizeAuthoredGraphDocument(graph);
      expect(normalized.diagnostics).toEqual([]);
      const launch = resolveLaunchConfig(normalized.document!);
      const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes);
      expect(compilation.diagnostics).toEqual([]);
      const implementation = [
        'import { readFileSync } from "node:fs";',
        'console.log(JSON.parse(readFileSync(process.argv[2], "utf8")).reduce((a,b) => a+b, 0));'
      ].join("\n");
      const curator = createPassingDeliveryHarness();
      const run = await runCompiledGraph({
        run_root: join(fixture.runsRoot, "test"), compiled_graph: compilation.compiled_graph!,
        repo_sources: { main: fixture.repoDir },
        harnesses: { "codex-cli": {
          ...curator,
          async run(invocation) {
            if (invocation.promptKind === "delivery_curator") return curator.run(invocation);
            const cli = join(invocation.repoPath, "total.mjs");
            const ok = (last_message: string) => ({ status: "passed" as const, exitCode: 0, transcript: { last_message } });
            if (invocation.promptKind === "agent") {
              await writeFile(cli, implementation);
              await markInvocationRuntimeReady(invocation);
              return ok("Implemented signed totals.");
            }
            if (invocation.promptKind === "supervisor_evidence") return ok("{}");
            const project = invocation.executionId.startsWith("project-review-");
            const input = "node total.mjs ledger.json";
            if (project && (await readFile(cli, "utf8")).includes("console.log(15)")) {
              return ok(JSON.stringify({
                passed: false, summary: "Incorrect signed total.", repair_node: "root__deliver",
                findings: [{
                  severity: "blocker", category: "incorrect_output", evidence: "The CLI always prints 15.",
                  recommendation: "Restore signed summation.",
                  witness: { criterion: graph.intent.acceptance_criteria[0], input, expected: "10", observed: "15" }
                }]
              }));
            }
            return ok(JSON.stringify({
              passed: true, summary: "Ledger sums correctly.", findings: [], ...projectCoverage(invocation),
              ...(project ? { rechecks: [{ id: "W1", input, status: "satisfied", observed: "10", evidence: "Checked ledger." }] } : {})
            }));
          }
        } }
      });
      expect(run.outcome).toBe("passed");
      const review = run.state.supervisor.project_review!;
      assertProjectRecovery(run.events, review);
      const stale = { contract: { sources: { ...review.contract!.sources, S2: "stale" } } };
      expect(() => assertProjectRecovery(run.events, stale)).toThrow("fresh passing check");
      expect(() => assertProjectRecovery(run.events.filter(e => e.type !== "supervisor.retry_scheduled"), review))
        .toThrow("supervisor repair");
      const apply = await applyCommand.run({ "run-root": run.run_root, repo: "main", target: fixture.repoDir }, fixture.launchRoot);
      expect(apply.output).toMatchObject({ status: "passed", changed_files: ["total.mjs"] });
      await probeDeliveredLedger(fixture.repoDir);
      expect(await readFile(join(fixture.repoDir, "ledger.json"), "utf8")).toBe("[12,-5,3]\n");
      await writeFile(join(fixture.repoDir, "total.mjs"), "console.log(10)");
      await expect(probeDeliveredLedger(fixture.repoDir)).rejects.toThrow("wrong sum");
    } finally {
      await rm(fixture.tempRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it("allows the real Codex smoke model to be overridden", async () => {
    const scriptModule = await import("../../scripts/validate-real-harness.mjs");
    const codexSpec = scriptModule.realHarnessSpecs.find((spec: { kind: string }) => spec.kind === "codex-cli");

    expect(codexSpec).toBeDefined();
    expect(codexSpec.defaultModel).toBe("auto");
    expect(scriptModule.resolveHarnessModel(codexSpec, {})).toBe(codexSpec.defaultModel);
    expect(scriptModule.resolveHarnessModel(codexSpec, {
      AGENTFLOW_CODEX_MODEL: "gpt-6.2-sol"
    })).toBe("gpt-6.2-sol");
    expect(scriptModule.buildSmokeGraphDocument(codexSpec, {
      AGENTFLOW_CODEX_MODEL: "gpt-6.2-sol"
    }).profiles.default.model).toBe("gpt-6.2-sol");
    expect(scriptModule.buildSupervisorRecoveryGraphDocument(codexSpec, "http://127.0.0.1:1234/fixturelib", {
      AGENTFLOW_CODEX_MODEL: "gpt-6.2-sol"
    }).graph.steps[0].intent.goal).toContain("http://127.0.0.1:1234/fixturelib");
  });

  it("detects explicit binary overrides and skips cleanly when no binaries are available", async () => {
    const scriptModule = await import("../../scripts/validate-real-harness.mjs");
    const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-real-harness-contract-"));
    const binaryPath = join(tempRoot, "mock-codex.sh");
    const scriptPath = fileURLToPath(new URL("../../scripts/validate-real-harness.mjs", import.meta.url));
    const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
    const nodePath = process.execPath;

    try {
      await writeFile(binaryPath, "#!/bin/sh\nexit 0\n");
      await chmod(binaryPath, 0o755);

      const detection = scriptModule.inspectHarnessBinary(scriptModule.realHarnessSpecs[0], {
        AGENTFLOW_CODEX_CLI_BIN: binaryPath,
        PATH: ""
      });

      expect(detection).toEqual({
        kind: "codex-cli",
        envVar: "AGENTFLOW_CODEX_CLI_BIN",
        binary: binaryPath,
        binarySource: "env-override",
        available: true,
        detectedPath: binaryPath
      });

      const skipped = spawnSync(nodePath, [scriptPath, "--json"], {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: "",
          AGENTFLOW_REAL_HARNESS: "codex-cli,cursor-cli"
        }
      });

      expect(skipped.status).toBe(0);
      expect(JSON.parse(skipped.stdout)).toEqual({
        status: "skipped",
        attempted_harnesses: 0,
        passed_harnesses: 0,
        skipped_harnesses: 2,
        results: [
          {
            harness: "codex-cli",
            status: "skipped",
            reason:
              'codex-cli binary "codex" is unavailable. Set AGENTFLOW_CODEX_CLI_BIN or install it on PATH. The smoke would have run the built CLI against a one-node real harness graph and verified durable passed artifacts and captured agent response.',
            binary: "codex",
            binary_source: "path-default"
          },
          {
            harness: "cursor-cli",
            status: "skipped",
            reason:
              'cursor-cli binary "agent" is unavailable. Set AGENTFLOW_CURSOR_CLI_BIN or install it on PATH. The smoke would have run the built CLI against a one-node real harness graph and verified durable passed artifacts and captured agent response.',
            binary: "agent",
            binary_source: "path-default"
          }
        ],
        reasons: ["No configured real harness binaries were available, so the optional smoke did not run."]
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("formats harness failures from summary diagnostics instead of raw JSON tails", async () => {
    const scriptModule = await import("../../scripts/validate-real-harness.mjs");
    const summary = [
      "# Run Summary: run-123",
      "",
      "## Diagnostics",
      "",
      "- `real-smoke-agent`: codex auth failed",
      "- `run.completed`: Run failed: terminal_failure",
      "",
      "## Latest Executions"
    ].join("\n");

    expect(scriptModule.extractSummaryDiagnostics(summary)).toEqual([
      "`real-smoke-agent`: codex auth failed",
      "`run.completed`: Run failed: terminal_failure"
    ]);
    expect(
      scriptModule.summarizeHarnessFailure({
        harnessKind: "codex-cli",
        detectedBinaryPath: "/usr/local/bin/codex",
        message: "Run failed.",
        diagnostics: scriptModule.extractSummaryDiagnostics(summary),
        summaryFile: "/tmp/run-123/summary.md",
        runRoot: "/tmp/run-123"
      })
    ).toBe(
      "codex-cli smoke failed against /usr/local/bin/codex: Diagnostics: `real-smoke-agent`: codex auth failed | `run.completed`: Run failed: terminal_failure | summary.md: /tmp/run-123/summary.md | run_root: /tmp/run-123"
    );
  });
});
