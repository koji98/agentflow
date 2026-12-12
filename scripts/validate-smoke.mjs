import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertProjectReview } from "./assert-project-review.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const jsonMode = process.argv.includes("--json");
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const commandTimeoutMs = 30 * 60 * 1000;
const builtCliRelativePath = "dist/cli/index.js";
const fixtureGraphRelativePath = "tests/graph/fixtures/repeat.graph.json";
const fixtureGraphId = "repeat-graph";
const builtCliFixtureCommands = ["validate", "validate --show-compiled", "validate --output-dir", "validate --diagram-output"];
const builtCliRunHarnessAdapters = ["codex-cli", "cursor-cli"];
const builtCliRunWorkspaceBackends = ["inplace", "worktree"];

export const canonicalDocs = [
  "README.md",
  "docs/README.md",
  "docs/product/README.md",
  "docs/product/scope.md",
  "docs/product/operations.md",
  "docs/product/evals.md",
  "docs/product/managed-patterns.md",
  "docs/product/plugins.md",
  "docs/product/patterns/README.md",
  "docs/product/patterns/deep-research.md",
  "docs/product/patterns/deep-work.md",
  "docs/product/patterns/work-list.md",
  "docs/technical/README.md",
  "docs/technical/architecture.md",
  "docs/technical/runtime-lifecycle.md",
  "docs/technical/context-and-artifacts.md",
  "docs/technical/runtime-tooling.md",
  "docs/technical/codex-permissions.md",
  "docs/technical/outcome-verification.md",
  "docs/technical/node-workspace-snapshots.md",
  "docs/technical/prompt-surfaces.md",
  "docs/technical/prompt-cruft-rubric.md",
  "docs/examples/README.md"
];

export const commandChecks = [
  { name: "typecheck", script: "typecheck" },
  { name: "build", script: "build" },
  { name: "skill pack", script: "validate:skills" }
];

export const builtCliSmokeContract = {
  builtCliRelativePath,
  fixtureGraphRelativePath,
  fixtureGraphId,
  fixtureCommands: builtCliFixtureCommands,
  runHarnessAdapters: builtCliRunHarnessAdapters,
  runWorkspaceBackends: builtCliRunWorkspaceBackends
};

export const smokeResidualRisks = [
  "full unit and runtime test suites are not part of validate:smoke",
  "measured coverage floors are not part of validate:smoke",
  "manual run-artifact inspection is not part of validate:smoke",
  "real Codex or Cursor installs are not exercised by validate:smoke",
  "abrupt packaged-CLI death or host restart recovery beyond the deterministic suite remains unproven"
];

function stripAnsi(text) {
  return text.replace(/\u001B\[[0-9;]*m/g, "");
}

function summarizeOutput(output) {
  const lines = stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return "no output";
  }

  const excerpt = lines.slice(-8).join(" | ");
  return excerpt.length <= 600 ? excerpt : `...${excerpt.slice(-597)}`;
}

async function fileExists(relativePath) {
  try {
    await access(resolve(rootDir, relativePath), constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(absolutePath) {
  try {
    await access(absolutePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function runCommand(command, args, displayName, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? rootDir,
    encoding: "utf8",
    env: { ...process.env, CI: process.env.CI ?? "1", ...(options.env ?? {}) },
    maxBuffer: 10 * 1024 * 1024,
    timeout: commandTimeoutMs
  });

  const output = [result.stdout, result.stderr].filter(Boolean).join("\n");

  if (result.error) {
    return {
      passed: false,
      reason: `${displayName} failed to start: ${result.error.message}`,
      stdout: result.stdout ?? ""
    };
  }

  if (result.signal) {
    return {
      passed: false,
      reason: `${displayName} terminated with signal ${result.signal}: ${summarizeOutput(output)}`,
      stdout: result.stdout ?? ""
    };
  }

  if (result.status !== 0) {
    return {
      passed: false,
      reason: `${displayName} failed with exit code ${result.status}: ${summarizeOutput(output)}`,
      stdout: result.stdout ?? ""
    };
  }

  return {
    passed: true,
    reason: `${displayName} passed.`,
    stdout: result.stdout ?? ""
  };
}

function runNpmScript(scriptName) {
  return runCommand(npmCommand, ["run", scriptName], scriptName);
}

function ensureCommandPassed(command, args, displayName, options = {}) {
  const result = runCommand(command, args, displayName, options);

  if (!result.passed) {
    throw new Error(result.reason);
  }
}

function parseJsonOutput(commandName, stdout) {
  const trimmed = stripAnsi(stdout).trim();

  if (trimmed.length === 0) {
    throw new Error(`${commandName} returned no JSON output.`);
  }

  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `${commandName} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function expectRecord(value, fieldName) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object.`);
  }

  return value;
}

function expectNumber(value, fieldName) {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`${fieldName} must be a number.`);
  }

  return value;
}

