import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AuthoredGraphDocument } from "../../src/graph/authored.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import { getHarnessCapabilities } from "../../src/graph/harness_capabilities.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import type { RuntimeEventType } from "../../src/runtime/events.js";
import type { HarnessAdapter } from "../../src/runtime/harness/types.js";
import { listProjectedRuns, projectNodeDetail, projectNodeLogs, projectRunEvents, projectRunSnapshot, readProjectedArtifact } from "../../src/artifacts/projection.js";
import { executeCli } from "../../src/cli/index.js";
import { ArtifactWriter } from "../../src/artifacts/writer.js";
import { createRunOwnerRecord, RunWriteLock } from "../../src/artifacts/owner.js";
import { resolveExecutionArtifactsDirectory } from "../../src/artifacts/paths.js";
import { readRunEvents, readRunExecutionAttempts, readRunRecord, readRunState } from "../../src/artifacts/reader.js";
import { runCompiledGraph } from "../../src/runtime/core/engine.js";
import { markExecutorRuntimeReady } from "../helpers/agentflow-runtime.js";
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
    const documentWithDefaults = withNodeIntentDefaults(document);
    const normalized = normalizeAuthoredGraphDocument({
        intent: {
            goal: `Project ${document.graph_id}.`,
            acceptance_criteria: ["Projection exposes durable run state."]
        },
        ...documentWithDefaults
    });
    expect(normalized.diagnostics).toEqual([]);
    const launch = resolveLaunchConfig(normalized.document!);
    const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes);
    expect(compilation.diagnostics).toEqual([]);
    expect(compilation.compiled_graph).toBeDefined();
    return {
        launch,
        graph: compilation.compiled_graph!
    };
}
async function writeJson(filePath: string, payload: unknown): Promise<void> {
    await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}
