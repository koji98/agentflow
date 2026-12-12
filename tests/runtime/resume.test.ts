import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { RunWriteLock } from "../../src/artifacts/owner.js";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AuthoredGraphDocument } from "../../src/graph/authored.js";
import { executeCli } from "../../src/cli/index.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import { getHarnessCapabilities } from "../../src/graph/harness_capabilities.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import { readExecutionManifest, readRunExecutionAttempts } from "../../src/artifacts/reader.js";
import { buildAttemptEvidenceBundleFromAttempt } from "../../src/runtime/attempt_evidence.js";
import { peekNextAttemptIndexes } from "../../src/runtime/attempts.js";
import { createAuthorityRequest } from "../../src/runtime/authority.js";
import { resolveExecutionArtifactsDirectory } from "../../src/artifacts/paths.js";
import { resumeCompiledGraph, runCompiledGraph } from "../../src/runtime/core/engine.js";
import { renderHarnessPrompt, type AgentInvocation, type HarnessAdapter } from "../../src/runtime/harness/types.js";
import { createResumedRuntimeSession } from "../../src/runtime/resume.js";
import { initializeWorktreeWorkspace } from "../../src/runtime/workspace/worktree.js";
import { resumeWorkspaceFromManifest } from "../../src/runtime/workspace/resume.js";
import { markInvocationRuntimeReady, projectCoverage } from "../helpers/agentflow-runtime.js";
import { createPassingDeliveryHarness } from "../helpers/delivery-curation.js";
import { recoveryEnvelope } from "../helpers/recovery-envelope.js";
import { withNodeIntentDefaults } from "../helpers/graph.js";
const execFileAsync = promisify(execFile);
async function initGitRepo(repoDir: string): Promise<void> {
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "agentflow@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Agentflow Tests"], { cwd: repoDir });
    await writeFile(join(repoDir, "README.md"), "seed\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
}
function compileGraph(document: AuthoredGraphDocument) {
    const normalized = normalizeAuthoredGraphDocument(withNodeIntentDefaults({
        intent: {
            goal: `Resume ${document.graph_id}.`,
            acceptance_criteria: ["Resume preserves only compatible completed work."]
        },
        ...document
    }));
    expect(normalized.diagnostics).toEqual([]);
    const launch = resolveLaunchConfig(normalized.document!);
    const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes);
    expect(compilation.diagnostics).toEqual([]);
    expect(compilation.compiled_graph).toBeDefined();
    return compilation.compiled_graph!;
}

function resumeWorkListJson(): string {
    return `${JSON.stringify({
        planning_summary: "One item is enough to test work-list resume compatibility.",
        ordering_rationale: "The single item can execute immediately after freeze.",
        items: [
            {
                id: "w1",
                title: "Complete resume fixture item",
                goal: "Complete the bounded resume fixture item.",
                acceptance_criteria: ["The item result is present."],
                constraints: [],
                validation_expectations: ["The item criterion passes."],
                handoff_focus: ["Downstream nodes need the accepted item result."],
                rationale: "This item exercises item phase contract compatibility."
            }
        ]
    }, null, 2)}\n`;
}

function isWorkListItemPlanInvocation(invocation: AgentInvocation): boolean {
    return invocation.managedPrompt?.phase === "item_plan";
}

function isWorkListItemExecuteInvocation(invocation: AgentInvocation): boolean {
    return invocation.managedPrompt?.phase === "item_execute";
}

function isWorkListPlannerInvocation(invocation: AgentInvocation): boolean {
    return Boolean(invocation.artifacts && Object.prototype.hasOwnProperty.call(invocation.artifacts, "work_list_json"));
}

async function writeWorkListItemDrafts(invocation: AgentInvocation): Promise<void> {
    await writeFile(join(invocation.outputDir, "item-work-notes.md"), "# Item Work Notes\n\nWhat changed\nExecuted resume fixture item.\n\nPlan.md deviations\nNo deviations from plan.md were needed.\n\nValidation evidence\nThe fixture criterion passed.\n", "utf8");
    await writeFile(join(invocation.outputDir, "draft-item-result.json"), `${JSON.stringify({
        id: "w1",
        status: "completed",
        summary: "Completed the resume fixture item.",
        validation: {
            passed: ["The fixture criterion passed."],
            failed_then_fixed: [],
            unavailable: [],
            blocked: []
        },
        risks: [],
        downstream_implications: ["Downstream nodes can consume the work_items ledger."]
    }, null, 2)}\n`, "utf8");
}

function createWorkListResumeHarness(): HarnessAdapter {
    const deliveryHarness = createPassingDeliveryHarness("codex-cli");
    return {
        kind: "codex-cli",
        capabilities: getHarnessCapabilities("codex-cli")!,
        async run(invocation) {
            if (invocation.promptKind === "delivery_curator") {
                return deliveryHarness.run(invocation);
            }

            if (invocation.promptKind === "ai_check") {
                return {
                    status: "passed",
                    exitCode: 0,
                    transcript: {
                        last_message: [
                            "```json",
                            JSON.stringify({ passed: true, score: 1, summary: "Fixture criterion passed.", issues: [] }),
                            "```"
                        ].join("\n")
                    }
                };
            }

            if (invocation.promptKind === "outcome_verification") {
                return {
                    status: "passed",
                    exitCode: 0,
                    transcript: {
                        last_message: [
                            "```json",
                            JSON.stringify({ passed: true, summary: "Fixture verifier accepts.", findings: [], blockers: [], ...projectCoverage(invocation) }),
                            "```"
                        ].join("\n")
                    }
                };
            }

            if (isWorkListPlannerInvocation(invocation)) {
                await writeFile(join(invocation.outputDir, "work-list.json"), resumeWorkListJson(), "utf8");
            } else if (isWorkListItemPlanInvocation(invocation)) {
                await writeFile(join(invocation.outputDir, "plan.md"), [
                    "# Item Plan",
                    "",
                    "Task target",
                    "Satisfy the resume fixture item.",
                    "",
                    "Current state",
                    "The item is ready for execution.",
                    "",
                    "Gap",
                    "Execution evidence still needs to be produced.",
                    "",
                    "Execution plan",
                    "Produce the draft item result.",
                    "",
                    "Validation plan",
                    "Run the item criterion.",
                    "",
                    "Expected material change",
                    "The item result records supported completion evidence.",
                    "",
                    "Remaining gap",
                    "None expected after successful execution.",
                    "",
                    "Risks or constraints",
                    "Stay scoped to the frozen item."
                ].join("\n"), "utf8");
            } else if (isWorkListItemExecuteInvocation(invocation)) {
                await writeWorkListItemDrafts(invocation);
            }

            const result = {
                status: "passed" as const,
                exitCode: 0,
                transcript: {
                    last_message: "done"
                }
            };
            await markInvocationRuntimeReady(invocation, result);
            return result;
        },
        async cancel() {
            return;
        }
    };
}