function expectString(value, fieldName) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }

  return value;
}

async function initializeGitRepo(repoDir) {
  ensureCommandPassed("git", ["init"], "validate:smoke git init", {
    cwd: repoDir
  });
  ensureCommandPassed("git", ["config", "user.email", "agentflow@example.com"], "validate:smoke git config email", {
    cwd: repoDir
  });
  ensureCommandPassed("git", ["config", "user.name", "Agentflow Validate Smoke"], "validate:smoke git config name", {
    cwd: repoDir
  });
  await writeFile(join(repoDir, "README.md"), "seed\n");
  ensureCommandPassed("git", ["add", "README.md"], "validate:smoke git add", {
    cwd: repoDir
  });
  ensureCommandPassed("git", ["commit", "-m", "init"], "validate:smoke git commit", {
    cwd: repoDir
  });
}

async function createMockCodexBinary(tempRoot) {
  const binaryPath = join(tempRoot, "mock-codex.mjs");
  const source = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

function runAf(args, input) {
  return spawnSync("af", args, {
    input,
    encoding: "utf8",
    env: process.env,
    maxBuffer: 1024 * 1024
  });
}

function markAgentflowRuntimeReady() {
  if (!process.env.AGENTFLOW_RUNTIME_METADATA) return;

  const orient = runAf(["orient"]);
  if (orient.status !== 0) return;

  const added = runAf([
    "milestone",
    "add",
    "--title",
    "Run smoke harness",
    "--goal",
    "Return a passing deterministic harness result."
  ]);
  if (added.status !== 0) return;

  let milestoneId = "m1";
  try {
    milestoneId = JSON.parse(added.stdout).milestone.id ?? milestoneId;
  } catch {
    // m1 is the first id for a fresh execution.
  }

  runAf([
    "milestone",
    "log",
    milestoneId,
    "--kind",
    "validation",
    "--command",
    "validate-smoke mock harness",
    "--result",
    "pass",
    "--summary",
    "Mock harness returned the deterministic smoke verdict."
  ]);
  runAf([
    "milestone",
    "complete",
    milestoneId,
    "--evidence",
    "Mock harness completed the smoke node and produced a passing verdict."
  ]);
  runAf(["complete", "check"]);
}

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", () => {
  markAgentflowRuntimeReady();

  const args = process.argv.slice(2);
  const outputIndex = args.findIndex((arg) => arg === "--output-last-message");
  const lastMessagePath = outputIndex >= 0 ? args[outputIndex + 1] : undefined;

  if (lastMessagePath) {
    writeFileSync(lastMessagePath, renderResponse());
  }

  process.stdout.write(renderResponse());
});