async function pathExists(path: string): Promise<boolean> {
    try {
        await access(path);
        return true;
    }
    catch {
        return false;
    }
}
function countNodeStatuses(nodeStatuses: Record<string, string>) {
    return Object.values(nodeStatuses).reduce((counts, status) => {
        counts.total += 1;
        counts[status as keyof typeof counts] += 1;
        return counts;
    }, {
        total: 0,
        pending: 0,
        ready: 0,
        running: 0,
        passed: 0,
        failed: 0,
        blocked: 0,
        canceled: 0,
        skipped: 0
    });
}
async function createFixtureRun(onDeliveryStarted?: (runRoot: string) => Promise<void>) {
    const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-projection-"));
    const repoDir = join(tempRoot, "repo");
    const runsRoot = join(tempRoot, ".task-runtime", "runs");
    const runRoot = join(runsRoot, "projection-fixture");
    const graphPath = join(tempRoot, "agentflow.graph.json");
    await mkdir(repoDir, { recursive: true });
    await initGitRepo(repoDir);
    const document: AuthoredGraphDocument = {
        version: "1",
        graph_id: "projection-fixture",
        repos: {
            main: {
                path: "repo"
            }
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
                    id: "inspect",
                    intent: {
                        goal: "Inspect the repository.",
                        acceptance_criteria: ["The node satisfies its acceptance criteria."],
                        constraints: []
                    },
                    artifacts: {
                        notes: {
                            from: "output_dir",
                            path: "notes.md",
                            description: "Test artifact produced at notes.md."
                        }
                    }
                },
                {
                    type: "repeat",
                    id: "repair-loop",
                    max_attempts: 2,
                    body: {
                        type: "sequence",
                        id: "repair-body",
                        steps: [
                            {
                                type: "agent",
                                id: "apply-fix",
                                intent: {
                                    goal: "Apply the fix.",
                                    acceptance_criteria: ["The node satisfies its acceptance criteria."],
                                    constraints: []
                                },
                                artifacts: {
                                    patch: {
                                        from: "output_dir",
                                        path: "patch.md",
                                        description: "Test artifact produced at patch.md."
                                    }
                                }
                            },
                            {
                                type: "check",
                                id: "verify-fix",
                                check_kind: "deterministic",
                                command: "placeholder",
                                artifacts: {
                                    verification: {
                                        from: "output_dir",
                                        path: "verification.json",
                                        description: "Test artifact produced at verification.json."
                                    }
                                }
                            }
                        ]
                    },
                    until: {
                        node: "verify-fix"
                    }
                },
                {
                    type: "exec",
                    id: "finalize",
                    command: "placeholder",
                    support: {
                        context: [
                            {
                                kind: "artifact",
                                ref: "verify-fix.verification",
                                name: "verification",
                                iteration: "latest_passed",
                                what: "Pointer evidence used by the node under test.",
                                why: "This context is required by the test scenario."
                            }
                        ]
                    }
                }
            ]
        }
    };
    await writeFile(graphPath, `${JSON.stringify(document, null, 2)}\n`);
    const { graph } = compileGraph(document);
    let repairAttempts = 0;
    const deliveryHarness = createPassingDeliveryHarness();
    const run = await runCompiledGraph({
        run_root: runRoot,
        on_event: async event => {
            if (event.type === "delivery.curation.started") await onDeliveryStarted?.(runRoot);
        },
        compiled_graph: graph,
        authored_graph: document,
        repo_sources: {
            main: repoDir
        },
        harnesses: {
            "codex-cli": deliveryHarness
        },
        executors: {
            agent: async (context) => {
                const { node, execution_dir, workspace_path } = context;
                if (node.authored_id === "inspect") {
                    await writeFile(join(resolveExecutionArtifactsDirectory(execution_dir), "notes.md"), "inspection complete\n");
                    const result = {
                        status: "passed",
                        outcome: "passed",
                        result: {
                            inspected: true
                        },
                        stdout: "inspection complete\n",
                        stderr: ""
                    };
                    await markExecutorRuntimeReady(context, result);
                    return result;
                }
                repairAttempts += 1;
                await writeFile(join(workspace_path, "repair-counter.txt"), `${repairAttempts}\n`);
                await writeFile(join(resolveExecutionArtifactsDirectory(execution_dir), "patch.md"), `repair attempt ${repairAttempts}\n`);
                const result = {
                    status: "passed",
                    outcome: "passed",
                    result: {
                        repairAttempts
                    },
                    stdout: `repair attempt ${repairAttempts}\n`,
                    stderr: ""
                };
                await markExecutorRuntimeReady(context, result);
                return result;
            },
            check: async ({ workspace_path }) => {
                const currentCounter = Number((await readFile(join(workspace_path, "repair-counter.txt"), "utf8")).trim());
                const passed = currentCounter >= 2;
                return {
                    status: passed ? "passed" : "failed",
                    outcome: passed ? "passed" : "failed",
                    result: {
                        passed,
                        currentCounter
                    },
                    stdout: JSON.stringify({
                        passed,
                        currentCounter
                    }),
                    stderr: "",
                    check: {
                        check_kind: "deterministic",
                        passed,
                        summary: passed ? "verification passed" : "retry required"
                    }
                };
            },
            exec: async ({ node, context_packet_path }) => {
                if (node.authored_id === "finalize") {
                    const packet = JSON.parse(await readFile(context_packet_path, "utf8")) as {
                        materials: unknown[];
                    };
                    expect(packet.materials.length).toBeGreaterThan(0);
                }
                return {
                    status: "passed",
                    outcome: "passed",
                    result: {
                        node: node.authored_id
                    },
                    stdout: `${node.authored_id} ok\n`,
                    stderr: ""
                };
            }
        }
    });
    return {
        tempRoot,
        graphPath,
        runRoot,
        runsRoot,
        run,
        compiledVerifyId: graph.authored_to_compiled["verify-fix"]![0]
    };
}
async function createAiTimeoutRun() {
    const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-projection-ai-timeout-"));
    const repoDir = join(tempRoot, "repo");
    const runRoot = join(tempRoot, ".task-runtime", "runs", "ai-timeout-fixture");
    await mkdir(repoDir, { recursive: true });
    await initGitRepo(repoDir);
    const document: AuthoredGraphDocument = {
        version: "1",
        graph_id: "ai-timeout-fixture",
        repos: {
            main: {
                path: "repo"
            }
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
                    type: "check",
                    id: "judge-fix",
                    check_kind: "ai",
                    intent: {
                        goal: "Judge the graph output.",
                        acceptance_criteria: ["The node satisfies its acceptance criteria."],
                        constraints: []
                    },
                    runtime: {
                        repo: "main"
                    }
                }
            ]
        }
    };
    const { graph } = compileGraph(document);
    const timedOutHarness: HarnessAdapter = {
        kind: "codex-cli",
        capabilities: getHarnessCapabilities("codex-cli")!,
        async run(invocation) {
            if (invocation.promptKind === "delivery_curator") {
                return createPassingDeliveryHarness().run(invocation);
            }
            return {
                status: "failed",
                exitCode: 1,
                stdout: '{"passed":true,"score":1,"summary":"ok"}',
                metadata: {
                    timed_out: true,
                    force_killed: true
                }
            };
        },
        async cancel() {
            return;
        }
    };
    const run = await runCompiledGraph({
        run_root: runRoot,
        compiled_graph: graph,
        authored_graph: document,
        repo_sources: {
            main: repoDir
        },
        harnesses: {
            "codex-cli": timedOutHarness
        }
    });
    return {
        tempRoot,
        runRoot,
        run,
        compiledCheckId: graph.authored_to_compiled["judge-fix"]![0]
    };
}
async function createSoftVerificationRun() {
    const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-projection-soft-verification-"));
    const repoDir = join(tempRoot, "repo");
    const runRoot = join(tempRoot, ".task-runtime", "runs", "soft-verification-fixture");
    await mkdir(repoDir, { recursive: true });
    await initGitRepo(repoDir);
    const document: AuthoredGraphDocument = {
        version: "1",
        graph_id: "soft-verification-fixture",
        repos: {
            main: {
                path: "repo"
            }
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
                    id: "verify",
                    command: "sh",
                    args: ["-lc", "exit 9"],
                    on_failure: "continue",
                    runtime: {
                        repo: "main"
                    }
                }
            ]
        }
    };
    const { graph } = compileGraph(document);
    const run = await runCompiledGraph({
        run_root: runRoot,
        compiled_graph: graph,
        authored_graph: document,
        repo_sources: {
            main: repoDir
        },
        harnesses: {
            "codex-cli": createPassingDeliveryHarness()
        }
    });
    return {
        tempRoot,
        runRoot,
        run,
        compiledVerifyId: graph.authored_to_compiled.verify![0]
    };
}
describe("artifacts projection", () => {
    it("projects run snapshots, node attempts, events, logs, and artifacts from run artifacts", async () => {
        const fixture = await createFixtureRun();
        try {
            const state = await readRunState(fixture.runRoot);
            expect("artifact_index" in state).toBe(false);
            expect(await pathExists(join(fixture.runRoot, "repos"))).toBe(false);
            await Promise.all(fixture.run.attempts.map(async (attempt) => {
                expect(await pathExists(resolveExecutionArtifactsDirectory(attempt.execution_dir))).toBe(true);
            }));
            const runs = await listProjectedRuns(fixture.runsRoot);
            expect(runs).toHaveLength(1);
            expect(runs[0]?.status).toBe("Passed");
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            expect(snapshot.run.run_id).toBe(fixture.run.run_id);
            expect(snapshot.run.supervisor_status).toBe("healthy");
            expect(snapshot.run.intervention_count).toBe(0);
            expect(snapshot.run.delivery_manifest).toBe(join(fixture.runRoot, "delivery", "manifest.json"));
            expect(snapshot.run.review_brief).toBe(join(fixture.runRoot, "delivery", "01-review-brief.md"));
            expect(snapshot.overlay_nodes.some((node) => node.compiled_id === fixture.compiledVerifyId)).toBe(true);
            expect(snapshot.run_diagnostics).toEqual([]);
            expect(snapshot.recent_events.at(-1)?.type).toBe("delivery.package.completed");
            const events = await projectRunEvents(fixture.runRoot, {
                compiled_id: fixture.compiledVerifyId
            });
            expect(events.events.some((event) => event.type === "check.evaluated")).toBe(true);
            const retryEvent = {
                seq: fixture.run.events.length + 1,
                ts: new Date().toISOString(),
                run_id: fixture.run.run_id,
                type: "supervisor.intervention.retry",
                compiled_id: fixture.compiledVerifyId,
                execution_id: "exec-supervisor-retry",
                payload: {
                    attempt: 2,
                    max_attempts: 4,
                    summary: "transient supervisor recovery failure"
                }
            };
            await writeFile(join(fixture.runRoot, "events.jsonl"), `${fixture.run.events.map((event) => JSON.stringify(event)).join("\n")}\n${JSON.stringify(retryEvent)}\n`);
            const retryProjection = await projectRunEvents(fixture.runRoot);
            expect(retryProjection.events).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    type: "supervisor.intervention.retry",
                    summary: "Supervisor intervention retry 2/4: transient supervisor recovery failure.",
                    compiled_id: fixture.compiledVerifyId,
                    execution_id: "exec-supervisor-retry"
                })
            ]));
            const fallbackRetryEvent = {
                seq: fixture.run.events.length + 2,
                ts: new Date().toISOString(),
                run_id: fixture.run.run_id,
                type: "supervisor.intervention.retry",
                payload: {}
            };
            await writeFile(
                join(fixture.runRoot, "events.jsonl"),
                `${fixture.run.events.map((event) => JSON.stringify(event)).join("\n")}\n${JSON.stringify(retryEvent)}\n${JSON.stringify(fallbackRetryEvent)}\n`
            );
            const fallbackRetryProjection = await projectRunEvents(fixture.runRoot);
            expect(fallbackRetryProjection.events).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    type: "supervisor.intervention.retry",
                    summary: "Supervisor intervention retry ?/?: retrying recovery cycle."
                })
            ]));
            const nodeDetail = await projectNodeDetail(fixture.runRoot, fixture.compiledVerifyId);
            expect(nodeDetail.executions).toHaveLength(2);
            expect(nodeDetail.check_evaluations.at(-1)?.passed).toBe(true);
            expect(nodeDetail.selected_execution_id).toBeDefined();
            expect(nodeDetail.artifacts.map((artifact) => artifact.relative_path)).toContain("artifacts/verification.json");
            const nodeLogs = await projectNodeLogs(fixture.runRoot, fixture.compiledVerifyId, nodeDetail.selected_execution_id);
            expect(nodeLogs.stdout?.content).toContain("\"passed\":true");
            expect(nodeLogs.artifacts.map((artifact) => artifact.relative_path)).toContain("human-debug/harness/stdout.log");
            const artifact = await readProjectedArtifact(fixture.runRoot, fixture.compiledVerifyId, nodeDetail.selected_execution_id!, "artifacts/verification.json");
            expect(JSON.parse(artifact.content)).toMatchObject({
                currentCounter: 2,
                passed: true
            });
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("bounds text previews, preserves full artifact metadata and respects the selected attempt", async () => {
        const fixture = await createFixtureRun();
        try {
            const attempts = (await readRunExecutionAttempts(fixture.runRoot)).filter(a => a.compiled_id === fixture.compiledVerifyId);
            const first = attempts[0]!;
            const stdoutPath = join(first.execution_dir, "human-debug", "harness", "stdout.log");
            const limit = 256 * 1024;
            await writeFile(stdoutPath, "x".repeat(limit) + "private suffix");
            await writeFile(join(resolveExecutionArtifactsDirectory(first.execution_dir), "raw.bin"), Buffer.from([0xff, 0, 0xaa]));
            const readArtifact = (path: string) => readProjectedArtifact(fixture.runRoot, first.compiled_id, first.execution_id, path);
            const text = await readArtifact("human-debug/harness/stdout.log");
            expect(text.truncated).toBe(true);
            expect(text.content).toHaveLength(limit);
            expect(text.artifact.size_bytes).toBeGreaterThan(limit);
            const binary = await readArtifact("artifacts/raw.bin");
            expect(binary.artifact).toMatchObject({ encoding: "binary", size_bytes: 3 });
            expect(binary).not.toHaveProperty("content");
            const logs = await projectNodeLogs(fixture.runRoot, first.compiled_id, first.execution_id);
            expect(logs.stdout).toMatchObject({ content: text.content, truncated: true });
            const missing = await projectNodeLogs(fixture.runRoot, first.compiled_id, "missing-attempt");
            expect(missing.artifacts).toEqual([]);
            expect(missing).not.toHaveProperty("selected_execution_id");
            await expect(projectNodeDetail(fixture.runRoot, "missing-node")).rejects.toThrow("Unknown compiled node");
            await expect(readProjectedArtifact(fixture.runRoot, first.compiled_id, "missing-attempt", "raw.bin")).rejects.toThrow("Unknown execution");
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("replays recovery, verification and cleanup evidence after a graph edit", async () => {
        const fixture = await createFixtureRun();
        try {
            const known = fixture.compiledVerifyId;
            const removed = "root__previous_gate";
            const cases: Array<[RuntimeEventType, string | undefined, Record<string, unknown>, string]> = [
                ["managed.progress", known, { managed_kind: "map", phase: "worker", status: "healthy_progress" }, "Managed map worker: healthy_progress."],
                ["supervisor.decision", removed, { kind: "recovery", action: "retry", reason: "transient" }, "Supervisor recovery: retry - transient."],
                ["supervisor.intervention.started", removed, { intervention_id: "fix" }, "Supervisor intervention fix started."],
                ["supervisor.intervention.failed", removed, { intervention_id: "fix" }, "Supervisor intervention fix failed."],
                ["supervisor.retry_scheduled", removed, { delay_ms: 100 }, "Supervisor scheduled retry after 100ms."],
                ["supervisor.intervention.completed", removed, { summary: "Restored workspace." }, "Restored workspace."],
                ["supervisor.gate_rerun_scheduled", known, { symptom_compiled_id: removed }, `Supervisor scheduled rerun of symptom gate ${removed}.`],
                ["verification.started", known, { verifier_kind: "outcome" }, "Verification started (outcome)."],
                ["verification.retry", known, { attempt: 2, check_kind: "ai" }, "Verification retry 2: ai."],
                ["verification.completed", known, { passed: false }, "Verification failed."],
                ["verification.recorded", known, { passed: false, summary: "Tests failed." }, "Tests failed."],
                ["outcome.verified", known, { passed: false, blockers_count: 1, findings_count: 2 }, "Outcome verifier rejected (1 blockers, 2 findings)."],
                ["check.evaluated", known, { passed: false }, "Check failed."],
                ["node.blocked", removed, { upstream_compiled_id: known }, `Blocked by ${known}.`],
                ["supervisor.paused", removed, { reason: "Need approval." }, "Need approval."],
                ["sequence.cleanup.started", undefined, { sequence_authored_id: "root", cleanup_step_count: 2, body_outcome: "failed" }, 'Cleanup started for sequence "root" (2 steps after body failed).'],
                ["sequence.cleanup.step_failed", known, { message: "Workspace still busy" }, "Cleanup step failed: Workspace still busy."],
                ["sequence.cleanup.completed", undefined, { sequence_authored_id: "root", steps_passed: 1, steps_failed: 1, steps_skipped: 0 }, 'Cleanup completed for sequence "root" (passed 1, failed 1, skipped 0).'],
                ["delivery.curation.failed", undefined, { reason: "Missing package" }, "Delivery curation failed: Missing package."],
                ["run.completed", undefined, { outcome: "failed", reason: "Need approval." }, "Run failed: Need approval."]
            ];
            const afterSeq = fixture.run.events.at(-1)!.seq;
            const events = cases.map(([type, compiled_id, payload], index) => ({
                seq: afterSeq + index + 1,
                ts: new Date().toISOString(),
                type,
                run_id: fixture.run.run_id,
                ...(compiled_id ? { compiled_id, execution_id: "attempt-2" } : {}),
                payload
            }));
            const state = await readRunState(fixture.runRoot);
            await writeJson(join(fixture.runRoot, "state.json"), {
                ...state,
                status: "failed",
                snapshot_seq: events.at(-1)!.seq,
                node_statuses: { ...state.node_statuses, [known]: "failed" }
            });
            await writeFile(join(fixture.runRoot, "events.jsonl"), [...fixture.run.events, ...events].map(event => JSON.stringify(event)).join("\n") + "\n");
            const page = await projectRunEvents(fixture.runRoot, { after_seq: afterSeq });
            expect(page.events.map(event => event.summary)).toEqual(cases.map(([, , , summary]) => summary));
            expect(page.events.find(event => event.type === "verification.retry")).toMatchObject({ compiled_id: known, authored_id: "verify-fix", execution_id: "attempt-2" });
            expect(page.events.find(event => event.type === "supervisor.paused")).not.toHaveProperty("authored_id");
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            expect(snapshot.run_diagnostics.map(d => [d.event_type, d.severity, d.compiled_id])).toEqual([
                ["run.completed", "error", undefined],
                ["supervisor.paused", "error", removed],
                ["node.blocked", "warning", removed],
                ["check.evaluated", "warning", known]
            ]);
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("projects durable run diagnostics for timed-out AI checks", async () => {
        const fixture = await createAiTimeoutRun();
        try {
            const retryEvent = {
                seq: fixture.run.events.length + 1,
                ts: new Date().toISOString(),
                run_id: fixture.run.run_id,
                type: "supervisor.intervention.retry",
                compiled_id: fixture.compiledCheckId,
                execution_id: "exec-supervisor-retry",
                payload: {
                    attempt: 2,
                    max_attempts: 4,
                    summary: "transient supervisor recovery failure"
                }
            };
            await writeFile(join(fixture.runRoot, "events.jsonl"), `${fixture.run.events.map((event) => JSON.stringify(event)).join("\n")}\n${JSON.stringify(retryEvent)}\n`);
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            expect(snapshot.run.status).toBe("Failed");
            expect(snapshot.run_diagnostics).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    event_type: "supervisor.intervention.retry",
                    severity: "warning",
                    compiled_id: fixture.compiledCheckId,
                    summary: "Supervisor intervention retry 2/4: transient supervisor recovery failure."
                }),
                expect.objectContaining({
                    event_type: "supervisor.intervention.failed",
                    compiled_id: fixture.compiledCheckId,
                    summary: expect.stringContaining("without a new material delta")
                }),
                expect.objectContaining({
                    event_type: "check.evaluated",
                    severity: "warning",
                    compiled_id: fixture.compiledCheckId,
                    summary: "AI check harness timed out and required a force kill."
                }),
                expect.objectContaining({
                    event_type: "run.completed",
                    severity: "error"
                })
            ]));
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("surfaces failed soft verifications in passed run projections and node detail", async () => {
        const fixture = await createSoftVerificationRun();
        try {
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            expect(snapshot.run.status).toBe("Passed");
            expect(snapshot.run.evidence_status).toBe("warnings");
            expect(snapshot.run.soft_verification_counts).toEqual({
                passed: 0,
                failed: 1
            });
            expect(snapshot.run.failed_soft_verifications).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    authored_id: "verify",
                    verifier_kind: "exec",
                    passed: false,
                    exit_code: 9
                })
            ]));
            expect(snapshot.run_diagnostics).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    event_type: "verification.recorded",
                    severity: "warning",
                    compiled_id: fixture.compiledVerifyId,
                    summary: "Command exited with code 9."
                })
            ]));
            const nodeDetail = await projectNodeDetail(fixture.runRoot, fixture.compiledVerifyId);
            expect(nodeDetail.soft_verifications).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    verifier_kind: "exec",
                    passed: false,
                    exit_code: 9,
                    result_artifact_path: expect.stringContaining("result.json")
                })
            ]));
            expect(nodeDetail.artifacts.map((artifact) => artifact.relative_path)).toContain("runtime/result.json");
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("publishes complete snapshots in event order while parallel attempts report progress", async () => {
        const fixture = await createFixtureRun();
        try {
            const record = await readRunRecord(fixture.runRoot);
            const baseState = await readRunState(fixture.runRoot);
            const writer = new ArtifactWriter(join(fixture.tempRoot, "parallel"));
            await mkdir(writer.run_root);
            await writeJson(writer.paths.state_file, { ...baseState, snapshot_seq: 0 });
            const writes = Array.from({ length: 40 }, (_, index) => {
                const seq = index + 1;
                return writer.persistEvent({ ...fixture.run.events[0]!, seq }, { ...baseState, snapshot_seq: seq }, record);
            });
            let finished = false;
            const completion = Promise.all(writes).finally(() => { finished = true; });
            let previous = 0;
            while (!finished) {
                const state = await readRunState(writer.run_root);
                expect(state.snapshot_seq).toBeGreaterThanOrEqual(previous);
                previous = state.snapshot_seq;
            }
            await completion;
            expect((await readRunState(writer.run_root)).snapshot_seq).toBe(writes.length);
            expect((await readRunEvents(writer.run_root)).map(event => event.seq)).toEqual(writes.map((_, index) => index + 1));
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("keeps write ownership until terminal delivery has finished", async () => {
        let heldDuringDelivery = false;
        const fixture = await createFixtureRun(async runRoot => {
            using contender = await RunWriteLock.tryAcquire(runRoot);
            heldDuringDelivery = contender === undefined;
        });
        try {
            expect(heldDuringDelivery).toBe(true);
            using afterDelivery = await RunWriteLock.tryAcquire(fixture.runRoot);
            expect(afterDelivery).toBeDefined();
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("reads only runtime-owned attempt records when deliverables contain execution.json", async () => {
        const fixture = await createFixtureRun();
        try {
            const attempts = await readRunExecutionAttempts(fixture.runRoot);
            const nested = join(attempts[0]!.execution_dir, "artifacts", "example", "runtime");
            await mkdir(nested, { recursive: true });
            await writeFile(join(nested, "execution.json"), "application data");
            expect(await readRunExecutionAttempts(fixture.runRoot)).toEqual(attempts);
            const { compiled_id, execution_id } = attempts[0]!;
            const readArtifact = (path: string) => readProjectedArtifact(fixture.runRoot, compiled_id, execution_id, path);
            expect(await readArtifact("artifacts/example/runtime/execution.json")).toMatchObject({
                content: "application data", truncated: false
            });
            await expect(readArtifact("runtime/execution.json")).rejects.toThrow("Unknown artifact");
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it.each(["projection", "inspect", "runs list"])("%s distinguishes a live resume from an interrupted one", async command => {
        const fixture = await createFixtureRun();
        try {
            const resumed = { ...fixture.run.events.find(event => event.type === "run.started")!, seq: fixture.run.events.at(-1)!.seq + 1 };
            const runRecord = { ...await readRunRecord(fixture.runRoot), ended_at: undefined, status: "running" };
            const state = { ...await readRunState(fixture.runRoot), ended_at: undefined, status: "running", snapshot_seq: resumed.seq };
            await writeJson(join(fixture.runRoot, "run.json"), { ...runRecord, ...await createRunOwnerRecord() });
            await writeJson(join(fixture.runRoot, "state.json"), state);
            await writeFile(join(fixture.runRoot, "events.jsonl"), [...fixture.run.events, resumed].map(event => JSON.stringify(event)).join("\n") + "\n");
            async function status() {
                if (command === "projection") {
                    return (await projectRunSnapshot(fixture.runRoot)).run.status.toLowerCase();
                }
                const result = await executeCli(command === "inspect"
                    ? ["inspect", fixture.runRoot]
                    : ["runs", "list", "--runs-root", fixture.runsRoot]);
                const payload = JSON.parse(result.stdout);
                return command === "inspect" ? payload.run_status : payload.runs[0].status;
            }
            expect(await status()).toBe("running");
            await writeJson(join(fixture.runRoot, "run.json"), { ...runRecord, owner_pid: 999999999 });
            expect(await status()).toBe("failed");
            expect((await readRunState(fixture.runRoot)).status).toBe("failed");
        } finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("reconciles stale running state from terminal artifacts back to the terminal outcome", async () => {
        const fixture = await createFixtureRun();
        try {
            const runRecordPath = join(fixture.runRoot, "run.json");
            const statePath = join(fixture.runRoot, "state.json");
            const runRecord = await readRunRecord(fixture.runRoot);
            const state = await readRunState(fixture.runRoot);
            const staleState = {
                ...state,
                status: "running",
                snapshot_seq: Math.max(0, state.snapshot_seq - 1)
            };
            delete staleState.ended_at;
            await writeJson(runRecordPath, runRecord);
            await writeJson(statePath, staleState);
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            const repairedState = await readRunState(fixture.runRoot);
            expect(snapshot.run.status).toBe("Passed");
            expect(snapshot.recent_events.at(-1)?.type).toBe("delivery.package.completed");
            expect(repairedState.status).toBe("passed");
            expect(repairedState.ended_at).toBeDefined();
            expect(repairedState.snapshot_seq).toBeGreaterThanOrEqual(state.snapshot_seq);
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("does not reconcile an in-flight run while the recorded runtime owner fingerprint still matches", async () => {
        const fixture = await createFixtureRun();
        try {
            const runRecordPath = join(fixture.runRoot, "run.json");
            const statePath = join(fixture.runRoot, "state.json");
            const eventsPath = join(fixture.runRoot, "events.jsonl");
            const runRecord = await readRunRecord(fixture.runRoot);
            const state = await readRunState(fixture.runRoot);
            const attempts = await readRunExecutionAttempts(fixture.runRoot);
            const targetAttempt = attempts.at(-1);
            expect(targetAttempt).toBeDefined();
            const activeExecution = {
                execution_id: targetAttempt!.execution_id,
                compiled_id: targetAttempt!.compiled_id,
                authored_id: targetAttempt!.authored_id,
                repo_alias: targetAttempt!.repo_alias,
                kind: targetAttempt!.kind,
                attempt_index: targetAttempt!.attempt_index,
                ...(targetAttempt!.repeat_scope_id ? { repeat_scope_id: targetAttempt!.repeat_scope_id } : {}),
                ...(targetAttempt!.iteration_index !== undefined
                    ? { iteration_index: targetAttempt!.iteration_index }
                    : {}),
                started_at: targetAttempt!.started_at
            };
            const staleNodeStatuses = {
                ...state.node_statuses,
                [targetAttempt!.compiled_id]: "running"
            };
            const staleLatestExecution = {
                ...state.latest_execution_by_compiled_id,
                [targetAttempt!.compiled_id]: {
                    ...state.latest_execution_by_compiled_id[targetAttempt!.compiled_id],
                    status: "running",
                    ended_at: undefined,
                    duration_ms: undefined
                }
            };
            const staleState = {
                ...state,
                status: "running",
                snapshot_seq: Math.max(0, state.snapshot_seq - 1),
                node_statuses: staleNodeStatuses,
                active_executions: {
                    [targetAttempt!.execution_id]: activeExecution
                },
                latest_execution_by_compiled_id: staleLatestExecution,
                counts: countNodeStatuses(staleNodeStatuses)
            };
            const staleRunRecord = {
                ...runRecord,
                status: "running",
                ...(await createRunOwnerRecord(process.pid))
            };
            const staleEvents = fixture.run.events.filter((event) => event.type !== "run.completed");
            const staleAttempt = {
                ...targetAttempt!,
                status: "running",
                ended_at: undefined,
                duration_ms: undefined
            };
            delete staleState.ended_at;
            delete staleRunRecord.ended_at;
            await writeJson(runRecordPath, staleRunRecord);
            await writeJson(statePath, staleState);
            await writeFile(eventsPath, `${staleEvents.map((event) => JSON.stringify(event)).join("\n")}\n`);
            await writeJson(join(targetAttempt!.execution_dir, "runtime", "execution.json"), staleAttempt);
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            const repairedState = await readRunState(fixture.runRoot);
            const repairedRunRecord = await readRunRecord(fixture.runRoot);
            const repairedAttempts = await readRunExecutionAttempts(fixture.runRoot);
            const repairedAttempt = repairedAttempts.find((attempt) => attempt.execution_id === targetAttempt!.execution_id);
            const repairedEvents = await projectRunEvents(fixture.runRoot);
            expect(snapshot.run.status).toBe("Running");
            expect(snapshot.run_diagnostics).toEqual(expect.not.arrayContaining([
                expect.objectContaining({
                    event_type: "run.completed"
                })
            ]));
            expect(snapshot.recent_events.at(-1)?.type).not.toBe("run.completed");
            expect(repairedState.status).toBe("running");
            expect(repairedRunRecord.status).toBe("running");
            expect(repairedRunRecord.owner_pid).toBe(process.pid);
            expect(repairedRunRecord.owner_hostname).toBeDefined();
            expect(repairedState.active_executions).toEqual({
                [targetAttempt!.execution_id]: activeExecution
            });
            expect(repairedState.node_statuses[targetAttempt!.compiled_id]).toBe("running");
            expect(repairedAttempt?.status).toBe("running");
            expect(repairedEvents.events.some((event) => event.type === "run.completed")).toBe(false);
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("reconciles a stale running artifact when the pid is live but the recorded owner fingerprint no longer matches", async () => {
        const fixture = await createFixtureRun();
        try {
            const runRecordPath = join(fixture.runRoot, "run.json");
            const statePath = join(fixture.runRoot, "state.json");
            const eventsPath = join(fixture.runRoot, "events.jsonl");
            const runRecord = await readRunRecord(fixture.runRoot);
            const state = await readRunState(fixture.runRoot);
            const attempts = await readRunExecutionAttempts(fixture.runRoot);
            const targetAttempt = attempts.at(-1);
            expect(targetAttempt).toBeDefined();
            const activeExecution = {
                execution_id: targetAttempt!.execution_id,
                compiled_id: targetAttempt!.compiled_id,
                authored_id: targetAttempt!.authored_id,
                repo_alias: targetAttempt!.repo_alias,
                kind: targetAttempt!.kind,
                attempt_index: targetAttempt!.attempt_index,
                ...(targetAttempt!.repeat_scope_id ? { repeat_scope_id: targetAttempt!.repeat_scope_id } : {}),
                ...(targetAttempt!.iteration_index !== undefined
                    ? { iteration_index: targetAttempt!.iteration_index }
                    : {}),
                started_at: targetAttempt!.started_at
            };
            const staleNodeStatuses = {
                ...state.node_statuses,
                [targetAttempt!.compiled_id]: "running"
            };
            const staleLatestExecution = {
                ...state.latest_execution_by_compiled_id,
                [targetAttempt!.compiled_id]: {
                    ...state.latest_execution_by_compiled_id[targetAttempt!.compiled_id],
                    status: "running",
                    ended_at: undefined,
                    duration_ms: undefined
                }
            };
            const staleState = {
                ...state,
                status: "running",
                snapshot_seq: Math.max(0, state.snapshot_seq - 1),
                node_statuses: staleNodeStatuses,
                active_executions: {
                    [targetAttempt!.execution_id]: activeExecution
                },
                latest_execution_by_compiled_id: staleLatestExecution,
                counts: countNodeStatuses(staleNodeStatuses)
            };
            const currentOwner = await createRunOwnerRecord(process.pid);
            const staleRunRecord = {
                ...runRecord,
                status: "running",
                owner_pid: process.pid,
                owner_hostname: currentOwner.owner_hostname,
                owner_started_at: currentOwner.owner_started_at
                    ? `${currentOwner.owner_started_at} mismatch`
                    : "stale-owner-fingerprint"
            };
            const staleEvents = fixture.run.events.filter((event) => event.type !== "run.completed");
            const staleAttempt = {
                ...targetAttempt!,
                status: "running",
                ended_at: undefined,
                duration_ms: undefined,
                metadata: {}
            };
            delete staleState.ended_at;
            delete staleRunRecord.ended_at;
            await writeJson(runRecordPath, staleRunRecord);
            await writeJson(statePath, staleState);
            await writeFile(eventsPath, `${staleEvents.map((event) => JSON.stringify(event)).join("\n")}\n`);
            await writeJson(join(targetAttempt!.execution_dir, "runtime", "execution.json"), staleAttempt);
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            const repairedRunRecord = await readRunRecord(fixture.runRoot);
            const repairedEvents = await projectRunEvents(fixture.runRoot);
            if (!currentOwner.owner_started_at) {
                expect(snapshot.run.status).toBe("Running");
                expect(repairedRunRecord.owner_pid).toBe(process.pid);
                return;
            }
            expect(snapshot.run.status).toBe("Failed");
            expect(snapshot.run_diagnostics).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    event_type: "run.completed",
                    summary: "Run failed: Recorded runtime owner was no longer active before writing a terminal snapshot."
                })
            ]));
            expect(repairedRunRecord.status).toBe("failed");
            expect(repairedRunRecord.owner_pid).toBeUndefined();
            expect(repairedRunRecord.owner_started_at).toBeUndefined();
            expect(repairedRunRecord.owner_hostname).toBeUndefined();
            expect(repairedEvents.events.at(-1)?.summary).toBe("Run failed: Recorded runtime owner was no longer active before writing a terminal snapshot.");
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("reconciles a stale running artifact when the recorded owner hostname does not match this host", async () => {
        const fixture = await createFixtureRun();
        try {
            const runRecordPath = join(fixture.runRoot, "run.json");
            const statePath = join(fixture.runRoot, "state.json");
            const eventsPath = join(fixture.runRoot, "events.jsonl");
            const runRecord = await readRunRecord(fixture.runRoot);
            const state = await readRunState(fixture.runRoot);
            const attempts = await readRunExecutionAttempts(fixture.runRoot);
            const targetAttempt = attempts.at(-1);
            expect(targetAttempt).toBeDefined();
            const activeExecution = {
                execution_id: targetAttempt!.execution_id,
                compiled_id: targetAttempt!.compiled_id,
                authored_id: targetAttempt!.authored_id,
                repo_alias: targetAttempt!.repo_alias,
                kind: targetAttempt!.kind,
                attempt_index: targetAttempt!.attempt_index,
                ...(targetAttempt!.repeat_scope_id ? { repeat_scope_id: targetAttempt!.repeat_scope_id } : {}),
                ...(targetAttempt!.iteration_index !== undefined
                    ? { iteration_index: targetAttempt!.iteration_index }
                    : {}),
                started_at: targetAttempt!.started_at
            };
            const staleNodeStatuses = {
                ...state.node_statuses,
                [targetAttempt!.compiled_id]: "running"
            };
            const staleLatestExecution = {
                ...state.latest_execution_by_compiled_id,
                [targetAttempt!.compiled_id]: {
                    ...state.latest_execution_by_compiled_id[targetAttempt!.compiled_id],
                    status: "running",
                    ended_at: undefined,
                    duration_ms: undefined
                }
            };
            const staleState = {
                ...state,
                status: "running",
                snapshot_seq: Math.max(0, state.snapshot_seq - 1),
                node_statuses: staleNodeStatuses,
                active_executions: {
                    [targetAttempt!.execution_id]: activeExecution
                },
                latest_execution_by_compiled_id: staleLatestExecution,
                counts: countNodeStatuses(staleNodeStatuses)
            };
            const staleRunRecord = {
                ...runRecord,
                status: "running",
                owner_pid: process.pid,
                owner_hostname: "agentflow-foreign-host"
            };
            const staleEvents = fixture.run.events.filter((event) => event.type !== "run.completed");
            const staleAttempt = {
                ...targetAttempt!,
                status: "running",
                ended_at: undefined,
                duration_ms: undefined,
                metadata: {}
            };
            delete staleState.ended_at;
            delete staleRunRecord.ended_at;
            await writeJson(runRecordPath, staleRunRecord);
            await writeJson(statePath, staleState);
            await writeFile(eventsPath, `${staleEvents.map((event) => JSON.stringify(event)).join("\n")}\n`);
            await writeJson(join(targetAttempt!.execution_dir, "runtime", "execution.json"), staleAttempt);
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            const repairedRunRecord = await readRunRecord(fixture.runRoot);
            const repairedEvents = await projectRunEvents(fixture.runRoot);
            expect(snapshot.run.status).toBe("Failed");
            expect(snapshot.run_diagnostics).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    event_type: "run.completed",
                    summary: "Run failed: Recorded runtime owner was no longer active before writing a terminal snapshot."
                })
            ]));
            expect(repairedRunRecord.status).toBe("failed");
            expect(repairedRunRecord.owner_pid).toBeUndefined();
            expect(repairedRunRecord.owner_started_at).toBeUndefined();
            expect(repairedRunRecord.owner_hostname).toBeUndefined();
            expect(repairedEvents.events.at(-1)?.summary).toBe("Run failed: Recorded runtime owner was no longer active before writing a terminal snapshot.");
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it("reconciles stale pending artifacts without attempts to a failed terminal state", async () => {
        const fixture = await createFixtureRun();
        try {
            const runRecordPath = join(fixture.runRoot, "run.json");
            const statePath = join(fixture.runRoot, "state.json");
            const eventsPath = join(fixture.runRoot, "events.jsonl");
            const nodesDir = join(fixture.runRoot, "nodes");
            const runRecord = await readRunRecord(fixture.runRoot);
            const state = await readRunState(fixture.runRoot);
            const runStartedEvent = fixture.run.events.find((event) => event.type === "run.started");
            expect(runStartedEvent).toBeDefined();
            const staleNodeStatuses = Object.fromEntries(Object.keys(state.node_statuses).map((compiledId) => [compiledId, "pending"])) as typeof state.node_statuses;
            const staleState = {
                ...state,
                status: "pending",
                snapshot_seq: runStartedEvent!.seq,
                node_statuses: staleNodeStatuses,
                active_executions: {},
                latest_execution_by_compiled_id: {},
                counts: countNodeStatuses(staleNodeStatuses)
            };
            const staleRunRecord = {
                ...runRecord,
                status: "pending",
                owner_pid: 999999
            };
            delete staleState.ended_at;
            delete staleRunRecord.ended_at;
            await rm(nodesDir, { recursive: true, force: true });
            await writeJson(runRecordPath, staleRunRecord);
            await writeJson(statePath, staleState);
            await writeFile(eventsPath, `${JSON.stringify(runStartedEvent)}\n`);
            const runs = await listProjectedRuns(fixture.runsRoot);
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            const repairedState = await readRunState(fixture.runRoot);
            const repairedRunRecord = await readRunRecord(fixture.runRoot);
            const repairedAttempts = await readRunExecutionAttempts(fixture.runRoot);
            const repairedEvents = await projectRunEvents(fixture.runRoot);
            expect(runs).toEqual([
                expect.objectContaining({
                    run_id: fixture.run.run_id,
                    status: "Failed"
                })
            ]);
            expect(snapshot.run.status).toBe("Failed");
            expect(snapshot.run_diagnostics).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    event_type: "run.completed",
                    severity: "error",
                    summary: "Run failed: Recorded runtime owner was no longer active before writing a terminal snapshot."
                })
            ]));
            expect(repairedState.status).toBe("failed");
            expect(repairedRunRecord.status).toBe("failed");
            expect(repairedRunRecord.owner_pid).toBeUndefined();
            expect(repairedRunRecord.owner_started_at).toBeUndefined();
            expect(repairedRunRecord.owner_hostname).toBeUndefined();
            expect(Object.values(repairedState.node_statuses).every((status) => status === "blocked")).toBe(true);
            expect(repairedState.counts.blocked).toBe(Object.keys(staleNodeStatuses).length);
            expect(repairedAttempts).toEqual([]);
            expect(repairedEvents.events.at(-1)?.type).toBe("run.completed");
            expect(repairedEvents.events.at(-1)?.summary).toBe("Run failed: Recorded runtime owner was no longer active before writing a terminal snapshot.");
            expect(await readFile(join(fixture.runRoot, "summary.md"), "utf8")).toContain("No node executions were recorded.");
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
    it.each(["running", "completed", "missing"])("reconciles an interrupted run with a %s attempt on disk", async (diskStatus) => {
        const fixture = await createFixtureRun();
        try {
            const runRecordPath = join(fixture.runRoot, "run.json");
            const statePath = join(fixture.runRoot, "state.json");
            const eventsPath = join(fixture.runRoot, "events.jsonl");
            const runRecord = await readRunRecord(fixture.runRoot);
            const state = await readRunState(fixture.runRoot);
            const attempts = await readRunExecutionAttempts(fixture.runRoot);
            const targetAttempt = attempts.at(-1);
            expect(targetAttempt).toBeDefined();
            const activeExecution = {
                execution_id: targetAttempt!.execution_id,
                compiled_id: targetAttempt!.compiled_id,
                authored_id: targetAttempt!.authored_id,
                repo_alias: targetAttempt!.repo_alias,
                kind: targetAttempt!.kind,
                attempt_index: targetAttempt!.attempt_index,
                ...(targetAttempt!.repeat_scope_id ? { repeat_scope_id: targetAttempt!.repeat_scope_id } : {}),
                ...(targetAttempt!.iteration_index !== undefined
                    ? { iteration_index: targetAttempt!.iteration_index }
                    : {}),
                started_at: targetAttempt!.started_at
            };
            const staleNodeStatuses = {
                ...state.node_statuses,
                [targetAttempt!.compiled_id]: "running"
            };
            const staleLatestExecution = {
                ...state.latest_execution_by_compiled_id,
                [targetAttempt!.compiled_id]: {
                    ...state.latest_execution_by_compiled_id[targetAttempt!.compiled_id],
                    status: "running",
                    ended_at: undefined,
                    duration_ms: undefined
                }
            };
            const staleState = {
                ...state,
                status: "running",
                snapshot_seq: Math.max(0, state.snapshot_seq - 1),
                node_statuses: staleNodeStatuses,
                active_executions: {
                    [targetAttempt!.execution_id]: activeExecution
                },
                latest_execution_by_compiled_id: staleLatestExecution,
                counts: countNodeStatuses(staleNodeStatuses)
            };
            const staleRunRecord = {
                ...runRecord,
                status: "running",
                owner_pid: 999999
            };
            const staleEvents = fixture.run.events.filter((event) => event.type !== "run.completed");
            const staleAttempt = {
                ...targetAttempt!,
                status: "running",
                ended_at: undefined,
                duration_ms: undefined,
                metadata: {}
            };
            delete staleState.ended_at;
            delete staleRunRecord.ended_at;
            await writeJson(runRecordPath, staleRunRecord);
            await writeJson(statePath, staleState);
            await writeFile(eventsPath, `${staleEvents.map((event) => JSON.stringify(event)).join("\n")}\n`);
            const recordPath = join(targetAttempt!.execution_dir, "runtime", "execution.json");
            if (diskStatus === "running") {
                await writeJson(recordPath, staleAttempt);
            } else if (diskStatus === "missing") {
                await rm(recordPath);
            }
            const snapshot = await projectRunSnapshot(fixture.runRoot);
            const repairedState = await readRunState(fixture.runRoot);
            const repairedRunRecord = await readRunRecord(fixture.runRoot);
            const repairedAttempts = await readRunExecutionAttempts(fixture.runRoot);
            const repairedAttempt = repairedAttempts.find((attempt) => attempt.execution_id === targetAttempt!.execution_id);
            const repairedEvents = await projectRunEvents(fixture.runRoot);
            expect(snapshot.run.status).toBe("Failed");
            expect(snapshot.run_diagnostics).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    event_type: "run.completed",
                    summary: "Run failed: Recorded runtime owner was no longer active before writing a terminal snapshot."
                })
            ]));
            expect(repairedState.status).toBe("failed");
            expect(repairedRunRecord.status).toBe("failed");
            expect(repairedRunRecord.owner_pid).toBeUndefined();
            expect(repairedRunRecord.owner_started_at).toBeUndefined();
            expect(repairedRunRecord.owner_hostname).toBeUndefined();
            expect(repairedState.active_executions).toEqual({});
            const expected = diskStatus === "completed" ? targetAttempt!.status : "canceled";
            expect(repairedState.node_statuses[targetAttempt!.compiled_id]).toBe(expected);
            expect(repairedAttempt?.status).toBe(diskStatus === "missing" ? undefined : expected);
            expect(repairedState.latest_execution_by_compiled_id[targetAttempt!.compiled_id]).toMatchObject({
                execution_id: targetAttempt!.execution_id,
                status: expected,
                attempt_index: targetAttempt!.attempt_index
            });
            if (diskStatus === "running") {
                expect(repairedAttempt?.metadata).toEqual(expect.objectContaining({
                    reconciled_reason: "Recorded runtime owner was no longer active before writing a terminal snapshot."
                }));
            }
            expect(repairedEvents.events.at(-1)?.type).toBe("run.completed");
            expect(repairedEvents.events.at(-1)?.summary).toBe("Run failed: Recorded runtime owner was no longer active before writing a terminal snapshot.");
            expect(await readFile(join(fixture.runRoot, "summary.md"), "utf8")).toContain("Recorded runtime owner was no longer active before writing a terminal snapshot.");
        }
        finally {
            await rm(fixture.tempRoot, { recursive: true, force: true });
        }
    });
});
