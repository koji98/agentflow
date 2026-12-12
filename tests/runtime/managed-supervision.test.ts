import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AuthoredGraphDocument } from "../../src/graph/authored.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import { getHarnessCapabilities } from "../../src/graph/harness_capabilities.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import { resolveExecutionRuntimeCompletionPacketPath } from "../../src/artifacts/paths.js";
import { RunWriteLock } from "../../src/artifacts/owner.js";
import { readExecutionManifest } from "../../src/artifacts/reader.js";
import { resumeCompiledGraph, runCompiledGraph } from "../../src/runtime/core/engine.js";
import { createResumedRuntimeSession } from "../../src/runtime/resume.js";
import { resumeWorkspaceFromManifest } from "../../src/runtime/workspace/resume.js";
import type { AgentInvocation, HarnessAdapter } from "../../src/runtime/harness/types.js";
import { markInvocationRuntimeReady, projectCoverage } from "../helpers/agentflow-runtime.js";
import { createPassingDeliveryHarness } from "../helpers/delivery-curation.js";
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
    const normalized = normalizeAuthoredGraphDocument(withNodeIntentDefaults(document));
    expect(normalized.diagnostics).toEqual([]);
    const launch = resolveLaunchConfig(normalized.document!);
    const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes);
    expect(compilation.diagnostics).toEqual([]);
    return compilation.compiled_graph!;
}
function harnessOk(invocation: AgentInvocation, lastMessage = "agent done"): Awaited<ReturnType<HarnessAdapter["run"]>> {
    void invocation;
    return {
        status: "passed",
        exitCode: 0,
        transcript: { last_message: lastMessage }
    };
}
function buildHarness(override?: (invocation: AgentInvocation) => Promise<Awaited<ReturnType<HarnessAdapter["run"]>> | undefined>): HarnessAdapter {
    const deliveryHarness = createPassingDeliveryHarness("codex-cli");
    return {
        kind: "codex-cli",
        capabilities: getHarnessCapabilities("codex-cli")!,
        async run(invocation) {
            if (invocation.promptKind === "delivery_curator") {
                return deliveryHarness.run(invocation);
            }

            if (invocation.promptKind === "supervisor_evidence") {
                return harnessOk(invocation, JSON.stringify({
                    claims: ["Managed completion failed because the required criterion still fails."],
                    retry_guidance: ["Make a material task change before retrying the gate."],
                    conflicts: [],
                    confidence: "high"
                }));
            }
            const resultOverride = await override?.(invocation);
            if (resultOverride) return resultOverride;
            if (invocation.promptKind === "outcome_verification") {
                return harnessOk(invocation, [
                    "```json",
                    JSON.stringify({
                        passed: true,
                        summary: "Private managed helper output is sufficient for the lowered node contract.",
                        ...projectCoverage(invocation),
                        findings: []
                    }),
                    "```"
                ].join("\n"));
            }
            if (invocation.managedPrompt?.phase === "plan") {
                await writeFile(join(invocation.outputDir, "plan.md"), [
                    "Task target",
                    "Plan the current task attempt.",
                    "",
                    "Current state",
                    "The required managed criterion still needs execution evidence.",
                    "",
                    "Gap",
                    "The current result does not satisfy the required criterion.",
                    "",
                    "Execution plan",
                    "always_fail requires a passing command result.",
                    "",
                    "Validation plan",
                    "Run the managed completion criteria after execution.",
                    "",
                    "Expected material change",
                    "Produce evidence that changes the required criterion outcome.",
                    "",
                    "Remaining gap",
                    "The required criterion will remain unresolved until execution produces passing evidence.",
                    "",
                    "Risks or constraints",
                    "Stay inside the authored graph contract."
                ].join("\n"), "utf8");
            }
            if (invocation.managedPrompt?.phase === "execute") {
                await writeFile(join(invocation.outputDir, "work-notes.md"), [
                    "Plan.md use",
                    "Used plan.md as guidance; no deviations from plan.md were needed.",
                    "",
                    "What changed",
                    "Changed nothing useful.",
                    "",
                    "Validation attempted",
                    "The managed completion criteria ran after execution.",
                    "",
                    "Criterion evidence map",
                    "always_fail still lacks passing evidence.",
                    "",
                    "Remaining risks",
                    "The required command criterion is still failing."
                ].join("\n"), "utf8");
                await writeFile(join(invocation.outputDir, "draft-summary.md"), "Draft summary.\n", "utf8");
                await writeFile(join(invocation.outputDir, "draft-packet.json"), "{\"status\":\"draft\"}\n", "utf8");
            }
            await writeFile(join(invocation.outputDir, "agent-response.md"), "done\n", "utf8");
            const result = harnessOk(invocation);
            await markInvocationRuntimeReady(invocation, result);
            return result;
        },
        async cancel() {
            return;
        }
    };
}
describe("managed supervision monitoring", () => {
    it("persists progress emitted by a custom executor against the running managed attempt", async () => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-managed-progress-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const graph = compileGraph({
                version: "1", graph_id: "progress",
                intent: { goal: "Record progress while work runs.", acceptance_criteria: ["Updates identify the plan attempt."] },
                repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" },
                profiles: {
                    default: { harness: "codex-cli", sandbox: "workspace-write" },
                    supervisor: { harness: "codex-cli", sandbox: "read-only" }
                },
                supervision: { profile: "supervisor", max_total_interventions: 0 },
                graph: { type: "sequence", id: "root", steps: [{
                    type: "pattern_deep_work", id: "work", runtime: { repo: "main" },
                    completion: { max_cycles: 1, pass_threshold: 1, criteria: [
                        { id: "smoke", kind: "command", command: "node --version", required: true, weight: 1 }
                    ] }
                }] }
            });
            const controller = new AbortController();
            const details = {
                phase: "review", status: "reviewing", summary: "Checking acceptance evidence.",
                item_id: "first", criterion_id: "smoke", attempt: 0, max_attempts: 2
            };
            const run = await runCompiledGraph({
                run_root: join(root, "run"), compiled_graph: graph, repo_sources: { main: repo },
                signal: controller.signal, harnesses: { "codex-cli": buildHarness() },
                executors: { agent: async ({ emit_managed_progress }) => {
                    await emit_managed_progress!({ status: "opening" });
                    await emit_managed_progress!(details);
                    controller.abort();
                    return { status: "canceled", result: {}, stdout: "", stderr: "" };
                } }
            });
            expect(run.outcome).toBe("canceled");
            const attempt = run.attempts.find((item) => item.kind === "agent")!;
            const updates = run.events.filter((event) => event.type === "managed.progress" && event.execution_id === attempt.execution_id);
            const opening = updates.find((event) => (event.payload as { status: string }).status === "opening");
            expect(opening?.payload).toEqual({
                status: "opening", managed_kind: "pattern_deep_work", managed_authored_id: "work", phase: expect.stringMatching(/plan/)
            });
            expect(updates).toContainEqual(expect.objectContaining({
                compiled_id: attempt.compiled_id, execution_id: attempt.execution_id,
                payload: { managed_kind: "pattern_deep_work", managed_authored_id: "work", ...details }
            }));
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it("escalates repeated no-delta deep-work stalls before exhausting all cycles", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-managed-stall-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = compileGraph({
            version: "1",
            graph_id: "managed-stall",
            intent: {
                goal: "Exercise managed stall detection.",
                acceptance_criteria: ["Repeated no-delta managed failures are supervisor-visible before cycle exhaustion."]
            },
            supervision: {
                profile: "supervisor",
                max_total_interventions: 0
            },
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: {
                default: { harness: "codex-cli", sandbox: "workspace-write" },
                supervisor: { harness: "codex-cli", sandbox: "read-only" }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "pattern_deep_work",
                        id: "ship_work",
                        intent: {
                            goal: "Do managed work.",
                            acceptance_criteria: ["The required managed criterion passes."],
                            constraints: []
                        },
                        completion: {
                            max_cycles: 3,
                            pass_threshold: 1,
                            criteria: [
                                {
                                    id: "always_fail",
                                    kind: "command",
                                    command: "exit 1",
                                    weight: 1,
                                    required: true
                                }
                            ]
                        },
                        runtime: {
                            repo: "main",
                            profile: "default"
                        }
                    }
                ]
            }
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": buildHarness() }
        });
        expect(run.outcome).toBe("failed");
        const gateAttempts = run.attempts.filter((attempt) => attempt.authored_id.includes("completion_gate"));
        expect(gateAttempts).toHaveLength(2);
        const stalled = run.events.find((event) => event.type === "managed.progress" &&
            typeof event.payload === "object" &&
            event.payload !== null &&
            (event.payload as {
                phase?: string;
            }).phase === "stalled_without_delta");
        expect(stalled?.payload).toEqual(expect.objectContaining({
            status: "stalled_without_delta",
            blocking_criteria: ["always_fail"]
        }));
        expect(run.events.some((event) => event.type === "managed.progress" &&
            typeof event.payload === "object" &&
            event.payload !== null &&
            (event.payload as {
                phase?: string;
            }).phase === "repeat_exhausted")).toBe(false);
        await rm(tempRoot, { recursive: true, force: true });
    });
    it.each([
        { scenario: "a repeated input with rewritten findings", recurring: true, gateRetries: false },
        { scenario: "distinct inputs under the same requirement", recurring: false, gateRetries: false },
        { scenario: "a scorecard failure after the worker passed verification", recurring: false, gateRetries: true }
    ])("carries failed Deep Work cases forward with $scenario", async ({ recurring, gateRetries }) => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-managed-verifier-stall-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const requirement = "The report retains all fields in each exported row.";
            const graph = compileGraph({
                version: "1", graph_id: "managed-verifier-stall",
                intent: { goal: "Export a complete report.", acceptance_criteria: [requirement] },
                repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" },
                profiles: {
                    default: { harness: "codex-cli", sandbox: "workspace-write" },
                    supervisor: { harness: "codex-cli", sandbox: "read-only" }
                },
                supervision: { profile: "supervisor", max_total_interventions: 3 },
                graph: { type: "sequence", id: "root", steps: [{
                    type: "pattern_deep_work", id: "export_report", runtime: { repo: "main" },
                    completion: { max_cycles: 4, pass_threshold: 1, criteria: [
                        { id: "smoke", kind: "command", command: gateRetries ? "test -f report-ready" : "exit 0", required: true, weight: 1 }
                    ] }
                }] }
            });
            const cases = [
                { input: "Export a row with an empty middle field.", evidence: "The formatter dropped the blank column." },
                { input: "Export a row with an empty first field.", evidence: "The row lost its leading cell." },
                { input: "Export a row with an empty final field.", evidence: "The trailing cell is missing from the output." }
            ];
            const rewrittenObservations = [
                "The formatter dropped the blank column.",
                "The blank cell in the middle disappeared.",
                "The exported row skipped its empty second field."
            ];
            const replayedCases: string[][] = [];
            let verdictCount = 0;
            const harness = buildHarness(async invocation => {
                if (invocation.managedPrompt?.phase === "execute") {
                    const path = join(dirname(invocation.contextManifestPath!), "repair-witnesses.json");
                    const handoff = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
                        if (error.code !== "ENOENT") throw error;
                        return undefined;
                    });
                    replayedCases.push(handoff ? JSON.parse(handoff).current_node.map((row: { input: string }) => row.input) : []);
                    if (gateRetries && verdictCount === 2) await writeFile(join(repo, "report-ready"), "ready\n");
                }
                if (invocation.promptKind !== "outcome_verification" || !invocation.executionId.includes("__generate_validate__")) return;
                const round = verdictCount++;
                if (!recurring && round >= (gateRetries ? 1 : 2)) {
                    return harnessOk(invocation, JSON.stringify({
                        passed: true,
                        summary: "The recorded export cases pass.",
                        findings: [],
                        rechecks: cases.slice(0, gateRetries ? 1 : 2).map((item, index) => ({
                            id: `W${index + 1}`, input: item.input, status: "satisfied",
                            observed: "The expected report content is present.", evidence: "The export fixture passed."
                        }))
                    }));
                }
                const example = cases[round % cases.length]!;
                const evidence = recurring ? rewrittenObservations[round % rewrittenObservations.length]! : example.evidence;
                return harnessOk(invocation, JSON.stringify({
                    passed: false,
                    summary: evidence,
                    findings: [{
                        severity: "blocker",
                        category: recurring && round % 2 ? "formatting_error" : "incorrect_output",
                        evidence,
                        recommendation: "Preserve empty fields in the exported row.",
                        witness: {
                            criterion: requirement, input: recurring ? cases[0]!.input : example.input,
                            expected: "Every field remains in its original position.",
                            observed: evidence
                        }
                    }]
                }));
            });
            const run = await runCompiledGraph({
                run_root: join(root, "run"), compiled_graph: graph, repo_sources: { main: repo },
                harnesses: { "codex-cli": harness }
            });
            expect(run.outcome).toBe(recurring ? "failed" : "passed");
            expect(run.events.filter(event => event.type === "repeat.iteration.started")).toHaveLength(recurring ? 2 : 3);
            expect(run.events.filter(event => event.type === "supervisor.retry_scheduled")).toHaveLength(recurring ? 1 : 0);
            const priorInputs = cases.slice(0, recurring || gateRetries ? 1 : 2).map(example => example.input);
            expect(replayedCases).toEqual([[], [cases[0]!.input], priorInputs]);
            if (!recurring) expect(run.state.repair_witnesses).toBeUndefined();
            const verdictPrompt = await readFile(join(
                run.attempts.filter(attempt => attempt.authored_id.endsWith("__generate_validate")).at(-1)!.execution_dir,
                "human-debug", "verifier", "prompt.md"
            ), "utf8");
            for (const input of priorInputs) expect(verdictPrompt).toContain(input);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it("regrades every deep-work criterion against the supervised repair in the exhausted cycle", async () => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-repaired-scorecard-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const graph = compileGraph({
                version: "1", graph_id: "repaired-scorecard", repos: { main: { path: "." } },
                defaults: { workspace_backend: "inplace" },
                supervision: { profile: "supervisor", max_total_interventions: 1 },
                profiles: { default: { harness: "codex-cli", sandbox: "workspace-write" } },
                graph: { type: "sequence", id: "root", steps: [{
                    type: "pattern_deep_work", id: "export_report", runtime: { repo: "main" },
                    completion: { max_cycles: 1, pass_threshold: 1, criteria: [
                        { id: "compatibility", kind: "command", command: "test -f README.md", required: true, weight: 0.5 },
                        { id: "report", kind: "command", command: "test -f report-ready", required: true, weight: 0.5 }
                    ] }
                }] }
            });
            const harness = buildHarness(async invocation => {
                if (invocation.managedPrompt?.phase === "execute" && invocation.supervisorRecoveryEnvelope) {
                    await writeFile(join(repo, "report-ready"), "ready\n");
                }
                return undefined;
            });
            const run = await runCompiledGraph({
                run_root: join(root, "run"), compiled_graph: graph, repo_sources: { main: repo },
                harnesses: { "codex-cli": harness }
            });
            expect(run.outcome).toBe("passed");
            const criteria = run.attempts.filter(attempt => attempt.authored_id.includes("__criterion_"));
            expect(criteria).toHaveLength(4);
            expect(criteria.every(attempt => attempt.iteration_index === 1)).toBe(true);
            const gates = run.attempts.filter(attempt => attempt.authored_id.endsWith("__completion_gate"));
            expect(gates.map(attempt => attempt.outcome)).toEqual(["failed", "passed"]);
        } finally { await rm(root, { recursive: true, force: true }); }
    });
    it.each(["repair", "interrupted", "regression", "downstream exec"])("bounds final project repair for Deep Work (%s)", async mode => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-deep-project-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const criterion = "The report contains both sections.";
            const repairable = mode !== "downstream exec";
            const accepted = repairable && mode !== "regression";
            const graph = compileGraph({
                version: "1", graph_id: "deep-project", repos: { main: { path: "." } },
                intent: { goal: "Publish the report.", acceptance_criteria: [criterion] },
                defaults: { workspace_backend: "inplace" },
                supervision: { profile: "supervisor", max_total_interventions: 1 },
                profiles: { default: { harness: "codex-cli", sandbox: "workspace-write" } },
                graph: { type: "sequence", id: "root", steps: [{
                    type: "pattern_deep_work", id: "publish_report", runtime: { repo: "main" },
                    completion: { max_cycles: 1, pass_threshold: 1, criteria: [
                        { id: "exists", kind: "command", command: "test -f report", required: true, weight: 0.5 },
                        { id: "nonempty", kind: "command", command: "test -s report", required: true, weight: 0.5 }
                    ] }
                }, { type: "check", id: "inspect", check_kind: "deterministic", command: "true" },
                ...(!repairable ? [{ type: "exec" as const, id: "send", command: "true" }] : [])] }
            });
            const owner = graph.nodes.find(node => node.managed_prompt?.phase === "execute")!;
            const targets: string[][] = [];
            const harness = buildHarness(async invocation => {
                const report = join(repo, "report");
                if (invocation.managedPrompt?.phase === "execute") {
                    const repaired = mode === "regression" ? "" : "first and second";
                    await writeFile(report, invocation.supervisorRecoveryEnvelope ? repaired : "first");
                }
                if (!invocation.executionId.startsWith("project-review-")) return;
                const index = JSON.parse(await readFile(invocation.contextPacketPath, "utf8"));
                targets.push(index.acceptance.repair_targets);
                if (await readFile(report, "utf8") === "first") {
                    return harnessOk(invocation, JSON.stringify({
                        passed: false, summary: "Missing the second section.", repair_node: owner.compiled_id,
                        findings: [{ severity: "blocker", category: "incorrect_output", evidence: "Only the first section exists.",
                            recommendation: "Restore the second section.",
                            witness: { criterion, input: "report", expected: "first and second", observed: "first" } }]
                    }));
                }
                return harnessOk(invocation, JSON.stringify({
                    passed: true, summary: "Both sections are present.", ...projectCoverage(invocation), findings: [],
                    rechecks: [{ id: "W1", input: "report", status: "satisfied", observed: "Both sections are present.",
                        evidence: "The report contains first and second." }]
                }));
            });
            const options = { run_root: join(root, "run"), compiled_graph: graph, repo_sources: { main: repo },
                harnesses: { "codex-cli": harness } };
            const controller = new AbortController();
            let run = await runCompiledGraph({ ...options, signal: controller.signal, on_event: event => {
                if (event.type === "supervisor.retry_scheduled" && mode === "interrupted") controller.abort();
            } });
            if (mode === "interrupted") {
                expect(run.outcome).toBe("canceled");
                const manifest = await readExecutionManifest(run.run_root);
                const resumed = await createResumedRuntimeSession({
                    run_root: run.run_root, graph, prior_graph: graph, manifest,
                    prior_state: run.state, attempts: run.attempts, events: run.events
                });
                using lock = await RunWriteLock.tryAcquire(run.run_root);
                run = await resumeCompiledGraph({
                    ...options, resumed_session: resumed.session, previous_status: "canceled", prior_events: run.events,
                    workspace: await resumeWorkspaceFromManifest(manifest, run.run_root),
                    preserved_node_count: resumed.preserved_node_count, restarted_node_count: resumed.restarted_node_count
                }, lock!);
            }
            expect(targets).toHaveLength(accepted ? 2 : 1);
            for (const ids of targets) expect(ids).toEqual(repairable ? [owner.compiled_id] : []);
            expect(run.outcome).toBe(accepted ? "passed" : "failed");
            expect(run.state.supervisor.intervention_count).toBe(repairable ? 1 : 0);
            expect(run.state.supervisor.budget_remaining.max_total_interventions).toBe(repairable ? 0 : 1);
            expect(run.events.filter(event => event.type === "repeat.iteration.started")).toHaveLength(1);
            for (const node of graph.nodes) {
                const starts = run.events.filter(event => event.type === "node.started" && event.compiled_id === node.compiled_id);
                const rerun = node.repeat_scope_id ? repairable && node.managed_prompt?.phase !== "plan" : accepted;
                expect(starts, node.authored_id).toHaveLength(rerun ? 2 : 1);
                if (node.repeat_scope_id) expect(starts.every(event => event.iteration_index === 1)).toBe(true);
            }
            if (accepted) {
                const publication = run.attempts.filter(a => a.authored_id === "publish_report").at(-1)!;
                const packet = JSON.parse(await readFile(publication.artifacts.packet!, "utf8"));
                expect(packet.work_notes_path).toBe(run.attempts.filter(a => a.compiled_id === owner.compiled_id).at(-1)!.artifacts.work_notes);
                expect(packet.completion_scorecard_path).toBe(run.attempts.filter(a => a.authored_id.endsWith("__completion_gate")).at(-1)!.artifacts.completion_scorecard);
            }
        } finally { await rm(root, { recursive: true, force: true }); }
    });
    it("emits managed completion evidence and invokes supervisor when a deep-work loop exhausts", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-managed-supervision-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = compileGraph({
            version: "1",
            graph_id: "managed-supervision",
            intent: {
                goal: "Exercise managed supervision.",
                acceptance_criteria: ["Managed completion failures are supervisor-visible."]
            },
            supervision: {
                profile: "supervisor",
                max_total_interventions: 1
            },
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: {
                default: { harness: "codex-cli", sandbox: "workspace-write" },
                supervisor: { harness: "codex-cli", sandbox: "read-only" }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "pattern_deep_work",
                        id: "ship_work",
                        intent: {
                            goal: "Do managed work.",
                            acceptance_criteria: ["The required managed criterion passes."],
                            constraints: []
                        },
                        completion: {
                            max_cycles: 1,
                            pass_threshold: 1,
                            criteria: [
                                {
                                    id: "always_fail",
                                    kind: "command",
                                    command: "exit 1",
                                    weight: 1,
                                    required: true
                                }
                            ]
                        },
                        runtime: {
                            repo: "main",
                            profile: "default"
                        }
                    }
                ]
            }
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": buildHarness() }
        });
        expect(run.outcome).toBe("failed");
        const exhausted = run.events.find((event) => event.type === "managed.progress" &&
            typeof event.payload === "object" &&
            event.payload !== null &&
            (event.payload as {
                phase?: string;
            }).phase === "repeat_exhausted");
        expect(exhausted?.payload).toEqual(expect.objectContaining({
            completion_status: "incomplete",
            managed_summary: expect.objectContaining({
                managed_kind: "pattern_deep_work",
                failing_required_criteria: ["always_fail"],
                blocking_criteria: ["always_fail"],
                ready_for_publish: false
            })
        }));
        const supervisorDecision = run.events.find((event) => event.type === "supervisor.decision");
        expect(supervisorDecision?.payload).toEqual(expect.objectContaining({
            classification: "completion_contract_failure",
            action: "run_diagnostic",
            capability: "diagnosis",
            target_compiled_id: expect.stringContaining("generate_validate")
        }));
        const gateAttempt = run.attempts.find((attempt) => attempt.authored_id.includes("completion_gate") &&
            attempt.metadata?.completion &&
            attempt.metadata.completion.completion_status === "incomplete");
        expect(gateAttempt).toBeDefined();
        const packet = JSON.parse(await readFile(resolveExecutionRuntimeCompletionPacketPath(gateAttempt!.execution_dir), "utf8")) as {
            managed: {
                blocking_criteria?: string[];
            };
            blocking_reasons: string[];
        };
        expect(packet.managed.blocking_criteria).toEqual(["always_fail"]);
        expect(packet.blocking_reasons.join("\n")).toContain("Managed completion is not publish-ready");
        await rm(tempRoot, { recursive: true, force: true });
    });
});