function renderDeliveryCuration() {
  const sourcePath = process.env.AGENTFLOW_CONTEXT_PACKET;
  if (!sourcePath) {
    throw new Error("AGENTFLOW_CONTEXT_PACKET is required for delivery curation.");
  }
  const source = JSON.parse(readFileSync(sourcePath, "utf8"));
  const bullet = (items, empty) => items.length > 0 ? items.map((item) => "- " + item) : ["- " + empty];
  const artifacts = source.final_declared_artifacts.length > 0
    ? source.final_declared_artifacts.map((artifact) => "- \\\`" + artifact.id + "\\\`: [" + artifact.declared_path + "](" + artifact.relative_path + ")")
    : ["- No final declared artifacts were captured."];
  const validation = [
    ...source.validation.milestone_validation_logs.map((log) => "- \\\`" + log.milestone_id + "\\\`: " + (log.command ? "\\\`" + log.command + "\\\` " : "") + (log.result || "recorded") + " - " + log.summary),
    ...source.validation.outcome_verifications.map((entry) => "- \\\`" + entry.node + "\\\`: " + (entry.passed ? "pass" : "fail") + " - " + entry.summary)
  ];
  const learningRows = source.workspace_improvements.length > 0
    ? source.workspace_improvements.map((entry) => "| " + entry.area + " | " + entry.recommendation + " | " + entry.evidence + " | " + entry.priority + " | " + entry.confidence + " | " + entry.done_when + " |")
    : ["| none | No action. | source packet | low | medium | No action required. |"];
  return [
    "\`\`\`review-brief",
    "# Review Brief",
    "## Outcome",
    "Run \\\`" + source.run.run_id + "\\\` ended with status \\\`" + source.run.status + "\\\`.",
    "## Reviewer Decision",
    source.failures.active.length > 0 ? "Do not approve until active failures are resolved." : "Review changed files, final artifacts, and validation evidence.",
    "## What To Inspect First",
    "- [Change map](" + source.evidence_links.change_map + ")",
    "- [Validation ledger](" + source.evidence_links.validation_ledger + ")",
    "## Success Contract",
    source.intent.goal,
    "## Changed Files",
    "- [Change map](" + source.evidence_links.change_map + ")",
    "## Final Declared Artifacts",
    ...artifacts,
    "## Validation Evidence",
    ...(validation.length > 0 ? validation : ["- [Validation ledger](" + source.evidence_links.validation_ledger + ")"]),
    "## Active Failures And Risks",
    ...bullet(source.failures.active.map((failure) => "\\\`" + failure.node + "\\\`: " + failure.summary), "No active failures remain."),
    "## Recovered Issues",
    ...bullet(source.failures.recovered.map((failure) => "\\\`" + failure.node + "\\\`: " + failure.summary), "No recovered issues were recorded."),
    "## Historical Attempts",
    ...bullet(source.failures.historical.map((failure) => "\\\`" + failure.node + "\\\`: " + failure.summary), "No historical attempts require reviewer action."),
    "## Supervisor And Human Interventions",
    ...bullet(source.interventions.map((intervention) => "\\\`" + intervention.action + "\\\`: " + intervention.reason), "No supervisor or human interventions were recorded."),
    "## Supporting Evidence",
    "- [Run learnings](02-run-learnings.md)",
    "- [Audit index](03-audit-index.md)",
    "\`\`\`",
    "\`\`\`run-learnings",
    "# Run Learnings",
    "## Where Agents Struggled",
    "- See the review brief for failure and recovery details.",
    "## Workspace Improvements",
    "| Area | Recommendation | Evidence | Priority | Confidence | Done When |",
    "| --- | --- | --- | --- | --- | --- |",
    ...learningRows,
    "## Graph Prompt And Support Improvements",
    "- No changes identified.",
    "## Plugin Skill And Eval Opportunities",
    "- No changes identified.",
    "## What Worked",
    "- Runtime produced deterministic evidence for the delivery curator.",
    "## Evidence Links",
    "- [Milestones](" + source.evidence_links.milestones + ")",
    "- [Validation ledger](" + source.evidence_links.validation_ledger + ")",
    "\`\`\`"
  ].join("\\n") + "\\n";
}