async function createResumeFixture(options: {
    document: AuthoredGraphDocument;
    persistGraph?: boolean;
    setupRepo?: (repoDir: string) => Promise<void>;
    expectedOutcome?: "failed" | "paused";
    onEvent?: Parameters<typeof runCompiledGraph>[0]["on_event"];
    interruptWorker?: HarnessAdapter["run"];
    interruptVerifier?: HarnessAdapter["run"];
    signal?: AbortSignal;
}): Promise<{
    tempRoot: string;
    repoDir: string;
    runRoot: string;
    graph: ReturnType<typeof compileGraph>;
    result: Awaited<ReturnType<typeof runCompiledGraph>>;
    manifest: Awaited<ReturnType<typeof readExecutionManifest>>;
}> {
    const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-runtime-resume-"));
    const repoDir = join(tempRoot, "repo");
    const runRoot = join(tempRoot, "run");
    await mkdir(repoDir, { recursive: true });
    await initGitRepo(repoDir);
    await options.setupRepo?.(repoDir);
    const graph = compileGraph(options.document);
    const graphPath = join(repoDir, "graph.json");
    if (options.interruptWorker || options.persistGraph) {
        await writeFile(graphPath, JSON.stringify(withNodeIntentDefaults({
            intent: { goal: `Resume ${options.document.graph_id}.`, acceptance_criteria: ["Resume preserves only compatible completed work."] },
            ...options.document
        })));
    }
    const deliveryHarness = createPassingDeliveryHarness("codex-cli");
    const result = await runCompiledGraph({
        run_root: runRoot,
        ...(options.interruptWorker || options.persistGraph ? { graph_path: graphPath } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onEvent ? { on_event: options.onEvent } : {}),
        compiled_graph: graph,
        repo_sources: {
            main: repoDir
        },
        executors: {
            exec: async (context) => {
                const outputDir = resolveExecutionArtifactsDirectory(context.execution_dir);
                for (const [name, artifact] of Object.entries(context.node.declared_artifacts)) {
                    if (artifact.from !== "output_dir") {
                        continue;
                    }
                    const artifactPath = join(outputDir, artifact.path);
                    await mkdir(dirname(artifactPath), { recursive: true });
                    await writeFile(artifactPath, `${JSON.stringify({ name, ok: true }, null, 2)}\n`, "utf8");
                }
                return {
                    status: "passed",
                    outcome: "passed",
                    stdout: "",
                    stderr: "",
                    result: { ok: true }
                };
            }
        },
        harnesses: {
            "codex-cli": {
                kind: "codex-cli",
                capabilities: getHarnessCapabilities("codex-cli")!,
                async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") {
                        return deliveryHarness.run(invocation);
                    }

                    if (invocation.promptKind === "outcome_verification") {
                        if (options.interruptVerifier) return options.interruptVerifier(invocation);
                        return {
                            status: "passed",
                            exitCode: 0,
                            transcript: {
                                last_message: [
                                    "```json",
                                    JSON.stringify({
                                        passed: true,
                                        summary: "Resume fixture verifier accepts.",
                                        ...projectCoverage(invocation),
                                        findings: [],
                                        blockers: []
                                    }, null, 2),
                                    "```"
                                ].join("\n")
                            }
                        };
                    }
                    if (options.interruptWorker) return options.interruptWorker(invocation);
                    const result = {
                        status: "passed",
                        exitCode: 0,
                        stdout: "",
                        stderr: "",
                        transcript: {
                            last_message: "done"
                        },
                        outputJson: {
                            ok: true
                        }
                    };
                    for (const [name, artifact] of Object.entries(invocation.artifacts)) {
                        if (artifact.from !== "output_dir") {
                            continue;
                        }
                        const artifactPath = join(invocation.outputDir, artifact.path);
                        await mkdir(dirname(artifactPath), { recursive: true });
                        const content = artifact.path.endsWith(".json")
                            ? `${JSON.stringify({
                                name,
                                ok: true,
                                completion_score: 1,
                                criteria: [],
                                "Completion Scorecard": "Completion score 1 met threshold 1.",
                                "Scorecard Evidence": "Fixture scorecard evidence is present."
                              }, null, 2)}\n`
                            : name === "plan"
                              ? [
                                  "# plan",
                                  "",
                                  "Task target",
                                  "Satisfy the fixture contract.",
                                  "",
                                  "Current state",
                                  "The test harness supplies passing runtime evidence.",
                                  "",
                                  "Gap",
                                  "No source change is required for this fixture.",
                                  "",
                                  "Execution plan",
                                  "Use the fixture command result.",
                                  "",
                                  "Validation plan",
                                  "Run the fixture command.",
                                  "",
                                  "Expected material change",
                                  "The fixture records passing evidence.",
                                  "",
                                  "Remaining gap",
                                  "None expected after fixture execution.",
                                  "",
                                  "Risks or constraints",
                                  "No fixture constraints are at risk."
                                ].join("\n") + "\n"
                              : name === "work_notes"
                                ? [
                                    "# work_notes",
                                    "",
                                    "What changed",
                                    "The fixture completed.",
                                    "",
                                    "Plan.md deviations",
                                    "No deviations from plan.md were needed.",
                                    "",
                                    "Validation evidence",
                                    "Fixture validation passed.",
                                    "",
                                    "Remaining risks",
                                    "No fixture risks.",
                                    "",
                                    "Remaining gap",
                                    "No fixture gap remains.",
                                    "",
                                    "Scorecard Evidence",
                                    "Completion score 1 met threshold 1.",
                                    "",
                                    "Completion Scorecard",
                                    "Completion score 1 met threshold 1."
                                  ].join("\n") + "\n"
                                : [
                                `# ${name}`,
                                "",
                                "## Objective",
                                "Satisfy the fixture contract.",
                                "",
                                "## Relevant evidence",
                                "The test harness supplies passing runtime evidence.",
                                "",
                                "## Planned material delta",
                                "No source change is required for this fixture.",
                                "",
                                "## Criterion evidence map",
                                "The fixture command passes.",
                                "",
                                "## Validation plan",
                                "Use the fixture command result.",
                                "",
                                "## Risks or constraints",
                                "No fixture constraints are at risk.",
                                "",
                                "## What changed",
                                "The fixture completed.",
                                "",
                                "## Validation attempted",
                                "Fixture validation passed.",
                                "",
                                "## Remaining risks",
                                "No fixture risks.",
                                "",
                                "## Scorecard Evidence",
                                "Completion score 1 met threshold 1.",
                                "",
                                "## Completion Scorecard",
                                "Completion score 1 met threshold 1."
                              ].join("\n") + "\n";
                        await writeFile(artifactPath, content, "utf8");
                    }
                    await markInvocationRuntimeReady(invocation, result);
                    return result;
                },
                async cancel() {
                    return;
                }
            } satisfies HarnessAdapter
        }
    });
    expect(result.outcome).toBe(options.expectedOutcome ?? (options.signal?.aborted ? "canceled" : "passed"));
    const manifest = await readExecutionManifest(runRoot);
    return {
        tempRoot,
        repoDir,
        runRoot,
        graph,
        result,
        manifest
    };
}
async function buildResumedSession(fixture: Awaited<ReturnType<typeof createResumeFixture>>, graph = fixture.graph, attempts = fixture.result.attempts, resetSupervisorBudget = false) {
    return createResumedRuntimeSession({
        run_root: fixture.runRoot,
        prior_graph: fixture.graph,
        graph,
        manifest: fixture.manifest,
        prior_state: fixture.result.state,
        attempts,
        events: fixture.result.events,
        reset_supervisor_budget: resetSupervisorBudget
    });
}
describe("runtime resume", () => {
    it.each(["missing", "changed"])("invalidates a %s handoff before preserving its consumers", async change => {
        const fixture = await createResumeFixture({ document: {
            version: "1", graph_id: "resume-durable-handoff", defaults: { workspace_backend: "inplace" },
            graph: { type: "sequence", id: "root", steps: [
                { type: "exec", id: "setup", command: "true" },
                { type: "exec", id: "producer", command: "true", artifacts: {
                    report: { from: "output_dir", path: "report.json", description: "Approved handoff." }
                } },
                { type: "exec", id: "consumer", command: "true", support: { context: [
                    { kind: "artifact", ref: "producer.report", name: "report", what: "Approved report.", why: "Use the report as input." }
                ] } }
            ] }
        } });
        try {
            const producer = fixture.result.attempts.find(attempt => attempt.authored_id === "producer")!;
            expect((await buildResumedSession(fixture)).preserved_node_count).toBe(3);
            if (change === "missing") await unlink(producer.artifacts.report!);
            else await writeFile(producer.artifacts.report!, '{"ok":false}');
            const resumed = await buildResumedSession(fixture);
            expect([...resumed.session.node_statuses.entries()]).toEqual([
                ["root__setup", "passed"], ["root__producer", "pending"], ["root__consumer", "pending"]
            ]);
        } finally { await rm(fixture.tempRoot, { recursive: true, force: true }); }
    });
    it("delivers both workspace changes made by repeated checks after a verified worker", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1", graph_id: "delivery-repeat-chain", repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "worktree" },
                profiles: { default: { harness: "codex-cli" } },
                graph: { type: "sequence", id: "root", steps: [
                    { type: "agent", id: "work" },
                    { type: "repeat", id: "loop", max_attempts: 2, until: { node: "advance" },
                      body: { type: "sequence", id: "body", steps: [
                          { type: "check", id: "advance", check_kind: "deterministic", command: process.execPath,
                            args: ["-e", [
                                "const fs = require('node:fs');",
                                "fs.appendFileSync('iterations.txt', 'iteration\\n');",
                                "process.exitCode = fs.readFileSync('iterations.txt', 'utf8').split('\\n').length === 3 ? 0 : 1;"
                            ].join(" ")], pass_if: { exit_code: 0 } }
                      ] } }
                ] }
            }
        });
        try {
            expect(fixture.result.attempts.find(attempt => attempt.authored_id === "work")?.metadata.verified_tree).toBeTruthy();
            expect(fixture.result.attempts.filter(attempt => attempt.authored_id === "advance")).toHaveLength(2);
            const capture = fixture.result.state.workspace_change_artifacts.main!;
            expect(capture.capture_error_file).toBeUndefined();
            expect(await readFile(capture.diff_file, "utf8")).toContain("+iteration\n+iteration");
        } finally { await rm(fixture.tempRoot, { recursive: true, force: true }); }
    });
    it("finishes a scheduled upstream repair before retrying its downstream symptom across a passed step", async () => {
        const document = {
            version: "1", graph_id: "resume-scheduled-repair", repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" }, profiles: { default: { harness: "codex-cli" } },
            graph: { type: "sequence", id: "root", steps: [
                { type: "agent", id: "producer", runtime: { repo: "main" } },
                { type: "exec", id: "middle", command: "true", runtime: { repo: "main" } },
                { type: "check", id: "consumer", check_kind: "deterministic", command: "true" }
            ] }
        } satisfies AuthoredGraphDocument;
        const fixture = await createResumeFixture({ document });
        try {
            const { state, attempts } = fixture.result;
            const producer = attempts.find(attempt => attempt.authored_id === "producer")!;
            const middle = attempts.find(attempt => attempt.authored_id === "middle")!;
            const consumer = attempts.find(attempt => attempt.authored_id === "consumer")!;
            const envelope = { ...recoveryEnvelope(producer.execution_id), compiled_id: producer.compiled_id,
                authored_id: producer.authored_id, symptom_compiled_id: consumer.compiled_id,
                symptom_authored_id: consumer.authored_id, symptom_execution_id: consumer.execution_id };
            state.supervisor.active_recovery_envelopes[producer.compiled_id] = envelope;
            state.status = state.graph_status = "failed";
            consumer.status = consumer.outcome = "failed";
            state.node_statuses[consumer.compiled_id] = "failed";
            state.latest_execution_by_compiled_id[consumer.compiled_id]!.status = "failed";
            const revised = structuredClone(fixture.graph);
            revised.nodes.at(-1)!.intent.goal = "Validate the revised contract.";
            const removed = compileGraph({ ...document, graph: { ...document.graph, steps: document.graph.steps.slice(0, 2) } });
            for (const graph of [revised, removed]) {
                const { session } = await buildResumedSession(fixture, graph);
                expect(session.node_statuses.get(producer.compiled_id)).toBe("passed");
                expect(session.supervisor.active_recovery_envelopes[producer.compiled_id]).toBeUndefined();
            }
            envelope.prior_execution_id = "superseded-attempt";
            const superseded = await buildResumedSession(fixture);
            expect(superseded.session.node_statuses.get(producer.compiled_id)).toBe("passed");
            expect(superseded.session.supervisor.active_recovery_envelopes[producer.compiled_id]).toBeUndefined();
            envelope.prior_execution_id = producer.execution_id;
            const resumed = await buildResumedSession(fixture);
            expect(resumed.session.node_statuses.get(producer.compiled_id)).toBe("pending");
            expect(resumed.session.node_statuses.get(middle.compiled_id)).toBe("passed");
            const curator = createPassingDeliveryHarness("codex-cli");
            using lock = await RunWriteLock.tryAcquire(fixture.runRoot);
            const result = await resumeCompiledGraph({
                run_root: fixture.runRoot, compiled_graph: fixture.graph, repo_sources: { main: fixture.repoDir },
                resumed_session: resumed.session, prior_events: fixture.result.events, previous_status: "failed",
                workspace: await resumeWorkspaceFromManifest(fixture.manifest, fixture.runRoot),
                preserved_node_count: resumed.preserved_node_count, restarted_node_count: resumed.restarted_node_count,
                harnesses: { "codex-cli": { ...curator, async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") return curator.run(invocation);
                    if (invocation.promptKind === "outcome_verification") return {
                        status: "passed", exitCode: 0, transcript: { last_message: JSON.stringify({ passed: true, summary: "Verified repair.", findings: [], blockers: [], ...projectCoverage(invocation) }) }
                    };
                    expect(invocation.supervisorRecoveryEnvelope?.envelope_id).toBe(envelope.envelope_id);
                    await markInvocationRuntimeReady(invocation);
                    return { status: "passed", exitCode: 0, transcript: { last_message: "Completed the requested repair." } };
                } } }
            }, lock!);
            expect(result.outcome).toBe("passed");
            const activity = result.events.filter(event => event.seq > state.snapshot_seq && ["node.started", "node.completed"].includes(event.type));
            expect(activity.map(event => [event.type, event.compiled_id])).toEqual([
                ["node.started", producer.compiled_id], ["node.completed", producer.compiled_id],
                ["node.started", consumer.compiled_id], ["node.completed", consumer.compiled_id]
            ]);
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it.each([true, false])("runs a changed node contract without its old recovery action, preserving unrelated recovery and budget (chain persisted: %s)", async (chainPersisted) => {
        const fixture = await createResumeFixture({ document: {
            version: "1", graph_id: "resume-updated-recovery", repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" }, profiles: { default: { harness: "codex-cli" } },
            graph: { type: "sequence", id: "root", steps: [
                { type: "parallel", id: "inputs", steps: [
                    { type: "agent", id: "producer", runtime: { repo: "main" } },
                    { type: "agent", id: "unrelated", runtime: { repo: "main" } }
                ] },
                { type: "agent", id: "worker", runtime: { repo: "main" } }
            ] }
        } });
        try {
            const worker = fixture.graph.nodes.find(node => node.authored_id === "worker")!;
            const producer = fixture.graph.nodes.find(node => node.authored_id === "producer")!;
            const unrelated = fixture.graph.nodes.find(node => node.authored_id === "unrelated")!;
            const state = fixture.result.state.supervisor;
            for (const node of [worker, producer, unrelated]) {
                const prior = fixture.result.attempts.find(attempt => attempt.compiled_id === node.compiled_id)!;
                const envelope = recoveryEnvelope(prior.execution_id);
                Object.assign(envelope, { compiled_id: node.compiled_id, authored_id: node.authored_id });
                envelope.required_next_action = "Apply the previously requested code change.";
                state.active_recovery_envelopes[node.compiled_id] = envelope;
                state.failure_fingerprints[node.compiled_id] = {
                    fingerprint: "old-defect", count: 2, last_execution_id: prior.execution_id, last_seen_at: prior.started_at
                };
            }
            const symptom = fixture.result.attempts.find(attempt => attempt.compiled_id === worker.compiled_id)!;
            const symptomIdentity = { symptom_compiled_id: worker.compiled_id, symptom_authored_id: worker.authored_id, symptom_execution_id: symptom.execution_id };
            Object.assign(state.active_recovery_envelopes[producer.compiled_id]!, symptomIdentity);
            // retry_scheduled persists the envelope before the upstream repair chain is installed.
            if (chainPersisted) state.active_recovery_chains[producer.compiled_id] = {
                chain_id: "chain", intervention_id: "intervention", decision_id: "decision", status: "recovering",
                ...symptomIdentity,
                target_compiled_id: producer.compiled_id, target_authored_id: producer.authored_id, operation: "repair_upstream_node",
                resume_ready_node: { compiled_id: worker.compiled_id, deps_satisfied: worker.deps },
                created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:01:00Z"
            };
            state.intervention_count = 1;
            state.budget_remaining.max_total_interventions = 1;
            const canceledProducer = fixture.result.attempts.find(attempt => attempt.compiled_id === producer.compiled_id)!;
            canceledProducer.status = "canceled";
            delete canceledProducer.outcome;
            fixture.result.state.node_statuses[producer.compiled_id] = "canceled";
            fixture.result.state.latest_execution_by_compiled_id[producer.compiled_id]!.status = "canceled";
            const bindingPath = join(canceledProducer.execution_dir, "runtime", "tools", "runtime.json");
            const binding = JSON.parse(await readFile(bindingPath, "utf8"));
            binding.supervisor_recovery_envelope = state.active_recovery_envelopes[producer.compiled_id];
            await writeFile(bindingPath, JSON.stringify(binding));
            expect((await buildResumedSession(fixture)).session.interrupted_attempts?.has(producer.compiled_id)).toBe(true);
            const original = state.active_recovery_envelopes[producer.compiled_id]!;
            for (const mismatch of [
                { compiled_id: unrelated.compiled_id },
                { symptom_compiled_id: "removed-consumer" },
                { symptom_authored_id: unrelated.authored_id },
                ...(chainPersisted ? [{ symptom_execution_id: "different-consumer-attempt" }] : [])
            ]) {
                state.active_recovery_envelopes[producer.compiled_id] = { ...original, ...mismatch };
                expect((await buildResumedSession(fixture)).session.supervisor.active_recovery_envelopes[producer.compiled_id]).toBeUndefined();
            }
            state.active_recovery_envelopes[producer.compiled_id] = original;
            const revised = structuredClone(fixture.graph);
            revised.nodes.find(node => node.compiled_id === worker.compiled_id)!.intent.goal = "Report the current saved state without editing source.";
            const resumed = await buildResumedSession(fixture, revised);
            const supervisor = resumed.session.supervisor;
            expect(Object.keys(supervisor.active_recovery_envelopes)).toEqual([unrelated.compiled_id]);
            expect(resumed.session.interrupted_attempts?.has(producer.compiled_id)).toBe(false);
            expect(supervisor.failure_fingerprints[producer.compiled_id]).toBeUndefined();
            expect(supervisor.active_recovery_chains).toEqual({});
            expect(supervisor.failure_fingerprints[worker.compiled_id]).toBeUndefined();
            expect(supervisor.failure_fingerprints[unrelated.compiled_id]).toEqual(state.failure_fingerprints[unrelated.compiled_id]);
            expect(supervisor.budget_remaining).toEqual(state.budget_remaining);
            expect(supervisor.intervention_count).toBe(1);

            const curator = createPassingDeliveryHarness("codex-cli");
            let prompt = "";
            using lock = await RunWriteLock.tryAcquire(fixture.runRoot);
            const result = await resumeCompiledGraph({
                run_root: fixture.runRoot, compiled_graph: revised, repo_sources: { main: fixture.repoDir },
                resumed_session: resumed.session, prior_events: fixture.result.events, previous_status: "failed",
                workspace: await resumeWorkspaceFromManifest(fixture.manifest, fixture.runRoot),
                preserved_node_count: resumed.preserved_node_count, restarted_node_count: resumed.restarted_node_count,
                harnesses: { "codex-cli": { ...curator, async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") return curator.run(invocation);
                    if (invocation.promptKind === "outcome_verification") return {
                        status: "passed", exitCode: 0, transcript: { last_message: JSON.stringify({ passed: true, summary: "New report verified.", findings: [], blockers: [], ...projectCoverage(invocation) }) }
                    };
                    prompt = renderHarnessPrompt(invocation);
                    await markInvocationRuntimeReady(invocation);
                    return { status: "passed", exitCode: 0, transcript: { last_message: "Reported the current state." } };
                } } }
            }, lock!);
            expect(result.outcome).toBe("passed");
            expect(prompt).toContain("Report the current saved state");
            expect(prompt).not.toContain("Apply the previously requested code change.");
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });

    it("marks a dead owner's dry-run plan as provisional without reconciling its records", async () => {
        const document: AuthoredGraphDocument = {
            version: "1", graph_id: "dead-owner-preview", repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            graph: { type: "sequence", id: "root", steps: [{ type: "agent", id: "work", runtime: { repo: "main" } }] }
        };
        const fixture = await createResumeFixture({ document });
        try {
            const graphPath = join(fixture.repoDir, "graph.json");
            await writeFile(graphPath, JSON.stringify(withNodeIntentDefaults({ ...document, intent: fixture.graph.intent })));
            const attempt = fixture.result.attempts[0]!;
            const state = fixture.result.state;
            const paths = ["run.json", "state.json", "events.jsonl"].map(name => join(fixture.runRoot, name));
            paths.push(join(attempt.execution_dir, "runtime", "execution.json"));
            const run = JSON.parse(await readFile(paths[0]!, "utf8"));
            await writeFile(paths[0]!, JSON.stringify({ ...run, graph_path: graphPath, status: "running", owner_pid: 999999999 }));
            state.status = state.graph_status = "running";
            state.node_statuses[attempt.compiled_id] = "running";
            state.active_executions = { [attempt.execution_id]: {
                execution_id: attempt.execution_id, compiled_id: attempt.compiled_id, authored_id: attempt.authored_id,
                kind: attempt.kind, attempt_index: attempt.attempt_index, started_at: attempt.started_at, repo_alias: attempt.repo_alias
            } };
            delete state.latest_execution_by_compiled_id[attempt.compiled_id];
            await writeFile(paths[1]!, JSON.stringify(state));
            const start = fixture.result.events.find(event => event.type === "node.started")!;
            await writeFile(paths[2]!, fixture.result.events.filter(event => event.seq <= start.seq).map(event => JSON.stringify(event)).join("\n") + "\n");
            await writeFile(paths[3]!, JSON.stringify({ ...attempt, status: "running", outcome: undefined, ended_at: undefined }));
            const before = await Promise.all(paths.map(path => readFile(path, "utf8")));
            const preview = await executeCli(["resume", "--run-root", fixture.runRoot, "--dry-run"], fixture.repoDir);
            expect(preview.exitCode).toBe(0);
            const result = JSON.parse(preview.stdout);
            expect(result.reconciliation_pending).toBe(true);
            expect(result.message).toContain("provisional");
            expect(await Promise.all(paths.map(path => readFile(path, "utf8")))).toEqual(before);
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("reserves the selected execution ID when its attempt record is missing", async () => {
        const abort = new AbortController();
        const fixture = await createResumeFixture({
            signal: abort.signal,
            document: {
                version: "1", graph_id: "orphan-worker", repos: { main: { path: "." } },
                profiles: { default: { harness: "codex-cli" } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" },
                graph: { type: "sequence", id: "root", steps: [{ type: "agent", id: "work", runtime: { repo: "main" } }] }
            },
            async interruptWorker() {
                abort.abort();
                return { status: "canceled", exitCode: 1 };
            }
        });
        try {
            const prior = fixture.result.attempts[0]!;
            await unlink(join(prior.execution_dir, "runtime", "execution.json"));
            const records = await readRunExecutionAttempts(fixture.runRoot);
            expect(records).toHaveLength(0);
            const restore = async () => (await buildResumedSession(fixture, fixture.graph, records)).session;
            const session = await restore();
            expect(session.interrupted_attempts?.size).toBe(0);
            expect(session.attempts.by_compiled_id.size).toBe(0);
            expect(peekNextAttemptIndexes(session.attempts, prior.compiled_id).attempt_index).toBe(2);

            const saved = fixture.result.state.latest_execution_by_compiled_id[prior.compiled_id]!;
            Object.assign(saved, { attempt_index: 7, iteration_index: 2, iteration_attempt_index: 3 });
            const repeated = await restore();
            expect(peekNextAttemptIndexes(repeated.attempts, prior.compiled_id, { iteration_index: 2 }))
                .toEqual({ attempt_index: 8, iteration_attempt_index: 4 });
            expect(peekNextAttemptIndexes(repeated.attempts, prior.compiled_id, { iteration_index: 1 }))
                .toEqual({ attempt_index: 8, iteration_attempt_index: 1 });

            // A second crash can leave only the durable node.started event.
            delete fixture.result.state.latest_execution_by_compiled_id[prior.compiled_id];
            expect(peekNextAttemptIndexes((await restore()).attempts, prior.compiled_id).attempt_index).toBe(2);
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it.each(["current", "missing", "stale"])("resumes using the selected worker's milestone ledger with a %s completion packet", async (snapshot) => {
        const abort = new AbortController();
        const document: AuthoredGraphDocument = {
            version: "1", graph_id: "resume-interrupted-worker", repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            graph: { type: "sequence", id: "root", steps: [{
                type: "agent", id: "work", runtime: { repo: "main" },
                artifacts: { handoff: { from: "output_dir", path: "handoff.md", description: "Publish the current comparison results." } }
            }] }
        };
        const af = (invocation: AgentInvocation, args: string[]) => execFileAsync(process.execPath, [
            "--import", import.meta.resolve("tsx"), join(process.cwd(), "src/af/index.ts"), ...args
        ], { cwd: invocation.repoPath, env: { ...process.env, ...invocation.toolEnv, AGENTFLOW_AF_BROKER_CHILD: "1" } });
        const fixture = await createResumeFixture({
            document, signal: abort.signal,
            async interruptWorker(invocation) {
                await af(invocation, ["orient"]);
                await af(invocation, ["milestone", "add", "--title", "Check the durable change", "--goal", "Exercise the public behavior."]);
                await af(invocation, ["milestone", "log", "m1", "--kind", "validation", "--command", "check-public | record-result", "--result", "fail", "--summary", "The initial witness failed."]);
                await writeFile(join(invocation.repoPath, "partial.txt"), "earlier work");
                abort.abort();
                return { status: "canceled", exitCode: 1 };
            }
        });
        try {
            expect(fixture.result.outcome).toBe("canceled");
            if (snapshot === "current") {
                const archive = join(fixture.tempRoot, "archived-run");
                await cp(fixture.runRoot, archive, { recursive: true });
                const records = await readRunExecutionAttempts(archive);
                const project = () => buildResumedSession({ ...fixture, runRoot: archive }, fixture.graph, records);
                const selected = records[0]!;
                expect((await project()).session.interrupted_attempts?.get(selected.compiled_id)?.summary).toContain("check-public");
                const bindingPath = join(selected.execution_dir, "runtime", "tools", "runtime.json");
                const binding = JSON.parse(await readFile(bindingPath, "utf8"));
                await writeFile(bindingPath, JSON.stringify({ ...binding, output_dir: join(fixture.tempRoot, "foreign", "artifacts") }));
                expect((await project()).session.interrupted_attempts?.size).toBe(0);
            }
            const packetPath = join(fixture.result.attempts[0]!.execution_dir, "runtime", "completion-packet.json");
            if (snapshot === "missing") {
                await unlink(packetPath);
            } else if (snapshot === "stale") {
                const packet = JSON.parse(await readFile(packetPath, "utf8"));
                packet.milestones.milestones[0].logs = [];
                await writeFile(packetPath, JSON.stringify(packet));
            }
            await writeFile(join(fixture.repoDir, "partial.txt"), "subsequent operator edit");
            const statePath = join(fixture.runRoot, "state.json");
            const stateBefore = await readFile(statePath, "utf8");
            const preview = await executeCli(["resume", "--run-root", fixture.runRoot, "--dry-run"], fixture.repoDir);
            expect(preview.exitCode).toBe(0);
            expect(JSON.parse(preview.stdout).resume_plan.start_nodes[0].interrupted_attempt_id).toBe(fixture.result.attempts[0]!.execution_id);
            expect(await readFile(statePath, "utf8")).toBe(stateBefore);
            const resumed = await buildResumedSession(fixture);
            const delivery = createPassingDeliveryHarness("codex-cli");
            let observedPrompt = "";
            let orientation = "";
            let verifications = 0;
            using lock = await RunWriteLock.tryAcquire(fixture.runRoot);
            const result = await resumeCompiledGraph({
                run_root: fixture.runRoot, compiled_graph: fixture.graph, repo_sources: { main: fixture.repoDir },
                resumed_session: resumed.session, prior_events: fixture.result.events, previous_status: "canceled",
                workspace: await resumeWorkspaceFromManifest(fixture.manifest, fixture.runRoot),
                preserved_node_count: resumed.preserved_node_count, restarted_node_count: resumed.restarted_node_count,
                harnesses: { "codex-cli": { ...delivery, async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") return delivery.run(invocation);
                    if (invocation.promptKind === "outcome_verification") {
                        verifications++;
                        return { status: "passed", exitCode: 0, transcript: { last_message: JSON.stringify({
                            passed: true, summary: "Current worker independently verified.", findings: [], blockers: [], ...projectCoverage(invocation)
                        }) } };
                    }
                    observedPrompt = renderHarnessPrompt(invocation);
                    orientation = (await af(invocation, ["orient"])).stdout;
                    const currentArtifact = join(invocation.outputDir, "handoff.md");
                    await expect(readFile(currentArtifact)).rejects.toThrow();
                    await writeFile(currentArtifact, "Current evidence from the resumed workspace.");
                    await markInvocationRuntimeReady(invocation);
                    return { status: "passed", exitCode: 0, transcript: { last_message: "Verified current workspace." } };
                } } }
            }, lock!);
            expect(observedPrompt).toContain("check-public");
            expect(orientation).toContain("check-public | record-result");
            expect(orientation).not.toContain("No recovery, blockers, or prior progress");
            expect(result.outcome).toBe("passed");
            expect(verifications).toBe(1);
            expect(await readFile(join(fixture.repoDir, "partial.txt"), "utf8")).toBe("subsequent operator edit");
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("routes an incomplete interrupted repair to a new worker with its recorded checks", async () => {
        const document: AuthoredGraphDocument = {
            version: "1", graph_id: "interrupted-repair", repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            graph: { type: "sequence", id: "root", steps: [{ type: "agent", id: "work", runtime: { repo: "main" } }] }
        };
        const fixture = await createResumeFixture({ document });
        try {
            const original = fixture.result.attempts[0]!;
            const stopped = { ...original, status: "canceled" as const, outcome: undefined };
            const packetPath = join(stopped.execution_dir, "runtime", "completion-packet.json");
            const ledgerPath = join(fixture.runRoot, "runtime", "milestones", `${stopped.execution_id}.json`);
            const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
            await unlink(ledgerPath);
            const packet = JSON.parse(await readFile(packetPath, "utf8"));
            Object.assign(packet, {
                ready_for_verification: false, completion_status: "incomplete", blocking_reasons: ["The repair is unfinished."],
                supervisor_recovery: { active: true, summary: "Verifier reproduced a wrong status." },
                milestones: { milestones: [{
                    run_id: fixture.result.state.run_id, compiled_id: stopped.compiled_id,
                    id: "m1", execution_id: stopped.execution_id, title: "Repair status comparison", goal: "Validate status.", status: "active",
                    logs: [{ log_id: "m1.l1", kind: "validation", command: "npm test -- focused", result: "fail", summary: "Old code accepted the invalid status.", created_at: "2026-06-01T09:20:00Z" }]
                }, {
                    run_id: fixture.result.state.run_id, compiled_id: stopped.compiled_id,
                    id: "m2", execution_id: stopped.execution_id, title: "Earlier milestone", goal: "Check the earlier change.", status: "active",
                    logs: [{ log_id: "m2.l1", kind: "validation", command: "earlier-check", result: "pass", summary: "Earlier evidence.", created_at: "2026-06-01T09:00:00Z" }]
                }] }
            });
            await writeFile(packetPath, JSON.stringify(packet));
            const state = fixture.result.state;
            state.status = state.graph_status = "canceled";
            state.node_statuses[stopped.compiled_id] = "canceled";
            state.latest_execution_by_compiled_id[stopped.compiled_id]!.status = "canceled";
            const resumed = await buildResumedSession(fixture, fixture.graph, [stopped]);
            const handoff = resumed.session.interrupted_attempts?.get(stopped.compiled_id);
            expect(handoff?.execution_id).toBe(stopped.execution_id);
            expect(handoff?.summary).toContain("npm test -- focused");
            expect(handoff?.markdown).toContain("Verifier reproduced a wrong status.");
            expect(resumed.session.attempts.by_compiled_id.has(stopped.compiled_id)).toBe(false);

            // A readiness preview alone does not make a canceled worker a successful execution.
            packet.completion_status = "ready_for_verification";
            packet.ready_for_verification = true;
            await writeFile(packetPath, JSON.stringify(packet));
            const ready = await buildResumedSession(fixture, fixture.graph, [stopped]);
            expect(ready.session.interrupted_attempts?.get(stopped.compiled_id)?.execution_id).toBe(stopped.execution_id);
            expect(ready.preserved_node_count).toBe(0);

            packet.milestones.milestones[0].logs[0].result = "copied malformed result";
            await writeFile(packetPath, JSON.stringify(packet));
            const malformed = await buildResumedSession(fixture, fixture.graph, [stopped]);
            expect(malformed.session.interrupted_attempts?.get(stopped.compiled_id)?.markdown).not.toContain("copied malformed result");

            const changed = structuredClone(fixture.graph);
            changed.nodes[0]!.intent.goal = "Use a different contract";
            expect((await buildResumedSession(fixture, changed, [stopped])).session.interrupted_attempts?.size ?? 0).toBe(0);
            packet.execution_id = "unrelated-execution";
            await writeFile(packetPath, JSON.stringify(packet));
            expect((await buildResumedSession(fixture, fixture.graph, [stopped])).session.interrupted_attempts?.size ?? 0).toBe(0);
            await unlink(packetPath);
            for (const foreign of [
                { ...ledger, execution_id: "another-execution" },
                { ...ledger, milestones: [{ ...ledger.milestones[0], execution_id: "another-execution" }] },
                { ...ledger, milestones: [{ ...ledger.milestones[0], run_id: "another-run" }] },
                { ...ledger, milestones: [{ ...ledger.milestones[0], run_id: undefined }] },
                { ...ledger, milestones: [{ ...ledger.milestones[0], compiled_id: undefined }] }
            ]) {
                await writeFile(ledgerPath, JSON.stringify(foreign));
                expect((await buildResumedSession(fixture, fixture.graph, [stopped])).session.interrupted_attempts?.size ?? 0).toBe(0);
            }
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it.each(["workspace", "artifact", "before successor", "legitimate successor"] as const)("checks verified delivery with %s changes", async mode => {
        let edited = "";
        const fixture = await createResumeFixture({
            document: {
                version: "1", graph_id: "delivery-drift", repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "worktree" }, profiles: { default: { harness: "codex-cli" } },
                graph: { type: "sequence", id: "root", steps: [
                    { type: "agent", id: "work", runtime: { repo: "main" } },
                    { type: "check", id: "finish", check_kind: "deterministic", runtime: { repo: "main" }, command: process.execPath,
                      args: ["-e", "require('node:fs').writeFileSync('consumer.txt', 'later output')"], pass_if: { exit_code: 0 } }
                ] }
            },
            ...(mode === "legitimate successor" ? {} : { expectedOutcome: "failed" }),
            async interruptWorker(invocation) {
                edited = mode === "artifact" ? join(invocation.outputDir, "agent-response.md") : join(invocation.repoPath, "README.md");
                await markInvocationRuntimeReady(invocation);
                return { status: "passed", exitCode: 0, transcript: { last_message: "Verified baseline." } };
            },
            async onEvent(event) {
                const trigger = mode === "before successor" ? "root__work" : "root__finish";
                if (mode !== "legitimate successor" && event.type === "node.completed" && event.compiled_id === trigger) {
                    await writeFile(edited, "Operator edit.\n");
                }
            }
        });
        try {
            const capture = fixture.result.state.workspace_change_artifacts.main!;
            if (mode === "legitimate successor") {
                expect(capture.capture_error_file).toBeUndefined();
                expect(await readFile(capture.diff_file, "utf8")).toContain("later output");
                return;
            }
            expect(await readFile(edited, "utf8")).toBe("Operator edit.\n");
            expect(await readFile(capture.capture_error_file!, "utf8")).toContain("Verified delivery changed");
            expect(capture.revalidate_nodes).toEqual(["root__work"]);
            const resumed = await buildResumedSession(fixture);
            expect(resumed.restarted_node_count).toBe(2);
            expect(resumed.preserved_node_count).toBe(0);
        } finally { await rm(fixture.tempRoot, { recursive: true, force: true }); }
    });
    it.each([
        ["verifier outage", "unchanged", 0, 1],
        ["verifier unavailable", "unchanged", 0, 1],
        ["verifier unavailable", "artifact edit", 1, 1],
        ["verifier auth", "unchanged", 0, 1],
        ["verifier auth", "human note", 1, 1],
        ["worker.submitted", "unchanged", 0, 1],
        ["verification.started", "unchanged", 0, 1],
        ["verification.completed", "unchanged", 0, 0],
        ["verification.completed", "untracked edit", 1, 1],
        ["verification.completed", "ignored instructions", 1, 1],
        ["verification.completed", "mode edit", 1, 1],
        ["verification.completed", "artifact edit", 1, 1],
        ["verification.completed", "missing journal commit", 1, 1],
        ["verification.completed", "modified verdict", 0, 1]
    ] as const)("resumes after %s with %s, invoking %i workers and %i verifiers", async (boundary, change, workers, verifiers) => {
        const abort = new AbortController();
        const auth = boundary === "verifier auth";
        const stopped = auth || boundary === "verifier outage" || boundary === "verifier unavailable";
        const fixture = await createResumeFixture({
            document: {
                version: "1", graph_id: "submission", repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" }, profiles: { default: { harness: "codex-cli" } },
                graph: { type: "sequence", id: "root", steps: [{ type: "agent", id: "work", runtime: { repo: "main" },
                    artifacts: { readme: { from: "workspace", path: "README.md", description: "Submitted README." } } }] }
            },
            persistGraph: true, async setupRepo(repo) {
                await writeFile(join(repo, "existing.bin"), Buffer.from([0, 1, 2]));
                await writeFile(join(repo, ".gitignore"), "AGENTS.md\n");
                await writeFile(join(repo, "AGENTS.md"), "Initial instructions");
            },
            ...(stopped ? {
                expectedOutcome: auth ? "paused" as const : "failed" as const,
                async interruptVerifier() {
                    if (boundary === "verifier outage") throw new Error("Verifier service interrupted.");
                    return { status: "failed" as const, exitCode: 1, metadata: auth ? {
                        authority_requests: [createAuthorityRequest({
                            source: "harness", kind: "missing_harness_auth", summary: "Restore reviewer credentials."
                        })]
                    } : { failure_code: "harness_unavailable" } };
                }
            } : {}),
            signal: abort.signal, onEvent(event) { if (event.type === boundary) abort.abort(); }
        });
        try {
            const first = fixture.result.attempts[0]!;
            const file = join(fixture.repoDir, "existing.bin");
            if (change === "ignored instructions") await writeFile(join(fixture.repoDir, "AGENTS.md"), "Operator changed instructions");
            if (change === "mode edit") await chmod(file, 0o755);
            if (change === "untracked edit") await writeFile(file, Buffer.from([0, 2, 1]));
            if (change === "artifact edit") await writeFile(first.artifacts.agent_response!, "Operator's new response.");
            if (change === "modified verdict") {
                const path = join(first.execution_dir, "runtime", "verifier.json");
                const receipt = JSON.parse(await readFile(path, "utf8"));
                receipt.summary = "Edited after verification.";
                await writeFile(path, JSON.stringify(receipt));
            }
            if (change === "missing journal commit") fixture.result.events = fixture.result.events.filter(event => event.type !== "worker.submitted");
            if (change === "unchanged") {
                const preview = await executeCli(["resume", "--run-root", fixture.runRoot, "--dry-run"], fixture.repoDir);
                expect(JSON.parse(preview.stdout).resume_plan.start_nodes[0]).toMatchObject({
                    submitted_execution_id: first.execution_id, resume_stage: verifiers ? "verify_submission" : "use_verified_submission"
                });
            }
            const resumed = await buildResumedSession(fixture);
            if (auth) {
                const supervisor = resumed.session.supervisor;
                if (change === "human note") supervisor.operator_guidance = {
                    compiled_id: first.compiled_id, decision_id: supervisor.pause!.decision_id, note: "Include the missing background."
                };
                delete supervisor.pause;
                supervisor.status = "healthy";
            }
            const delivery = createPassingDeliveryHarness("codex-cli");
            let workerCalls = 0;
            let verifierCalls = 0;
            using lock = await RunWriteLock.tryAcquire(fixture.runRoot);
            const result = await resumeCompiledGraph({
                run_root: fixture.runRoot, compiled_graph: fixture.graph, repo_sources: { main: fixture.repoDir },
                resumed_session: resumed.session, prior_events: fixture.result.events, previous_status: resumed.previous_status,
                workspace: await resumeWorkspaceFromManifest(fixture.manifest, fixture.runRoot),
                preserved_node_count: resumed.preserved_node_count, restarted_node_count: resumed.restarted_node_count,
                harnesses: { "codex-cli": { ...delivery, async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") return delivery.run(invocation);
                    if (invocation.promptKind === "outcome_verification") {
                        verifierCalls++;
                        return { status: "passed", exitCode: 0, transcript: { last_message: JSON.stringify({
                            passed: true, summary: "Independent inspection passed.", findings: [], ...projectCoverage(invocation)
                        }) } };
                    }
                    workerCalls++;
                    await markInvocationRuntimeReady(invocation);
                    return { status: "passed", exitCode: 0, transcript: { last_message: "Current evidence." } };
                } } }
            }, lock!);
            expect(result.outcome).toBe("passed");
            expect([workerCalls, verifierCalls]).toEqual([workers, verifiers]);
            const accepted = result.attempts.at(-1)!;
            expect(accepted.execution_id).not.toBe(first.execution_id);
            if (!workers) {
                expect(accepted.metadata.submitted_execution_id).toBe(first.execution_id);
                expect(accepted.artifacts.agent_response).toBe(first.artifacts.agent_response);
                const evidence = buildAttemptEvidenceBundleFromAttempt(accepted);
                expect(evidence.agent_paths.response_path).toBe(join(first.execution_dir, "agent", "response.md"));
                expect(evidence.audit_paths.verifier_json_path).toBe(join(accepted.execution_dir, "runtime", "verifier.json"));
                const delivery = JSON.parse(await readFile(join(fixture.runRoot, "delivery/evidence/delivery-source.json"), "utf8"));
                expect(delivery.final_declared_artifacts.map((artifact: { name: string }) => artifact.name)).toEqual(["readme"]);
                expect(delivery.superseded_declared_artifacts).toEqual([]);
            }
            if (change === "untracked edit") expect(await readFile(file)).toEqual(Buffer.from([0, 2, 1]));
        } finally { await rm(fixture.tempRoot, { recursive: true, force: true }); }
    });
    it.each(["unchanged", "edited", "verifier outage"])("keeps the exact repair case across interrupted verification (%s)", async change => {
        const abort = new AbortController();
        const outage = change === "verifier outage";
        const criterion = "Both advertised filter forms preserve literal labels.";
        const witness = { criterion, input: "--from --help", expected: "select the literal label", observed: "usage error" };
        const pass = (invocation: AgentInvocation, input: string) => ({ passed: true, summary: "Verified the repaired selection.", findings: [], ...projectCoverage(invocation),
            rechecks: [{ id: "W1", input, status: "satisfied", observed: "literal selected", evidence: "Ran the consumer fixture." }] });
        const answer = (verdict: object) => ({ status: "passed" as const, exitCode: 0, transcript: { last_message: JSON.stringify(verdict) } });
        let checks = 0;
        const fixture = await createResumeFixture({
            document: {
                version: "1", graph_id: "interrupted-recheck", repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" }, profiles: { default: { harness: "codex-cli" } },
                supervision: { profile: "default", max_total_interventions: 1 },
                graph: { type: "sequence", id: "root", steps: [{ type: "agent", id: "filter",
                    intent: { goal: "Fix label selection.", acceptance_criteria: [criterion] } }] }
            }, persistGraph: true, signal: abort.signal,
            ...(outage ? { expectedOutcome: "failed" as const } : {}),
            onEvent(event) {
                if (!outage && event.type === "verification.completed" && event.attempt_index === 2) abort.abort();
            },
            async interruptVerifier(invocation) {
                if (++checks === 1) return answer({ passed: false, summary: "Literal lost.", findings: [{
                    severity: "blocker", category: "incorrect_output", evidence: "Space-separated form exits 2.",
                    recommendation: "Repair literal argument handling.", witness
                }] });
                expect(invocation.rubric).toContain(JSON.stringify(witness.input));
                if (outage) return { status: "failed", exitCode: 1, metadata: { failure_code: "harness_unavailable" } };
                return answer(pass(invocation, witness.input));
            }
        });
        try {
            const repair = fixture.result.attempts.at(-1)!;
            expect(checks).toBe(2);
            expect(repair.status).toBe(outage ? "failed" : "canceled");
            expect(repair.metadata.outcome_verification).toMatchObject({ passed: !outage });
            expect(fixture.result.state.repair_witnesses?.[repair.compiled_id]?.witnesses).toEqual([{ ...witness, id: "W1" }]);
            if (change === "edited") await writeFile(join(fixture.repoDir, "README.md"), "Intervening content edit.\n");
            const restored = await buildResumedSession(fixture, fixture.graph);
            let workers = 0;
            let rechecks = 0;
            using lock = await RunWriteLock.tryAcquire(fixture.runRoot);
            const delivery = createPassingDeliveryHarness("codex-cli");
            const result = await resumeCompiledGraph({
                run_root: fixture.runRoot, compiled_graph: fixture.graph, repo_sources: { main: fixture.repoDir },
                resumed_session: restored.session, prior_events: fixture.result.events, previous_status: restored.previous_status,
                workspace: await resumeWorkspaceFromManifest(fixture.manifest, fixture.runRoot),
                preserved_node_count: restored.preserved_node_count, restarted_node_count: restored.restarted_node_count,
                harnesses: { "codex-cli": { ...delivery, async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") return delivery.run(invocation);
                    if (invocation.promptKind === "outcome_verification") {
                        expect(invocation.rubric).toContain(JSON.stringify(witness.input));
                        return answer(pass(invocation, ++rechecks === 1 ? "--from=--help" : witness.input));
                    }
                    workers++;
                    const handoff = JSON.parse(await readFile(join(dirname(invocation.contextManifestPath!), "repair-witnesses.json"), "utf8"));
                    expect(handoff.current_node).toEqual([{ ...witness, id: "W1" }]);
                    await markInvocationRuntimeReady(invocation);
                    return { status: "passed", exitCode: 0, transcript: { last_message: "Fresh submission." } };
                } } }
            }, lock!);
            expect(result.outcome).toBe("passed");
            expect(workers).toBe(change === "edited" ? 1 : 0);
            expect(rechecks).toBe(change === "unchanged" ? 0 : 2);
            expect(result.state.repair_witnesses?.[repair.compiled_id]).toBeUndefined();
            const accepted = result.attempts.at(-1)!;
            expect(accepted.metadata.outcome_verification).toMatchObject({ passed: true, rechecks: [{ id: "W1", input: witness.input }] });
            if (change !== "edited") expect(accepted.metadata.submitted_execution_id).toBe(repair.execution_id);
        } finally { await rm(fixture.tempRoot, { recursive: true, force: true }); }
    });
    it("rejects a semantic pass when the submitted work changes during review", async () => {
        const abort = new AbortController();
        const fixture = await createResumeFixture({
            document: {
                version: "1", graph_id: "verification-drift", repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" }, profiles: { default: { harness: "codex-cli" } },
                graph: { type: "sequence", id: "root", steps: [{ type: "agent", id: "work", runtime: { repo: "main" } }] }
            },
            signal: abort.signal, onEvent(event) { if (event.type === "verification.completed") abort.abort(); },
            async interruptVerifier(invocation) {
                await writeFile(join(invocation.repoPath, "README.md"), "A concurrent operator edit.");
                return { status: "passed", exitCode: 0, transcript: { last_message: JSON.stringify({
                    passed: true, summary: "Passed the original submission.", findings: [], ...projectCoverage(invocation)
                }) } };
            }
        });
        try {
            const verdict = fixture.result.attempts[0]!.metadata.outcome_verification;
            expect(verdict).toMatchObject({ passed: false, blockers: [{ category: "submission_changed" }] });
            expect(await readFile(join(fixture.repoDir, "README.md"), "utf8")).toBe("A concurrent operator edit.");
        } finally { await rm(fixture.tempRoot, { recursive: true, force: true }); }
    });
    it("identifies a prior submitted response only for the worker that reached outcome verification", async () => {
        const abort = new AbortController();
        const fixture = await createResumeFixture({
            document: {
                version: "1", graph_id: "interrupted-verification", repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" }, profiles: { default: { harness: "codex-cli" } },
                graph: { type: "sequence", id: "root", steps: [{ type: "agent", id: "worker", runtime: { repo: "main" } }] }
            },
            signal: abort.signal,
            async interruptVerifier() {
                abort.abort();
                return { status: "canceled", exitCode: 1 };
            }
        });
        try {
            const attempt = fixture.result.attempts[0]!;
            const responsePath = join(attempt.execution_dir, "agent", "response.md");
            const packetPath = join(attempt.execution_dir, "runtime", "completion-packet.json");
            const events = fixture.result.events;
            const start = events.find(event => event.type === "verification.started" && event.execution_id === attempt.execution_id)!;
            const withoutStart = events.filter(event => event !== start);
            const handoff = async (projectedEvents = events) => {
                const { session } = await buildResumedSession({ ...fixture, result: { ...fixture.result, events: projectedEvents } });
                return session.interrupted_attempts?.get(attempt.compiled_id);
            };
            const stage = "The previous worker reached outcome verification.";
            expect(attempt.status).toBe("canceled");
            expect(start.payload).toEqual({ verifier_kind: "outcome" });
            expect((await handoff())?.summary).toContain(stage);
            expect((await handoff())?.markdown).toContain(responsePath);
            for (const invalid of [{ run_id: "other-run" }, { execution_id: "other-worker" },
                { compiled_id: "other-node" }, { payload: { verifier_kind: "check" } }]) {
                const note = await handoff([...withoutStart, { ...start, ...invalid }]);
                expect(note?.summary).not.toContain(stage);
                expect(note?.markdown).not.toContain(responsePath);
            }
            expect((await handoff(withoutStart))?.summary).not.toContain(stage);
            await writeFile(responsePath, "No final response was captured from the agent harness.\n");
            expect((await handoff())?.markdown).not.toContain(responsePath);
            await unlink(responsePath);
            const missing = await handoff();
            expect(missing?.summary).toContain(stage);
            expect(missing?.markdown).not.toContain(responsePath);
            const packet = JSON.parse(await readFile(packetPath, "utf8"));
            await writeFile(packetPath, JSON.stringify({ ...packet, completion_status: "incomplete", ready_for_verification: false }));
            expect((await handoff())?.summary).not.toContain(stage);
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("keeps the active recovery directive first when resuming the same interrupted repair", async () => {
        const document: AuthoredGraphDocument = {
            version: "1", graph_id: "interrupted-active-repair", repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            graph: { type: "sequence", id: "root", steps: [{ type: "agent", id: "worker", runtime: { repo: "main" } }] }
        };
        const abort = new AbortController();
        const fixture = await createResumeFixture({ document, signal: abort.signal, async interruptWorker(invocation) {
            await execFileAsync(process.execPath, ["--import", import.meta.resolve("tsx"), join(process.cwd(), "src/af/index.ts"),
                "milestone", "add", "--title", "Check the interrupted repair", "--goal", "Check the retained workspace."],
                { cwd: invocation.repoPath, env: { ...process.env, ...invocation.toolEnv, AGENTFLOW_AF_BROKER_CHILD: "1" } });
            abort.abort();
            return { status: "canceled", exitCode: 1 };
        } });
        try {
            const stopped = fixture.result.attempts[0]!;
            const state = fixture.result.state;
            state.status = state.graph_status = "failed";
            state.node_statuses[stopped.compiled_id] = "canceled";
            state.latest_execution_by_compiled_id[stopped.compiled_id]!.status = "canceled";
            const recovery = recoveryEnvelope("previous-failed-worker");
            state.supervisor.active_recovery_envelopes[stopped.compiled_id] = recovery;
            state.supervisor.operator_guidance = { compiled_id: stopped.compiled_id, decision_id: "decision", note: "Check the current operator constraint." };
            const budget = structuredClone(state.supervisor.budget_remaining);
            const bindingPath = join(stopped.execution_dir, "runtime", "tools", "runtime.json");
            const binding = JSON.parse(await readFile(bindingPath, "utf8"));
            binding.supervisor_recovery_envelope = recovery;
            await writeFile(bindingPath, JSON.stringify(binding));
            await unlink(join(stopped.execution_dir, "runtime", "completion-packet.json"));
            const resumed = await buildResumedSession(fixture, fixture.graph, [stopped]);
            expect(resumed.session.interrupted_attempts?.get(stopped.compiled_id)?.execution_id).toBe(stopped.execution_id);
            expect(resumed.session.supervisor.active_recovery_envelopes[stopped.compiled_id]).toEqual(recovery);
            expect(resumed.session.supervisor.budget_remaining).toEqual(budget);

            const delivery = createPassingDeliveryHarness("codex-cli");
            let receivedDirective;
            let readFirst: string[] = [];
            using lock = await RunWriteLock.tryAcquire(fixture.runRoot);
            const run = await resumeCompiledGraph({
                run_root: fixture.runRoot, compiled_graph: fixture.graph, repo_sources: { main: fixture.repoDir },
                resumed_session: resumed.session, prior_events: fixture.result.events, previous_status: "failed",
                workspace: await resumeWorkspaceFromManifest(fixture.manifest, fixture.runRoot),
                preserved_node_count: resumed.preserved_node_count, restarted_node_count: resumed.restarted_node_count,
                harnesses: { "codex-cli": { ...delivery, async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") return delivery.run(invocation);
                    if (invocation.promptKind === "outcome_verification") return { status: "passed", exitCode: 0,
                        transcript: { last_message: JSON.stringify({ passed: true, summary: "Verified.", findings: [], blockers: [], ...projectCoverage(invocation) }) } };
                    receivedDirective = invocation.supervisorRecoveryEnvelope?.required_next_action;
                    const packet = JSON.parse(await readFile(invocation.contextPacketPath, "utf8"));
                    readFirst = packet.materials.filter((item: { priority_bucket: string }) => item.priority_bucket === "read_first")
                        .map((item: { key: string }) => item.key);
                    await markInvocationRuntimeReady(invocation);
                    return { status: "passed", exitCode: 0, transcript: { last_message: "Completed and checked the requested work." } };
                } } }
            }, lock!);
            expect(run.outcome).toBe("passed");
            expect(receivedDirective).toBe(recovery.required_next_action);
            expect(readFirst).toEqual(["operator_guidance", "supervisor_recovery_envelope", "interrupted_attempt"]);
            expect(run.state.supervisor.budget_remaining).toEqual(budget);
            for (const decision of ["reset", "partial_cleanup"] as const) {
                recovery.workspace_decision = recovery.resume_decision.workspace_decision = decision;
                expect((await buildResumedSession(fixture, fixture.graph, [stopped])).session.interrupted_attempts?.size).toBe(0);
            }
            recovery.workspace_decision = recovery.resume_decision.workspace_decision = "preserve";
            recovery.envelope_id = "different-envelope";
            expect((await buildResumedSession(fixture, fixture.graph, [stopped])).session.interrupted_attempts?.size).toBe(0);
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("rejects a missing or redirected worktree before resuming", async () => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-retained-worktree-"));
        try {
            const repo = join(root, "repo");
            const runRoot = join(repo, ".task-runtime", "run");
            await mkdir(repo);
            await initGitRepo(repo);
            const workspace = await initializeWorktreeWorkspace({ run_root: runRoot, repo_sources: { main: repo } });
            const manifest = { run_id: "run", graph_id: "test", launch_profile: "default",
                workspace_backend: workspace.backend, repo_workspaces: workspace.repo_workspaces, nodes: [] };
            const worktree = workspace.repo_workspaces.main!.workspace_path;
            await rename(worktree, worktree + ".saved");
            await expect(resumeWorkspaceFromManifest(manifest, runRoot)).rejects.toThrow("retained worktree");
            await mkdir(worktree);
            await expect(resumeWorkspaceFromManifest(manifest, runRoot)).rejects.toThrow("retained worktree");
            await rm(worktree, { recursive: true });
            await symlink(repo, worktree, "dir");
            await expect(resumeWorkspaceFromManifest(manifest, runRoot)).rejects.toThrow("retained worktree");
            expect(await readFile(join(repo, "README.md"), "utf8")).toBe("seed\n");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it("preserves a passed node when explicit file inputs change after the prior run", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1",
                graph_id: "resume-explicit-input",
                repos: {
                    main: { path: "." }
                },
                defaults: {
                    launch_profile: "default",
                    workspace_backend: "inplace"
                },
                profiles: {
                    default: {}
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "exec",
                            id: "consumer",
                            command: "placeholder",
                            support: {
                                context: [
                                    {
                                        name: "watched",
                                        kind: "workspace_file",
                                        path: "watched.txt",
                                        what: "Pointer evidence used by the node under test.",
                                        why: "This context is required by the test scenario."
                                    }
                                ]
                            },
                            runtime: {
                                repo: "main"
                            }
                        }
                    ]
                }
            },
            async setupRepo(repoDir) {
                await writeFile(join(repoDir, "watched.txt"), "v1\n");
            }
        });
        await writeFile(join(fixture.repoDir, "watched.txt"), "updated\n");
        const selected = fixture.result.attempts[0]!;
        const superseded = { ...selected, execution_id: "superseded", attempt_index: selected.attempt_index + 1 };
        const resumed = await buildResumedSession(fixture, fixture.graph, [selected, superseded]);
        expect(resumed.session.latest_execution_by_compiled_id.get(selected.compiled_id)?.execution_id).toBe(selected.execution_id);
        expect(resumed.session.attempts.by_compiled_id.get(selected.compiled_id)).toEqual([selected]);
        expect(resumed.preserved_node_count).toBe(1);
        expect(resumed.restarted_node_count).toBe(0);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("blocks resume before restarting work when required static context is missing", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1",
                graph_id: "resume-missing-static-context",
                repos: {
                    main: { path: "." }
                },
                defaults: {
                    launch_profile: "default",
                    workspace_backend: "inplace"
                },
                profiles: {
                    default: {}
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "exec",
                            id: "consumer",
                            command: "placeholder",
                            support: {
                                context: [
                                    {
                                        name: "watched",
                                        kind: "workspace_file",
                                        path: "watched.txt",
                                        what: "Required static context.",
                                        why: "Resume should preflight this file before restarting work."
                                    }
                                ]
                            },
                            runtime: {
                                repo: "main"
                            }
                        }
                    ]
                }
            },
            async setupRepo(repoDir) {
                await writeFile(join(repoDir, "watched.txt"), "stable\n");
            }
        });
        await unlink(join(fixture.repoDir, "watched.txt"));
        const resumed = await buildResumedSession(fixture);
        const workspace = await resumeWorkspaceFromManifest(fixture.manifest, fixture.runRoot);
        {
            using lock = await RunWriteLock.tryAcquire(fixture.runRoot);
            const result = await resumeCompiledGraph({
                run_root: fixture.runRoot,
                compiled_graph: fixture.graph,
                repo_sources: {
                    main: fixture.repoDir
                },
                resumed_session: resumed.session,
                prior_events: fixture.result.events,
                workspace,
                previous_status: "failed",
                preserved_node_count: resumed.preserved_node_count,
                restarted_node_count: resumed.restarted_node_count,
                executors: {
                    exec: async () => {
                        throw new Error("executor should not run when resume static context preflight fails");
                    }
                }
            }, lock!);
            expect(result.outcome).toBe("failed");
            expect(result.events).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    type: "run.preflight_failed",
                    payload: expect.objectContaining({
                        reason: "readiness_blocked",
                        message: expect.stringContaining("workspace_file")
                    })
                })
            ]));
        }
        await workspace.cleanup();
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("preserves a passed node when glob contents or matches change after the prior run", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1",
                graph_id: "resume-glob-change",
                repos: {
                    main: { path: "." }
                },
                defaults: {
                    launch_profile: "default",
                    workspace_backend: "inplace"
                },
                profiles: {
                    default: {}
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "exec",
                            id: "consumer",
                            command: "placeholder",
                            support: {
                                context: [
                                    {
                                        name: "docs",
                                        kind: "workspace_glob",
                                        path: "docs/*.md",
                                        what: "Pointer evidence used by the node under test.",
                                        why: "This context is required by the test scenario."
                                    }
                                ]
                            },
                            runtime: {
                                repo: "main"
                            }
                        }
                    ]
                }
            },
            async setupRepo(repoDir) {
                await mkdir(join(repoDir, "docs"), { recursive: true });
                await writeFile(join(repoDir, "docs", "a.md"), "alpha\n");
            }
        });
        await writeFile(join(fixture.repoDir, "docs", "a.md"), "alpha-updated\n");
        await writeFile(join(fixture.repoDir, "docs", "b.md"), "beta\n");
        const resumed = await buildResumedSession(fixture);
        expect(resumed.preserved_node_count).toBe(1);
        expect(resumed.restarted_node_count).toBe(0);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("preserves a passed harnessed node when repo instruction files change", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1",
                graph_id: "resume-instruction-change",
                repos: {
                    main: { path: "." }
                },
                defaults: {
                    launch_profile: "default",
                    workspace_backend: "inplace"
                },
                profiles: {
                    default: {
                        harness: "codex-cli"
                    }
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "agent",
                            id: "implement",
                            intent: {
                                goal: "Write nothing.",
                                acceptance_criteria: ["The node satisfies its acceptance criteria."],
                                constraints: []
                            },
                            runtime: {
                                repo: "main"
                            }
                        }
                    ]
                }
            },
            async setupRepo(repoDir) {
                await mkdir(join(repoDir, ".cursor", "rules"), { recursive: true });
                await writeFile(join(repoDir, "AGENTS.md"), "v1\n");
                await writeFile(join(repoDir, ".cursor", "rules", "review.mdc"), "v1\n");
            }
        });
        await writeFile(join(fixture.repoDir, "AGENTS.md"), "updated\n");
        await writeFile(join(fixture.repoDir, ".cursor", "rules", "review.mdc"), "updated\n");
        const resumed = await buildResumedSession(fixture);
        expect(resumed.preserved_node_count).toBe(1);
        expect(resumed.restarted_node_count).toBe(0);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("preserves passed nodes even when prior attempts are missing context provenance artifacts", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1",
                graph_id: "resume-missing-provenance",
                repos: {
                    main: { path: "." }
                },
                defaults: {
                    launch_profile: "default",
                    workspace_backend: "inplace"
                },
                profiles: {
                    default: {}
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "exec",
                            id: "consumer",
                            command: "placeholder",
                            support: {
                                context: [
                                    {
                                        name: "watched",
                                        kind: "workspace_file",
                                        path: "watched.txt",
                                        what: "Pointer evidence used by the node under test.",
                                        why: "This context is required by the test scenario."
                                    }
                                ]
                            },
                            runtime: {
                                repo: "main"
                            }
                        }
                    ]
                }
            },
            async setupRepo(repoDir) {
                await writeFile(join(repoDir, "watched.txt"), "stable\n");
            }
        });
        const attemptsWithoutProvenance = fixture.result.attempts.map((attempt) => ({
            ...attempt,
            context_provenance_path: undefined
        }));
        const resumed = await buildResumedSession(fixture, fixture.graph, attemptsWithoutProvenance);
        expect(resumed.preserved_node_count).toBe(1);
        expect(resumed.restarted_node_count).toBe(0);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("can reset supervisor budget while preserving compatible passed work", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1",
                graph_id: "resume-reset-supervisor-budget",
                repos: {
                    main: { path: "." }
                },
                defaults: {
                    launch_profile: "default",
                    workspace_backend: "inplace"
                },
                profiles: {
                    default: {}
                },
                supervision: { profile: "supervisor", max_total_interventions: 5 },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "exec",
                            id: "done",
                            command: "placeholder",
                            runtime: {
                                repo: "main"
                            }
                        }
                    ]
                }
            }
        });
        fixture.result.state.supervisor.status = "exhausted";
        fixture.result.state.supervisor.budget_remaining = {
            max_total_interventions: 0
        };
        const resumed = await buildResumedSession(fixture, fixture.graph, fixture.result.attempts, true);
        expect(resumed.preserved_node_count).toBe(1);
        expect(resumed.restarted_node_count).toBe(0);
        expect(resumed.session.supervisor.status).toBe("healthy");
        expect(resumed.session.supervisor.budget_remaining.max_total_interventions).toBe(5);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("restarts passed nodes when the compiled node contract changes", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1",
                graph_id: "resume-compiled-change",
                repos: {
                    main: { path: "." }
                },
                defaults: {
                    launch_profile: "default",
                    workspace_backend: "inplace"
                },
                profiles: {
                    default: {}
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "exec",
                            id: "consumer",
                            command: "placeholder",
                            runtime: {
                                repo: "main"
                            }
                        }
                    ]
                }
            }
        });
        const changedGraph = compileGraph({
            version: "1",
            graph_id: "resume-compiled-change",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default",
                workspace_backend: "inplace"
            },
            profiles: {
                default: {}
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        args: ["--changed"],
                        runtime: {
                            repo: "main"
                        }
                    }
                ]
            }
        });
        const resumed = await buildResumedSession(fixture, changedGraph);
        expect(resumed.preserved_node_count).toBe(0);
        expect(resumed.restarted_node_count).toBe(1);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("restarts passed nodes when the graph intent contract changes", async () => {
        const baseDocument: AuthoredGraphDocument = {
            version: "1",
            graph_id: "resume-intent-change",
            intent: {
                goal: "Ship the original goal.",
                acceptance_criteria: ["Original acceptance criteria."]
            },
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default",
                workspace_backend: "inplace"
            },
            profiles: {
                default: {}
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        runtime: {
                            repo: "main"
                        }
                    }
                ]
            }
        };
        const fixture = await createResumeFixture({ document: baseDocument });
        const changedGraph = compileGraph({
            ...baseDocument,
            intent: {
                goal: "Ship the changed goal.",
                acceptance_criteria: ["Changed acceptance criteria."]
            }
        });
        const resumed = await buildResumedSession(fixture, changedGraph);
        expect(resumed.preserved_node_count).toBe(0);
        expect(resumed.restarted_node_count).toBe(1);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("restarts passed agent nodes and downstream dependents when prompt support changes", async () => {
        const fixture = await createResumeFixture({
            document: {
                version: "1",
                graph_id: "resume-agent-support-change",
                repos: {
                    main: { path: "." }
                },
                defaults: {
                    launch_profile: "default",
                    workspace_backend: "inplace"
                },
                profiles: {
                    default: {
                        harness: "codex-cli"
                    }
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "agent",
                            id: "producer",
                            intent: {
                                goal: "Produce the upstream result.",
                                acceptance_criteria: ["The producer passes."],
                                constraints: []
                            },
                            runtime: {
                                repo: "main"
                            }
                        },
                        {
                            type: "agent",
                            id: "consumer",
                            intent: {
                                goal: "Consume the upstream result.",
                                acceptance_criteria: ["The consumer passes."],
                                constraints: []
                            },
                            runtime: {
                                repo: "main"
                            }
                        }
                    ]
                }
            }
        });
        const changedGraph = structuredClone(fixture.graph);
        const producer = changedGraph.nodes.find((node) => node.authored_id === "producer");
        expect(producer?.kind).toBe("agent");
        if (producer?.kind === "agent") {
            producer.tools = [
                {
                    callable_name: "fixture-tool",
                    description: "Prompt-visible managed tool.",
                    executable_path: "/tmp/fixture-tool",
                    config: { mode: "changed" },
                    credentials: [],
                    source: {
                        kind: "plugin",
                        alias: "fixture",
                        tool: "inspect",
                        plugin_root: "/tmp/fixture-plugin",
                        declared_at: "registry",
                        declaration_path: "tools.fixture_tool"
                    }
                }
            ];
            producer.skills = [
                {
                    ref: "team/review",
                    source_alias: "team",
                    name: "review",
                    description: "Prompt-visible skill.",
                    path: "/tmp/skills/team/review/SKILL.md"
                }
            ];
            producer.cli = [
                {
                    cmd: "jq",
                    description: "Prompt-visible CLI hint."
                }
            ];
        }
        const resumed = await buildResumedSession(fixture, changedGraph);
        expect(resumed.preserved_node_count).toBe(0);
        expect(resumed.restarted_node_count).toBe(2);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });
    it("restarts completed deep-work internals when phase prompt inputs change", async () => {
        const baseDocument: AuthoredGraphDocument = {
            version: "1",
            graph_id: "resume-deep-work-phase-change",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default",
                workspace_backend: "inplace"
            },
            profiles: {
                default: {
                    harness: "codex-cli"
                }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "pattern_deep_work",
                        id: "deep_work",
                        intent: {
                            goal: "Complete the deep work fixture.",
                            acceptance_criteria: ["The fixture passes."],
                            constraints: []
                        },
                        runtime: {
                            repo: "main"
                        },
                        completion: {
                            max_cycles: 1,
                            pass_threshold: 1,
                            criteria: [
                                {
                                    id: "fixture_command",
                                    kind: "command",
                                    command: "true",
                                    weight: 1,
                                    required: true
                                }
                            ]
                        }
                    }
                ]
            }
        };
        const fixture = await createResumeFixture({ document: baseDocument });
        const changedGraph = compileGraph({
            ...baseDocument,
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        ...baseDocument.graph.steps[0],
                        phases: {
                            execute: {
                                intent: {
                                    goal: "Record the exact evidence map in work notes."
                                }
                            }
                        }
                    }
                ]
            }
        });
        const resumed = await buildResumedSession(fixture, changedGraph);
        expect(resumed.restarted_node_count).toBeGreaterThan(0);
        expect(resumed.preserved_node_count).toBeLessThan(fixture.graph.nodes.length);
        await rm(fixture.tempRoot, { recursive: true, force: true });
    });

    it("restarts completed work-list deep-work items when item phase prompt inputs change", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-runtime-work-list-phase-resume-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);

        const baseDocument: AuthoredGraphDocument = {
            version: "1",
            graph_id: "resume-work-list-item-phase-change",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default",
                workspace_backend: "inplace"
            },
            profiles: {
                default: {
                    harness: "codex-cli"
                }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "pattern_work_list",
                        id: "deliver",
                        intent: {
                            goal: "Complete the work-list phase resume fixture.",
                            acceptance_criteria: ["The fixture item is completed."],
                            constraints: []
                        },
                        runtime: {
                            repo: "main"
                        },
                        work_list: {
                            planning_goal: "Plan the single fixture item.",
                            item_guidance: {
                                what_counts_as_one_item: "One bounded fixture item.",
                                done_when: ["The item handoff and validation evidence are present."]
                            },
                            item_worker: {
                                kind: "deep_work",
                                phases: {
                                    execute: {
                                        intent: {
                                            goal: "Record the baseline execute-phase evidence."
                                        }
                                    }
                                },
                                completion: {
                                    max_cycles: 1,
                                    pass_threshold: 1,
                                    criteria: [
                                        {
                                            id: "fixture_rubric",
                                            kind: "rubric",
                                            target: "item_handoff",
                                            rubric: "The item result proves the fixture item is complete.",
                                            weight: 1,
                                            required: true
                                        }
                                    ]
                                }
                            }
                        }
                    },
                    { type: "exec", id: "final_gate", command: process.execPath, args: ["-e", "process.exit(1)"] }
                ]
            }
        };
        const graph = compileGraph(baseDocument);
        const result = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: {
                main: repoDir
            },
            harnesses: {
                "codex-cli": createWorkListResumeHarness()
            }
        });
        expect(result.outcome).toBe("failed");
        const manifest = await readExecutionManifest(runRoot);
        const changedGraph = compileGraph({
            ...baseDocument,
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        ...baseDocument.graph.steps[0],
                        work_list: {
                            ...baseDocument.graph.steps[0].work_list,
                            item_worker: {
                                ...baseDocument.graph.steps[0].work_list.item_worker,
                                phases: {
                                    execute: {
                                        intent: {
                                            goal: "Record the changed execute-phase evidence."
                                        }
                                    }
                                }
                            }
                        }
                    }
                ]
            }
        });
        const resumed = await createResumedRuntimeSession({
            run_root: runRoot,
            prior_graph: graph,
            graph: changedGraph,
            manifest,
            prior_state: result.state,
            attempts: result.attempts,
            events: result.events
        });
        const runItemsNode = changedGraph.nodes.find((node) =>
            node.authored_id.endsWith("__managed__pattern_work_list__run_items")
        );
        expect(runItemsNode).toBeDefined();
        expect(resumed.session.node_statuses.get(runItemsNode!.compiled_id)).toBe("pending");
        expect(resumed.restarted_node_count).toBeGreaterThan(0);
        expect(resumed.preserved_node_count).toBeLessThan(graph.nodes.length);

        {
            using lock = await RunWriteLock.tryAcquire(runRoot);
            const finished = await resumeCompiledGraph({
                run_root: runRoot, compiled_graph: changedGraph, repo_sources: { main: repoDir },
                workspace: await resumeWorkspaceFromManifest(manifest, runRoot),
                resumed_session: resumed.session, prior_events: result.events, previous_status: result.outcome,
                preserved_node_count: resumed.preserved_node_count, restarted_node_count: resumed.restarted_node_count,
                harnesses: { "codex-cli": createWorkListResumeHarness() }
            }, lock!);
            expect(finished.outcome).toBe("passed");
            const executions = finished.attempts.filter(attempt => attempt.metadata.managed_phase === "work_list_item_execute");
            expect(executions).toHaveLength(2);
        }

        await rm(tempRoot, { recursive: true, force: true });
    });
});
