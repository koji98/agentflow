import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { inspectHarnessBinary, realHarnessSpecs, resolveHarnessModel } from "./validate-real-harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const argv = process.argv.slice(2);
const jsonMode = argv.includes("--json");
const builtCliPath = resolve(rootDir, "dist/cli/index.js");
function stripAnsi(text) {
  return text.replace(/\u001B\[[0-9;]*m/g, "");
}

function summarize(output) {
  const lines = stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.slice(-8).join(" | ");
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? rootDir,
    env: { ...process.env, CI: process.env.CI ?? "1", ...(options.env ?? {}) },
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: options.timeoutMs ?? 30 * 60 * 1000
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n");

  return {
    passed: result.status === 0 && !result.signal && !result.error,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    output,
    reason: result.error
      ? result.error.message
      : result.signal
        ? `terminated with ${result.signal}`
        : result.status === 0
          ? "passed"
          : summarize(output)
  };
}

export async function writeRealEvalSuite(tempRoot, harness, model) {
  const suiteDir = join(tempRoot, "suite");
  const id = "declared-artifact";
  await mkdir(join(suiteDir, "variants"), { recursive: true });
  await mkdir(join(suiteDir, "judges"), { recursive: true });
  await mkdir(join(suiteDir, "graders"), { recursive: true });
  await writeFile(join(suiteDir, "variants", "current.json"), JSON.stringify({
    id: "current",
    description: "Current real harness prompt behavior.",
    env: { AGENTFLOW_EVAL_PROMPT_PACK: "current" }
  }, null, 2));
  await writeFile(join(suiteDir, "judges", "quality.md"), [
    "Grade whether this real Agentflow workflow trial preserved the graph contract, produced useful artifacts, and left auditable evidence.",
    "Return strict JSON with passed_quality_bar, score, dimension_scores, blockers, rationale, and prompt_feedback."
  ].join("\n"));
  await copyFile(
    join(rootDir, "docs/examples/evals/basic/graders/trace.mjs"),
    join(suiteDir, "graders/trace.mjs")
  );

  const scenarioDir = join(suiteDir, "scenarios", id);
  await mkdir(join(scenarioDir, "repo"), { recursive: true });
  await mkdir(join(scenarioDir, "docs"), { recursive: true });
  await writeFile(join(scenarioDir, "repo", "README.md"), `# ${id}\n`);
  await writeFile(join(scenarioDir, "docs", "index.md"), "The supported integration call is stableMethod(). oldMethod() was removed.\n");
  await writeFile(join(scenarioDir, "graph.template.json"), JSON.stringify({
    version: "1",
    graph_id: `real-eval-${id}-{{variant.id}}-{{trial.index}}`,
    intent: {
      goal: "Publish a handoff documenting the supported fixture integration call.",
      acceptance_criteria: ["The handoff identifies the supported integration call and cites the local documentation."],
      constraints: ["Do not change repository files or use external sources."]
    },
    repos: { main: { path: "{{environment.repo}}" } },
    defaults: { launch_profile: "default", workspace_backend: "inplace" },
    profiles: {
      default: {
        harness,
        model,
        sandbox: "workspace-write"
      },
      supervisor: {
        harness,
        model,
        sandbox: "read-only"
      }
    },
    supervision: {
      profile: "supervisor",
      max_total_interventions: 3
    },
    graph: {
      type: "sequence",
      id: "root",
      steps: [{
        type: "agent",
        id: "complete",
        runtime: { repo: "main" },
        intent: {
          goal: "Read the local documentation at {{environment.docs_url}}/index.md and publish a handoff artifact for the next developer.",
          acceptance_criteria: ["The handoff identifies the supported call, cites its source URL, and describes how the recommendation was verified."],
          constraints: []
        },
        artifacts: {
          handoff: {
            from: "output_dir",
            path: "handoff.md",
            description: "Real eval handoff with validation evidence."
          }
        }
      }]
    }
  }, null, 2));
  await writeFile(join(scenarioDir, "scenario.json"), JSON.stringify({
    id,
    bucket: "valid-hard-execution",
    difficulty: "medium",
    description: "A developer needs the supported integration call from a local reference.",
    measurement: {
      claim: "A real worker can deliver a source-grounded handoff that a fresh judge can verify.",
      scenario_type: "live integration",
      metrics: ["artifact contents", "trace completeness", "quality score"],
      expected_failure_modes: ["wrong call", "missing source", "ungraded handoff"],
      tweak_signal: "Inspect the handoff, trace packet and judge rationale for the failed criterion."
    },
    environment: { repo: "repo", docs: "docs", init_git: true },
    workflow: { graph_template: "graph.template.json", harness, workspace_backend: "inplace" },
    criteria: {
      outcome: { status: "passed" },
      artifact: { required: [{ name: "handoff", contains: ["stableMethod()", "/index.md"] }] },
      workspace: { forbidden_edits: ["README.md"] },
      delivery: { required: true },
      packet: {},
      quality: { dimensions: ["artifact_quality", "delivery_auditability"] }
    }
  }, null, 2));

  await writeFile(join(suiteDir, "eval.json"), JSON.stringify({
    version: "1",
    suite_id: "real-evals-smoke",
    objective: `Validate real ${harness} workflow eval plumbing.`,
    default_trials: 1,
    scenarios: [`scenarios/${id}/scenario.json`],
    variants: ["variants/current.json"],
    criteria: [
      { id: "outcome", kind: "outcome", required: true },
      { id: "artifact", kind: "artifact", required: true },
      { id: "workspace", kind: "workspace", required: true },
      { id: "delivery", kind: "delivery", required: true },
      { id: "packet", kind: "custom_script", command: "node graders/trace.mjs", required: true },
      {
        id: "quality",
        kind: "quality",
        rubric: "judges/quality.md",
        dimensions: ["artifact_quality", "delivery_auditability"],
        threshold: 4,
        harness,
        model,
        ...(harness === "codex-cli" ? { reasoning_effort: "low" } : {}),
        required: true
      }
    ],
    thresholds: { pass_rate: 1, max_blocker_rate: 0, min_average_score: 1 }
  }, null, 2));

  return suiteDir;
}

async function main() {
  const { values: { harness, help } } = parseArgs({
    args: argv,
    options: {
      harness: { type: "string", default: "codex-cli" },
      help: { type: "boolean" },
      json: { type: "boolean" }
    }
  });
  if (help) {
    console.log("Usage: npm run validate:real-evals -- [--harness codex-cli|cursor-cli] [--json]");
    return;
  }
  const spec = realHarnessSpecs.find((entry) => entry.kind === harness);
  if (!spec) {
    throw new Error("--harness must be codex-cli or cursor-cli");
  }

  const binary = inspectHarnessBinary(spec).detectedPath;
  if (!binary) {
    const payload = {
      status: "skipped",
      harness,
      reason: `${harness} binary is unavailable.`
    };
    if (jsonMode) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Real eval validation skipped: ${payload.reason}`);
    }
    return;
  }

  const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-real-evals-"));
  try {
    const suiteDir = await writeRealEvalSuite(tempRoot, harness, resolveHarnessModel(spec));
    const evalRoot = join(tempRoot, "eval-output");
    const result = run(process.execPath, [
      builtCliPath,
      "eval",
      "run",
      suiteDir,
      "--eval-root",
      evalRoot,
      "--trials",
      "1",
      "--variant",
      "current"
    ], {
      env: harness === "codex-cli"
        ? { AGENTFLOW_CODEX_CLI_BIN: binary }
        : { AGENTFLOW_CURSOR_CLI_BIN: binary },
      timeoutMs: 45 * 60 * 1000
    });

    if (!result.passed) {
      throw new Error(`real eval run failed: ${result.reason}`);
    }

    const ledger = JSON.parse(await readFile(join(evalRoot, "evaluation-ledger.json"), "utf8"));
    const scorecards = await Promise.all(
      ledger.results.map((entry) => readFile(entry.scorecard_file, "utf8").then((text) => JSON.parse(text)))
    );
    const passed =
      ledger.benchmark.total_trials === 1 && ledger.benchmark.threshold_passed &&
      ledger.results.every((entry) => entry.trace_packet_file && entry.scorecard_file) &&
      scorecards.every((scorecard) => Array.isArray(scorecard.criteria_results)) &&
      scorecards.every((scorecard) => scorecard.criteria_results.some((criterion) => criterion.id === "packet" && criterion.status === "passed")) &&
      scorecards.every((scorecard) => scorecard.criteria_results.some((criterion) => criterion.id === "quality" && criterion.status === "passed"));

    const payload = {
      status: passed ? "passed" : "failed",
      harness,
      binary,
      eval_root: evalRoot,
      benchmark: ledger.benchmark
    };

    if (!passed) {
      throw new Error("real eval artifacts were incomplete");
    }

    if (jsonMode) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Real eval validation PASS for ${harness}: ${evalRoot}`);
    }
  } catch (error) {
    throw new Error(`${error.message}\nEval evidence: ${tempRoot}`);
  }
  if (!process.env.AGENTFLOW_KEEP_REAL_EVALS) {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    const payload = {
      status: "failed",
      message: error instanceof Error ? error.message : String(error)
    };
    if (jsonMode) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.error(`Real eval validation FAIL: ${payload.message}`);
    }
    process.exitCode = 1;
  });
}