function renderResponse() {
  if (stdin.includes("Agentflow delivery curator")) {
    return renderDeliveryCuration();
  }
  return JSON.stringify({ passed: true, summary: "codex smoke ok", findings: [], coverage: Object.keys(JSON.parse(stdin.match(/^Project requirements: (.+)$/mu)?.[1] ?? "{}")).map(id => ({ id, source: "S1", evidence: "Verified fixture " + id })) });
}
`;

  await writeFile(binaryPath, source);
  await chmod(binaryPath, 0o755);
  return binaryPath;
}

async function createMockCursorBinary(tempRoot) {
  const binaryPath = join(tempRoot, "mock-agent.mjs");
  const source = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

function runAf(args) {
  return spawnSync("af", args, {
    encoding: "utf8",
    env: process.env,
    maxBuffer: 1024 * 1024
  });
}

function markAgentflowRuntimeReady() {
  if (!process.env.AGENTFLOW_RUNTIME_METADATA) return;

  const orient = runAf(["orient"]);
  if (orient.status !== 0) return;

  const added = runAf([
    "milestone",
    "add",
    "--title",
    "Run smoke harness",
    "--goal",
    "Return a passing deterministic harness result."
  ]);
  if (added.status !== 0) return;

  let milestoneId = "m1";
  try {
    milestoneId = JSON.parse(added.stdout).milestone.id ?? milestoneId;
  } catch {
    // m1 is the first id for a fresh execution.
  }

  runAf([
    "milestone",
    "log",
    milestoneId,
    "--kind",
    "validation",
    "--command",
    "validate-smoke mock harness",
    "--result",
    "pass",
    "--summary",
    "Mock harness returned the deterministic smoke verdict."
  ]);
  runAf([
    "milestone",
    "complete",
    milestoneId,
    "--evidence",
    "Mock harness completed the smoke node and produced a passing verdict."
  ]);
  runAf(["complete", "check"]);
}

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", () => {
  markAgentflowRuntimeReady();

  process.stdout.write(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: renderResponse(),
    session_id: "validate-smoke"
  }));
});

function renderDeliveryCuration() {
  const sourcePath = process.env.AGENTFLOW_CONTEXT_PACKET;
  if (!sourcePath) {
    throw new Error("AGENTFLOW_CONTEXT_PACKET is required for delivery curation.");
  }
  const source = JSON.parse(readFileSync(sourcePath, "utf8"));
  const bullet = (items, empty) => items.length > 0 ? items.map((item) => "- " + item) : ["- " + empty];
  const artifacts = source.final_declared_artifacts.length > 0
    ? source.final_declared_artifacts.map((artifact) => "- \\\`" + artifact.id + "\\\`: [" + artifact.declared_path + "](" + artifact.relative_path + ")")
    : ["- No final declared artifacts were captured."];
  const validation = [
    ...source.validation.milestone_validation_logs.map((log) => "- \\\`" + log.milestone_id + "\\\`: " + (log.command ? "\\\`" + log.command + "\\\` " : "") + (log.result || "recorded") + " - " + log.summary),
    ...source.validation.outcome_verifications.map((entry) => "- \\\`" + entry.node + "\\\`: " + (entry.passed ? "pass" : "fail") + " - " + entry.summary)
  ];
  const learningRows = source.workspace_improvements.length > 0
    ? source.workspace_improvements.map((entry) => "| " + entry.area + " | " + entry.recommendation + " | " + entry.evidence + " | " + entry.priority + " | " + entry.confidence + " | " + entry.done_when + " |")
    : ["| none | No action. | source packet | low | medium | No action required. |"];
  return [
    "\`\`\`review-brief",
    "# Review Brief",
    "## Outcome",
    "Run \\\`" + source.run.run_id + "\\\` ended with status \\\`" + source.run.status + "\\\`.",
    "## Reviewer Decision",
    source.failures.active.length > 0 ? "Do not approve until active failures are resolved." : "Review changed files, final artifacts, and validation evidence.",
    "## What To Inspect First",
    "- [Change map](" + source.evidence_links.change_map + ")",
    "- [Validation ledger](" + source.evidence_links.validation_ledger + ")",
    "## Success Contract",
    source.intent.goal,
    "## Changed Files",
    "- [Change map](" + source.evidence_links.change_map + ")",
    "## Final Declared Artifacts",
    ...artifacts,
    "## Validation Evidence",
    ...(validation.length > 0 ? validation : ["- [Validation ledger](" + source.evidence_links.validation_ledger + ")"]),
    "## Active Failures And Risks",
    ...bullet(source.failures.active.map((failure) => "\\\`" + failure.node + "\\\`: " + failure.summary), "No active failures remain."),
    "## Recovered Issues",
    ...bullet(source.failures.recovered.map((failure) => "\\\`" + failure.node + "\\\`: " + failure.summary), "No recovered issues were recorded."),
    "## Historical Attempts",
    ...bullet(source.failures.historical.map((failure) => "\\\`" + failure.node + "\\\`: " + failure.summary), "No historical attempts require reviewer action."),
    "## Supervisor And Human Interventions",
    ...bullet(source.interventions.map((intervention) => "\\\`" + intervention.action + "\\\`: " + intervention.reason), "No supervisor or human interventions were recorded."),
    "## Supporting Evidence",
    "- [Run learnings](02-run-learnings.md)",
    "- [Audit index](03-audit-index.md)",
    "\`\`\`",
    "\`\`\`run-learnings",
    "# Run Learnings",
    "## Where Agents Struggled",
    "- See the review brief for failure and recovery details.",
    "## Workspace Improvements",
    "| Area | Recommendation | Evidence | Priority | Confidence | Done When |",
    "| --- | --- | --- | --- | --- | --- |",
    ...learningRows,
    "## Graph Prompt And Support Improvements",
    "- No changes identified.",
    "## Plugin Skill And Eval Opportunities",
    "- No changes identified.",
    "## What Worked",
    "- Runtime produced deterministic evidence for the delivery curator.",
    "## Evidence Links",
    "- [Milestones](" + source.evidence_links.milestones + ")",
    "- [Validation ledger](" + source.evidence_links.validation_ledger + ")",
    "\`\`\`"
  ].join("\\n") + "\\n";
}

function renderResponse() {
  const prompt = stdin || process.argv[process.argv.length - 1] || "";
  if (prompt.includes("Agentflow delivery curator")) {
    return renderDeliveryCuration();
  }
  return JSON.stringify({ passed: true, summary: "cursor smoke ok", findings: [], coverage: Object.keys(JSON.parse(prompt.match(/^Project requirements: (.+)$/mu)?.[1] ?? "{}")).map(id => ({ id, source: "S1", evidence: "Verified fixture " + id })) });
}
`;

  await writeFile(binaryPath, source);
  await chmod(binaryPath, 0o755);
  return binaryPath;
}

async function createRunSmokeFixture(harnessKind, workspaceBackend) {
  const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-validate-smoke-run-"));
  const repoDir = join(tempRoot, "repo");
  const graphPath = join(tempRoot, "agentflow.graph.json");
  const launchRoot = await realpath(tempRoot);

  await mkdir(repoDir, { recursive: true });
  await initializeGitRepo(repoDir);

  const binaryPath =
    harnessKind === "codex-cli"
      ? await createMockCodexBinary(tempRoot)
      : await createMockCursorBinary(tempRoot);

  const graphDocument = {
    version: "1",
    graph_id: `validate-smoke-${harnessKind}`,
    intent: {
      goal: `Run the built CLI smoke graph through ${harnessKind}.`,
      acceptance_criteria: [
        "The harness adapter launches successfully.",
        "The adapter returns a captured final response."
      ],
      constraints: ["Do not perform external side effects during smoke validation."]
    },
    repos: {
      main: {
        path: "./repo"
      }
    },
    defaults: {
      launch_profile: "default",
      workspace_backend: workspaceBackend
    },
    profiles: {
      default: {
        harness: harnessKind,
        model: harnessKind === "codex-cli" ? "gpt-5-codex" : "gpt-5-cursor",
        sandbox: harnessKind === "codex-cli" ? "workspace-write" : "read-only"
      },
      supervisor: {
        harness: harnessKind,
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
      steps: [
        {
          type: "agent",
          id: "smoke-agent",
          runtime: {
            repo: "main"
          },
          intent: {
            goal: `Run the ${harnessKind} smoke test.`,
            acceptance_criteria: [
              "The harness launches successfully and returns a passing smoke result.",
              "The node returns its final response for smoke validation."
            ],
            constraints: ["Do not perform external side effects."]
          }
        }
      ]
    }
  };

  await writeFile(graphPath, `${JSON.stringify(graphDocument, null, 2)}\n`);

  return {
    tempRoot,
    launchRoot,
    graphPath,
    runsRoot: join(tempRoot, ".task-runtime", "runs"),
    harnessKind,
    workspaceBackend,
    repoDir,
    env:
      harnessKind === "codex-cli"
        ? {
            AGENTFLOW_CODEX_CLI_BIN: binaryPath
          }
        : {
            AGENTFLOW_CURSOR_CLI_BIN: binaryPath
          }
  };
}

async function checkCanonicalDocs() {
  const missingDocs = (
    await Promise.all(
      canonicalDocs.map(async (relativePath) => ({
        relativePath,
        exists: await fileExists(relativePath)
      }))
    )
  )
    .filter((entry) => !entry.exists)
    .map((entry) => entry.relativePath);

  if (missingDocs.length > 0) {
    return {
      name: "canonical docs",
      passed: false,
      reason: `Missing canonical operating docs: ${missingDocs.join(", ")}`,
      details: {
        canonical_docs: canonicalDocs
      }
    };
  }

  return {
    name: "canonical docs",
    passed: true,
    reason: `All ${canonicalDocs.length} canonical operating docs are present.`,
    details: {
      canonical_docs: canonicalDocs
    }
  };
}

async function checkBuiltCliSmoke() {
  if (!(await fileExists(builtCliRelativePath))) {
    return {
      name: "built CLI smoke",
      passed: false,
      reason: `Missing built CLI at ${builtCliRelativePath}. Run the build before smoke checks.`
    };
  }

  const builtCliPath = resolve(rootDir, builtCliRelativePath);
  const fixtureGraphPath = resolve(rootDir, fixtureGraphRelativePath);
  const smokeFailures = [];
  const validateTempRoot = await mkdtemp(join(tmpdir(), "agentflow-validate-smoke-cli-"));
  const validateEnv = {
    AGENTFLOW_CODEX_CLI_BIN: await createMockCodexBinary(validateTempRoot),
    AGENTFLOW_CURSOR_CLI_BIN: await createMockCursorBinary(validateTempRoot)
  };

  const validateResult = runCommand(
    process.execPath,
    [builtCliPath, "validate", "--graph", fixtureGraphRelativePath],
    "built CLI validate",
    { env: validateEnv }
  );

  if (!validateResult.passed) {
    smokeFailures.push(validateResult.reason);
  } else {
    try {
      const payload = expectRecord(
        parseJsonOutput("built CLI validate", validateResult.stdout),
        "validate payload"
      );

      if (payload.command !== "validate") {
        throw new Error("validate payload.command must equal \"validate\".");
      }

      if (payload.status !== "passed") {
        throw new Error("validate payload.status must equal \"passed\".");
      }

      if (payload.graph_path !== fixtureGraphPath) {
        throw new Error(`validate payload.graph_path must equal ${fixtureGraphPath}.`);
      }

      const compiledSummary = expectRecord(payload.compiled_summary, "validate payload.compiled_summary");

      if (expectNumber(compiledSummary.node_count, "validate payload.compiled_summary.node_count") < 1) {
        throw new Error("validate payload.compiled_summary.node_count must be at least 1.");
      }
    } catch (error) {
      smokeFailures.push(error instanceof Error ? error.message : String(error));
    }
  }

  const showCompiledResult = runCommand(
    process.execPath,
    [builtCliPath, "validate", "--graph", fixtureGraphRelativePath, "--show-compiled"],
    "built CLI validate --show-compiled",
    { env: validateEnv }
  );

  if (!showCompiledResult.passed) {
    smokeFailures.push(showCompiledResult.reason);
  } else {
    try {
      const payload = expectRecord(
        parseJsonOutput("built CLI validate --show-compiled", showCompiledResult.stdout),
        "validate --show-compiled payload"
      );

      if (payload.command !== "validate") {
        throw new Error("validate --show-compiled payload.command must equal \"validate\".");
      }

      if (payload.status !== "passed") {
        throw new Error("validate --show-compiled payload.status must equal \"passed\".");
      }

      const compiledGraph = expectRecord(
        payload.compiled_graph,
        "validate --show-compiled payload.compiled_graph"
      );

      if (compiledGraph.graph_id !== fixtureGraphId) {
        throw new Error(
          `validate --show-compiled payload.compiled_graph.graph_id must equal ${fixtureGraphId}.`
        );
      }

      const nodes = compiledGraph.nodes;

      if (!Array.isArray(nodes) || nodes.length < 1) {
        throw new Error("validate --show-compiled payload.compiled_graph.nodes must be a non-empty array.");
      }
    } catch (error) {
      smokeFailures.push(error instanceof Error ? error.message : String(error));
    }
  }

  const outputDir = join(validateTempRoot, "validation-package");
  const outputDirResult = runCommand(
    process.execPath,
    [builtCliPath, "validate", "--graph", fixtureGraphRelativePath, "--output-dir", outputDir],
    "built CLI validate --output-dir",
    { env: validateEnv }
  );

  if (!outputDirResult.passed) {
    smokeFailures.push(outputDirResult.reason);
  } else {
    try {
      const payload = expectRecord(
        parseJsonOutput("built CLI validate --output-dir", outputDirResult.stdout),
        "validate --output-dir payload"
      );
      const exports = expectRecord(payload.exports, "validate --output-dir payload.exports");

      if (exports.output_dir !== outputDir) {
        throw new Error(`validate --output-dir payload.exports.output_dir must equal ${outputDir}.`);
      }

      const files = exports.files;
      if (!Array.isArray(files) || !files.includes(join(outputDir, "compiled-graph.mmd"))) {
        throw new Error("validate --output-dir payload.exports.files must include compiled-graph.mmd.");
      }

      if (!(await pathExists(join(outputDir, "authoring-review.json")))) {
        throw new Error("validate --output-dir must write authoring-review.json.");
      }

      if (!(await pathExists(join(outputDir, "context-analysis.json")))) {
        throw new Error("validate --output-dir must write context-analysis.json.");
      }
    } catch (error) {
      smokeFailures.push(error instanceof Error ? error.message : String(error));
    }
  }

  const diagramPath = join(validateTempRoot, "compiled-graph.mmd");
  const diagramResult = runCommand(
    process.execPath,
    [builtCliPath, "validate", "--graph", fixtureGraphRelativePath, "--diagram-output", diagramPath],
    "built CLI validate --diagram-output",
    { env: validateEnv }
  );

  if (!diagramResult.passed) {
    smokeFailures.push(diagramResult.reason);
  } else {
    try {
      const payload = expectRecord(
        parseJsonOutput("built CLI validate --diagram-output", diagramResult.stdout),
        "validate --diagram-output payload"
      );
      const exports = expectRecord(payload.exports, "validate --diagram-output payload.exports");

      if (exports.diagram_output_path !== diagramPath) {
        throw new Error(`validate --diagram-output payload.exports.diagram_output_path must equal ${diagramPath}.`);
      }

      if (!expectString(await readFile(diagramPath, "utf8"), "validate --diagram-output file").includes("flowchart TD")) {
        throw new Error("validate --diagram-output file must include Mermaid flowchart syntax.");
      }
    } catch (error) {
      smokeFailures.push(error instanceof Error ? error.message : String(error));
    }
  }

  for (const harnessKind of builtCliRunHarnessAdapters) {
    for (const workspaceBackend of builtCliRunWorkspaceBackends) {
      const fixture = await createRunSmokeFixture(harnessKind, workspaceBackend);

      try {
        const runResult = runCommand(
          process.execPath,
          [builtCliPath, "run", "--graph", fixture.graphPath],
          `built CLI run (${harnessKind}, ${workspaceBackend})`,
          {
            cwd: fixture.launchRoot,
            env: fixture.env
          }
        );

        if (!runResult.passed) {
          smokeFailures.push(runResult.reason);
          continue;
        }

        try {
          const payload = expectRecord(
            parseJsonOutput(`built CLI run (${harnessKind}, ${workspaceBackend})`, runResult.stdout),
            `run payload (${harnessKind}, ${workspaceBackend})`
          );

          if (payload.command !== "run") {
            throw new Error(`run payload.command must equal "run" for ${harnessKind}/${workspaceBackend}.`);
          }

          if (payload.status !== "passed") {
            throw new Error(`run payload.status must equal "passed" for ${harnessKind}/${workspaceBackend}.`);
          }

          if (payload.graph_path !== fixture.graphPath) {
            throw new Error(`run payload.graph_path must equal ${fixture.graphPath} for ${harnessKind}/${workspaceBackend}.`);
          }

          if (payload.runs_root !== fixture.runsRoot) {
            throw new Error(`run payload.runs_root must equal ${fixture.runsRoot} for ${harnessKind}/${workspaceBackend}.`);
          }

          if (payload.runs_root_source !== "graph-directory-default") {
            throw new Error(`run payload.runs_root_source must equal "graph-directory-default" for ${harnessKind}/${workspaceBackend}.`);
          }

          if (payload.launch?.workspace_backend !== workspaceBackend) {
            throw new Error(`run payload.launch.workspace_backend must equal ${workspaceBackend} for ${harnessKind}.`);
          }

          const runId = expectString(
            payload.run_id,
            `run payload.run_id (${harnessKind}, ${workspaceBackend})`
          );

          if (payload.run_root !== join(fixture.runsRoot, runId)) {
            throw new Error(`run payload.run_root must equal ${join(fixture.runsRoot, runId)} for ${harnessKind}/${workspaceBackend}.`);
          }

          const counts = expectRecord(
            payload.counts,
            `run payload.counts (${harnessKind}, ${workspaceBackend})`
          );

          if (expectNumber(counts.passed, `run payload.counts.passed (${harnessKind}, ${workspaceBackend})`) < 1) {
            throw new Error(`run payload.counts.passed must be at least 1 for ${harnessKind}/${workspaceBackend}.`);
          }

          const artifacts = expectRecord(
            payload.artifacts,
            `run payload.artifacts (${harnessKind}, ${workspaceBackend})`
          );
          const runFile = expectString(
            artifacts.run_file,
            `run payload.artifacts.run_file (${harnessKind}, ${workspaceBackend})`
          );
          const stateFile = expectString(
            artifacts.state_file,
            `run payload.artifacts.state_file (${harnessKind}, ${workspaceBackend})`
          );
          const summaryFile = expectString(
            artifacts.summary_file,
            `run payload.artifacts.summary_file (${harnessKind}, ${workspaceBackend})`
          );

          if (!(await pathExists(runFile))) {
            throw new Error(`run artifact file is missing for ${harnessKind}/${workspaceBackend}: ${runFile}`);
          }

          if (!(await pathExists(summaryFile))) {
            throw new Error(`run summary file is missing for ${harnessKind}/${workspaceBackend}: ${summaryFile}`);
          }

          const state = expectRecord(
            JSON.parse(await readFile(stateFile, "utf8")),
            `run state (${harnessKind}, ${workspaceBackend})`
          );

          if (state.status !== "passed") {
            throw new Error(`run state.status must equal "passed" for ${harnessKind}/${workspaceBackend}.`);
          }

          await assertProjectReview(dirname(stateFile), state);

          if (workspaceBackend === "worktree") {
            const repoWorkspaces = expectRecord(
              payload.repo_workspaces,
              `run payload.repo_workspaces (${harnessKind}, ${workspaceBackend})`
            );
            const mainWorkspace = expectRecord(
              repoWorkspaces.main,
              `run payload.repo_workspaces.main (${harnessKind}, ${workspaceBackend})`
            );
            const workspacePath = expectString(
              mainWorkspace.workspace_path,
              `run payload.repo_workspaces.main.workspace_path (${harnessKind}, ${workspaceBackend})`
            );
            const worktreeList = runCommand(
              "git",
              ["worktree", "list", "--porcelain"],
              `git worktree list (${harnessKind}, ${workspaceBackend})`,
              {
                cwd: fixture.repoDir
              }
            );

            if (!worktreeList.passed) {
              throw new Error(worktreeList.reason);
            }

            if (await pathExists(workspacePath)) {
              throw new Error(`worktree workspace path was not cleaned up for ${harnessKind}/${workspaceBackend}: ${workspacePath}`);
            }

            if (worktreeList.stdout.includes(workspacePath)) {
              throw new Error(`git worktree list still referenced ${workspacePath} for ${harnessKind}/${workspaceBackend}.`);
            }
          }
        } catch (error) {
          smokeFailures.push(error instanceof Error ? error.message : String(error));
        }
      } finally {
        await rm(fixture.tempRoot, { recursive: true, force: true });
      }
    }
  }

  await rm(validateTempRoot, { recursive: true, force: true });

  if (smokeFailures.length > 0) {
    return {
      name: "built CLI smoke",
      passed: false,
      reason: `Built CLI smoke failed for ${fixtureGraphRelativePath}: ${smokeFailures.join("; ")}`,
      details: {
        built_cli: builtCliRelativePath,
        fixture_graph: fixtureGraphRelativePath,
        commands_run: [
          `node ${builtCliRelativePath} validate --graph ${fixtureGraphRelativePath}`,
          `node ${builtCliRelativePath} validate --graph ${fixtureGraphRelativePath} --show-compiled`,
          `node ${builtCliRelativePath} validate --graph ${fixtureGraphRelativePath} --output-dir <validation package>`,
          `node ${builtCliRelativePath} validate --graph ${fixtureGraphRelativePath} --diagram-output <compiled graph Mermaid>`,
          ...builtCliRunHarnessAdapters.flatMap((harnessKind) =>
            builtCliRunWorkspaceBackends.map((workspaceBackend) =>
              `node ${builtCliRelativePath} run --graph <temporary ${harnessKind} ${workspaceBackend} smoke fixture>`
            )
          )
        ]
      }
    };
  }

  return {
    name: "built CLI smoke",
    passed: true,
    reason:
      `Built CLI ${builtCliFixtureCommands.join(", ")} commands passed against ${fixtureGraphRelativePath}, ` +
      `and built CLI run passed through ${builtCliRunHarnessAdapters.join(" and ")} smoke fixtures across ${builtCliRunWorkspaceBackends.join(" and ")} workspace backends.`,
    details: {
        built_cli: builtCliRelativePath,
        fixture_graph: fixtureGraphRelativePath,
        commands_run: [
          `node ${builtCliRelativePath} validate --graph ${fixtureGraphRelativePath}`,
          `node ${builtCliRelativePath} validate --graph ${fixtureGraphRelativePath} --show-compiled`,
          `node ${builtCliRelativePath} validate --graph ${fixtureGraphRelativePath} --output-dir <validation package>`,
          `node ${builtCliRelativePath} validate --graph ${fixtureGraphRelativePath} --diagram-output <compiled graph Mermaid>`,
          ...builtCliRunHarnessAdapters.flatMap((harnessKind) =>
            builtCliRunWorkspaceBackends.map((workspaceBackend) =>
              `node ${builtCliRelativePath} run --graph <temporary ${harnessKind} ${workspaceBackend} smoke fixture>`
          )
        )
      ]
    }
  };
}

async function main() {
  const checks = [];

  checks.push(await checkCanonicalDocs());

  let buildPassed = false;

  for (const { name, script } of commandChecks) {
    const result = runNpmScript(script);
    checks.push({
      name,
      ...result,
      command: `npm run ${script}`
    });

    if (script === "build") {
      buildPassed = result.passed;
    }
  }

  checks.push(
    buildPassed
      ? await checkBuiltCliSmoke()
      : {
          name: "built CLI smoke",
          passed: false,
          reason: "build failed, so the built CLI smoke checks did not run.",
          details: {
            built_cli: builtCliRelativePath
          }
        }
  );

  const passedChecks = checks.filter((check) => check.passed).length;
  const passed = checks.every((check) => check.passed);
  const score = Number((passedChecks / checks.length).toFixed(2));
  const reasons = checks.filter((check) => !check.passed).map((check) => check.reason);

  const payload = {
    passed,
    score,
    commands_run: checks.flatMap((check) => {
      const commands = [];

      if (typeof check.command === "string") {
        commands.push(check.command);
      }

      if (Array.isArray(check.details?.commands_run)) {
        commands.push(...check.details.commands_run);
      }

      return commands;
    }),
    checks: checks.map((check) => ({
      name: check.name,
      status: check.passed ? "passed" : "failed",
      reason: check.reason,
      ...(typeof check.command === "string" ? { command: check.command } : {}),
      ...(check.details ? { details: check.details } : {})
    })),
    residual_risks: smokeResidualRisks,
    reasons: reasons.length > 0 ? reasons : [`Smoke validation passed across ${checks.length} checks.`]
  };

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    const statusLabel = passed ? "PASS" : "FAIL";
    console.log(`Smoke validation ${statusLabel} (score ${score})`);

    for (const check of checks) {
      const icon = check.passed ? "[pass]" : "[fail]";
      console.log(`${icon} ${check.name}: ${check.reason}`);
    }
  }

  process.exitCode = passed ? 0 : 1;
}

const invokedScript = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;

if (invokedScript === import.meta.url) {
  await main();
}
