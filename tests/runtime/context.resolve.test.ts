import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AuthoredGraphDocument } from "../../src/graph/authored.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import { resolveExecutionArtifactsDirectory, resolveExecutionRuntimeContextPath } from "../../src/artifacts/paths.js";
import { closeNodeAttempt, createAttemptRegistry, openNodeAttempt } from "../../src/runtime/attempts.js";
import { resolveExecutionContext } from "../../src/runtime/context/resolve.js";
import { fingerprintArtifacts } from "../../src/runtime/workspace/fingerprint.js";
import type { SupervisorRecoveryEnvelope } from "../../src/supervisor/types.js";
import { withNodeIntentDefaults } from "../helpers/graph.js";
const TEST_INTENT = {
    goal: "Resolve runtime context for an accountable Agentflow node.",
    acceptance_criteria: ["Context materials are resolved correctly."]
};
function compileGraph(document: Parameters<typeof normalizeAuthoredGraphDocument>[0]) {
    const documentWithDefaults = withNodeIntentDefaults(document as AuthoredGraphDocument);
    const normalized = normalizeAuthoredGraphDocument({
        intent: TEST_INTENT,
        ...(documentWithDefaults as object)
    });
    expect(normalized.diagnostics).toEqual([]);
    const launch = resolveLaunchConfig(normalized.document!);
    const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes);
    expect(compilation.diagnostics).toEqual([]);
    expect(compilation.compiled_graph).toBeDefined();
    return compilation.compiled_graph!;
}
async function closeFixtureAttempt(...[registry, id, result]: Parameters<typeof closeNodeAttempt>) {
    closeNodeAttempt(registry, id, {
        ...result,
        metadata: { ...result.metadata, artifact_fingerprints: await fingerprintArtifacts(result.artifacts ?? {}) }
    });
}
describe("context resolution", () => {
    it("materializes checkpoint review_from artifacts without requiring duplicate authored context", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-checkpoint-review-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        const graph = compileGraph({
            version: "1",
            graph_id: "checkpoint-review-context",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
            },
            profiles: {
                default: {
                    harness: "codex-cli"
                }
            },
            graph: {
                type: "repeat",
                id: "review_loop",
                max_attempts: 2,
                body: {
                    type: "sequence",
                    id: "body",
                    steps: [
                        {
                            type: "exec",
                            id: "write_draft",
                            command: "node",
                            args: ["scripts/write-draft.js"],
                            artifacts: {
                                draft: {
                                    from: "output_dir",
                                    path: "draft.md",
                                    description: "Draft reviewed by the checkpoint."
                                }
                            }
                        },
                        {
                            type: "checkpoint",
                            id: "review_draft",
                            review_from: {
                                node: "write_draft",
                                artifact: "draft"
                            }
                        }
                    ]
                },
                until: {
                    node: "review_draft"
                }
            }
        });
        const attempts = createAttemptRegistry();
        const draftNode = graph.nodes.find((node) => node.authored_id === "write_draft")!;
        const checkpointNode = graph.nodes.find((node) => node.authored_id === "review_draft")!;
        const draftExecutionDir = join(tempRoot, "draft-execution");
        const draftAttempt = openNodeAttempt(attempts, draftNode, draftExecutionDir, {
            repeat_scope_id: draftNode.repeat_scope_id,
            iteration_index: 1
        });
        const draftPath = join(resolveExecutionArtifactsDirectory(draftExecutionDir), "draft.md");
        await mkdir(resolveExecutionArtifactsDirectory(draftExecutionDir), { recursive: true });
        await writeFile(draftPath, "Scenario: checkpoint review\nValidation: ready\n", "utf8");
        await closeFixtureAttempt(attempts, draftAttempt.execution_id, {
            status: "passed",
            outcome: "passed",
            artifacts: {
                draft: draftPath
            }
        });
        const resolveReview = () => resolveExecutionContext({
            compiled_graph: graph,
            node: checkpointNode,
            execution_id: "exec__review_draft__attempt_1",
            execution_dir: join(tempRoot, "checkpoint-execution"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts
        });
        const resolved = await resolveReview();
        const reviewMaterial = resolved.packet.materials.find((material) => "ref" in material.source && material.source.node === "write_draft" && material.source.artifact === "draft");
        expect(reviewMaterial).toEqual(expect.objectContaining({
            key: "checkpoint_review_draft",
            description: expect.stringContaining("checkpoint's review_from reference")
        }));
        await expect(readFile(reviewMaterial!.pointer_path, "utf8")).resolves.toContain("Scenario: checkpoint review");
        await writeFile(draftPath, "Replacement handoff.");
        await expect(resolveReview()).rejects.toThrow('Artifact "write_draft.draft" changed');
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("materializes the supervisor recovery envelope ahead of authored context", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-recovery-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        await writeFile(join(repoDir, "src.txt"), "source file\n", "utf8");
        const graph = compileGraph({
            version: "1",
            graph_id: "context-recovery-envelope",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    name: "source_file",
                                    kind: "workspace_file",
                                    path: "src.txt",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const recoveryEnvelope: SupervisorRecoveryEnvelope = {
            envelope_id: "recovery-1",
            compiled_id: consumerNode.compiled_id,
            authored_id: consumerNode.authored_id,
            prior_execution_id: "exec__consumer__attempt_1",
            prior_attempt_evidence: {
                identity: {
                    execution_id: "exec__consumer__attempt_1",
                    authored_id: "consumer",
                    compiled_id: consumerNode.compiled_id
                },
                agent_paths: {
                    attempt_root: join(tempRoot, "prior-attempt"),
                    response_path: join(tempRoot, "prior-attempt", "agent", "response.md"),
                    artifacts_dir: join(tempRoot, "prior-attempt", "artifacts"),
                    artifact_paths: {
                        prior_handoff: join(tempRoot, "artifacts", "prior-handoff.md")
                    }
                },
                audit_paths: {
                    result_path: join(tempRoot, "prior-attempt", "runtime", "result.json")
                }
            },
            recovery_plan_path: join(tempRoot, "recovery-plan.json"),
            case_file_path: join(tempRoot, "case-file.json"),
            action: "retry_node",
            classification: "missing_context",
            failure_fingerprint: "fingerprint-1",
            repeated_fingerprint_count: 1,
            resume_point: "continue_from_prior_progress",
            workspace_decision: "preserve",
            resume_decision: {
                resume_point: "continue_from_prior_progress",
                restart_boundary: "node_attempt",
                workspace_decision: "preserve",
                reuse: ["The prior context discovery remains useful evidence."],
                discard: ["Discard the missing-context failure tactic."],
                reason_code: "evidence_delta_retry",
                confidence: "high",
                evidence: ["Supervisor rebuilt local context evidence."],
                required_next_action: "Read the rebuilt local agent context brief first.",
                validation_gate: ["Confirm the source file is used."]
            },
            preserve_progress: ["The prior context discovery remains useful evidence."],
            do_not_redo: ["Do not change the node contract."],
            required_next_action: "Read the rebuilt local agent context brief first.",
            retry_directive: {
                summary: "The retry needs recovered local context before the authored material.",
                must_do: ["Read the rebuilt local agent context brief first."],
                must_not_do: ["Do not change the node contract."],
                evidence_to_read: [
                    join(tempRoot, "human-debug", "interventions", "evidence-patch.md"),
                    join(tempRoot, "runtime", "context.json"),
                    join(tempRoot, "agent", "context.md"),
                    join(tempRoot, "artifacts", "prior-handoff.md")
                ],
                validation_focus: ["Confirm the source file is used."],
                unchanged_contract: {
                    goal: true,
                    acceptance_criteria: true,
                    constraints: true,
                    repo_authority: true,
                    sandbox: true,
                    declared_artifacts: true
                }
            },
            created_at: "2026-04-24T00:00:02.000Z"
        };
        const attempts = createAttemptRegistry();
        const witness = { id: "W1", criterion: "Every sum matches.", input: "row 7", expected: "3", observed: "4" };
        attempts.repair_witnesses.set("downstream", { execution_id: "rejected", witnesses: [witness] });
        const options = {
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_2",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts,
            recovery_envelope: { ...recoveryEnvelope, symptom_compiled_id: "downstream", symptom_execution_id: "rejected" }
        };
        const resolved = await resolveExecutionContext(options);
        expect(resolved.packet.materials.map((material) => material.key)).toEqual([
            "supervisor_recovery_envelope",
            "repair_witnesses",
            "source_file"
        ]);
        const handoff = JSON.parse(await readFile(resolved.packet.materials[1]!.pointer_path, "utf8"));
        expect(handoff).toEqual({ downstream_symptom: [witness] });
        const stale = await resolveExecutionContext({ ...options, execution_dir: join(tempRoot, "stale"),
            recovery_envelope: { ...options.recovery_envelope, symptom_execution_id: "superseded" } });
        expect(stale.packet.materials.some(material => material.key === "repair_witnesses")).toBe(false);
        expect(resolved.packet.materials[0]?.source).toEqual(expect.objectContaining({
            name: "supervisor_recovery_envelope",
            from: "runtime_supervisor_recovery"
        }));
        const recoveryBrief = await readFile(resolved.packet.materials[0]!.pointer_path, "utf8");
        expect(recoveryBrief).toContain("This is a retry. The original task contract is unchanged.");
        expect(recoveryBrief).toContain("The original goal, acceptance criteria, constraints, repo authority, sandbox, and declared artifacts are unchanged.");
        expect(recoveryBrief.indexOf("## Prior Failure")).toBeLessThan(recoveryBrief.indexOf("## What Changed"));
        expect(recoveryBrief.indexOf("## What Changed")).toBeLessThan(recoveryBrief.indexOf("## Required Next Action"));
        expect(recoveryBrief.indexOf("## Required Next Action")).toBeLessThan(recoveryBrief.indexOf("## Read First"));
        expect(recoveryBrief.indexOf("## Read First")).toBeLessThan(recoveryBrief.indexOf("## Preserve Progress"));
        expect(recoveryBrief.indexOf("## Preserve Progress")).toBeLessThan(recoveryBrief.indexOf("## Discard / Do Not Redo"));
        expect(recoveryBrief.indexOf("## Discard / Do Not Redo")).toBeLessThan(recoveryBrief.indexOf("## Validation Before Completion"));
        expect(recoveryBrief.indexOf("## Audit Metadata")).toBeGreaterThan(recoveryBrief.indexOf("## Validation Before Completion"));
        expect(recoveryBrief).toContain("Prior Attempt Evidence");
        expect(recoveryBrief).toContain(join(tempRoot, "prior-attempt", "agent", "response.md"));
        expect(recoveryBrief).not.toContain("Prior execution");
        expect(recoveryBrief).not.toContain("exec__consumer__attempt_1");
        expect(recoveryBrief).toContain(join(tempRoot, "artifacts", "prior-handoff.md"));
        expect(recoveryBrief).not.toContain("human-debug");
        expect(recoveryBrief).not.toContain("runtime/context.json");
        expect(recoveryBrief).not.toContain("agent/context.md");
        expect(recoveryBrief).not.toContain("evidence-patch.md");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("materializes workspace context and upstream artifacts into runtime context state", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-"));
        const repoDir = join(tempRoot, "repo");
        const upstreamDir = join(tempRoot, "upstream");
        await mkdir(repoDir, { recursive: true });
        await mkdir(upstreamDir, { recursive: true });
        await mkdir(resolveExecutionArtifactsDirectory(upstreamDir), { recursive: true });
        await writeFile(join(repoDir, "src.txt"), "source file\n");
        await writeFile(join(repoDir, "note.txt"), "operator note\n");
        await mkdir(join(upstreamDir, "context"), { recursive: true });
        await writeFile(join(upstreamDir, "context", "manifest.md"), "# Manifest\n");
        await writeFile(join(upstreamDir, "result.json"), JSON.stringify({ passed: true }));
        await writeFile(join(resolveExecutionArtifactsDirectory(upstreamDir), "verification.json"), JSON.stringify({ passed: true }));
        await writeFile(join(resolveExecutionArtifactsDirectory(upstreamDir), "artifact.json"), JSON.stringify({ passed: true }));
        const graph = compileGraph({
            version: "1",
            graph_id: "context-resolution",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "exec",
                        id: "source",
                        command: "placeholder",
                        artifacts: {
                            verification: {
                                from: "output_dir",
                                path: "verification.json",
                                description: "Structured verification result from the source node."
                            }
                        }
                    },
                    {
                        type: "exec",
                        id: "consume",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    name: "source_file",
                                    kind: "workspace_file",
                                    path: "src.txt",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                },
                                {
                                    name: "note",
                                    kind: "workspace_file",
                                    path: "note.txt",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                },
                                {
                                    kind: "artifact",
                                    ref: "source.verification",
                                    name: "verification",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const sourceNode = graph.nodes.find((node) => node.authored_id === "source")!;
        const consumeNode = graph.nodes.find((node) => node.authored_id === "consume")!;
        const attempts = createAttemptRegistry();
        const sourceAttempt = openNodeAttempt(attempts, sourceNode, upstreamDir);
        await closeFixtureAttempt(attempts, sourceAttempt.execution_id, {
            status: "passed",
            outcome: "passed",
            result_path: join(upstreamDir, "result.json"),
            context_manifest_path: join(upstreamDir, "context", "manifest.md"),
            artifacts: {
                verification: join(resolveExecutionArtifactsDirectory(upstreamDir), "verification.json")
            }
        });
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumeNode,
            execution_id: "exec__consume__attempt_1",
            execution_dir: join(tempRoot, "consume"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts
        });
        expect(resolved.packet.materials).toHaveLength(3);
        expect(resolved.packet.materials.find((item) => item.key === "verification")?.description).toContain("Producer artifact: Structured verification result from the source node.");
        expect(resolved.packet.omitted).toEqual([]);
        const manifest = await readFile(resolved.manifest_path, "utf8");
        expect(manifest).toContain("Context entries are pointers.");
        expect(manifest).toContain("## Pointers");
        expect(manifest).toContain("| Name | Kind | Pointer | What | Why |");
        expect(manifest).not.toContain("## Task Context");
        expect(manifest).not.toContain("Omitted items");
        expect(manifest).not.toContain("Pointer items");
        expect(manifest).toContain("src.txt");
        expect(manifest).toContain("Pointer evidence used by the node under test.");
        expect(manifest).not.toContain("Producer artifact:");
        expect(manifest).not.toContain("Tokenizer");
        expect(manifest).not.toContain("Compiled node");
        expect(await readFile(resolved.provenance_path, "utf8")).toContain("\"compiled_id\"");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("records if_available missing context references instead of failing resolution", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-if-available-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        const graph = compileGraph({
            version: "1",
            graph_id: "context-if-available-missing",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "exec",
                        id: "source",
                        command: "placeholder"
                    },
                    {
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    kind: "artifact",
                                    ref: "source.agent_response",
                                    name: "source_response",
                                    if_available: true,
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        });
        expect(resolved.packet.materials).toEqual([]);
        expect(resolved.packet.omitted).toEqual([
            expect.objectContaining({
                key: "source_response",
                source: expect.objectContaining({
                    ref: "source.agent_response",
                    name: "source_response",
                    node: "source",
                    artifact: "agent_response",
                    if_available: true,
                    what: "Pointer evidence used by the node under test.",
                    why: "This context is required by the test scenario."
                }),
                description: expect.stringContaining("Producer artifact: Final response captured from the producer node."),
                reason: 'No execution matched "source".',
                if_available: true
            })
        ]);
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("automatically materializes repeat history from completed prior iterations", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-repeat-history-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        const graph = compileGraph({
            version: "1",
            graph_id: "repeat-history",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "repeat",
                        id: "repair",
                        max_attempts: 3,
                        body: {
                            type: "sequence",
                            id: "body",
                            steps: [
                                {
                                    type: "agent",
                                    id: "implement",
                                    intent: {
                                        goal: "Implement the fix.",
                                        acceptance_criteria: ["The node satisfies its acceptance criteria."],
                                        constraints: []
                                    },
                                    artifacts: {
                                        fix_log: {
                                            from: "output_dir",
                                            path: "fix-log.md",
                                            description: "Notes about the attempted fix."
                                        }
                                    }
                                },
                                {
                                    type: "check",
                                    id: "verify",
                                    check_kind: "deterministic",
                                    command: "npm"
                                }
                            ]
                        },
                        until: {
                            node: "verify"
                        }
                    }
                ]
            }
        });
        const implementNode = graph.nodes.find((node) => node.authored_id === "implement")!;
        const verifyNode = graph.nodes.find((node) => node.authored_id === "verify")!;
        const repeatScopeId = implementNode.repeat_scope_id!;
        const attempts = createAttemptRegistry();
        const implementDir = join(tempRoot, "implement-iteration-1");
        const verifyDir = join(tempRoot, "verify-iteration-1");
        const currentDir = join(tempRoot, "implement-iteration-2");
        await mkdir(implementDir, { recursive: true });
        await mkdir(verifyDir, { recursive: true });
        await mkdir(currentDir, { recursive: true });
        await mkdir(resolveExecutionArtifactsDirectory(implementDir), { recursive: true });
        await mkdir(resolveExecutionArtifactsDirectory(verifyDir), { recursive: true });
        await writeFile(join(resolveExecutionArtifactsDirectory(implementDir), "agent-response.md"), "Tried parser normalization.\nNot tried tokenizer changes.\n");
        await writeFile(join(implementDir, "result.json"), JSON.stringify({ exit_code: 0 }));
        await writeFile(join(resolveExecutionArtifactsDirectory(implementDir), "fix-log.md"), "Changed parser branch.\n");
        await writeFile(join(verifyDir, "result.json"), JSON.stringify({
            passed: false,
            summary: "parser.test.ts still fails",
            exit_code: 1
        }));
        await writeFile(join(resolveExecutionArtifactsDirectory(verifyDir), "verification.json"), JSON.stringify({
            passed: false,
            summary: "parser.test.ts still fails",
            exit_code: 1
        }));
        await writeFile(join(verifyDir, "stdout.log"), "expected token count 3, received 2\n");
        await writeFile(join(verifyDir, "stderr.log"), "parser.test.ts failed\n");
        const priorImplement = openNodeAttempt(attempts, implementNode, implementDir, {
            repeat_scope_id: repeatScopeId,
            iteration_index: 1
        });
        await closeFixtureAttempt(attempts, priorImplement.execution_id, {
            status: "passed",
            outcome: "passed",
            result_path: join(implementDir, "result.json"),
            artifacts: {
                agent_response: join(resolveExecutionArtifactsDirectory(implementDir), "agent-response.md"),
                fix_log: join(resolveExecutionArtifactsDirectory(implementDir), "fix-log.md")
            }
        });
        const priorVerify = openNodeAttempt(attempts, verifyNode, verifyDir, {
            repeat_scope_id: repeatScopeId,
            iteration_index: 1
        });
        await closeFixtureAttempt(attempts, priorVerify.execution_id, {
            status: "failed",
            outcome: "failed",
            result_path: join(verifyDir, "result.json"),
            stdout_log_path: join(verifyDir, "stdout.log"),
            stderr_log_path: join(verifyDir, "stderr.log"),
            artifacts: {
                verification_json: join(resolveExecutionArtifactsDirectory(verifyDir), "verification.json")
            }
        });
        const currentAttempt = openNodeAttempt(attempts, implementNode, currentDir, {
            repeat_scope_id: repeatScopeId,
            iteration_index: 2
        });
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: implementNode,
            execution_id: currentAttempt.execution_id,
            execution_dir: currentDir,
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts
        });
        const history = resolved.packet.materials.find((item) => item.key === "repeat_history");
        expect(history).toEqual(expect.objectContaining({
            description: "Deterministic summary of completed prior iterations in the enclosing repeat scope."
        }));
        expect(history?.source).toEqual({
            name: "repeat_history",
            from: "runtime_repeat_history",
            repeat_scope_id: repeatScopeId,
            current_iteration: 2
        });
        const historyText = await readFile(history!.pointer_path, "utf8");
        expect(historyText).toContain("Current iteration: 2 of 3");
        expect(historyText).toContain("Loop continued because `verify` failed.");
        expect(historyText).toContain("Tried parser normalization.");
        expect(historyText).toContain("Not tried tokenizer changes.");
        expect(historyText).toContain("parser.test.ts still fails");
        expect(historyText).toContain("parser.test.ts failed");
        expect(await readFile(resolved.manifest_path, "utf8")).toContain("repeat_history");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("keeps first-iteration repeat history out of agent-facing context", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-repeat-history-first-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        await writeFile(join(repoDir, "AGENTS.md"), "Follow repo instructions.\n");
        await writeFile(join(repoDir, "AGENTS.override.md"), "Review rule.\n");
        const graph = compileGraph({
            version: "1",
            graph_id: "repeat-history-first",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "repeat",
                        id: "repair",
                        max_attempts: 2,
                        body: {
                            type: "sequence",
                            id: "body",
                            steps: [
                                {
                                    type: "agent",
                                    id: "implement",
                                    intent: {
                                        goal: "Implement the fix.",
                                        acceptance_criteria: ["The node satisfies its acceptance criteria."],
                                        constraints: []
                                    }
                                },
                                {
                                    type: "check",
                                    id: "verify",
                                    check_kind: "deterministic",
                                    command: "npm"
                                }
                            ]
                        },
                        until: {
                            node: "verify"
                        }
                    }
                ]
            }
        });
        const implementNode = graph.nodes.find((node) => node.authored_id === "implement")!;
        const attempts = createAttemptRegistry();
        const currentAttempt = openNodeAttempt(attempts, implementNode, join(tempRoot, "current"), {
            repeat_scope_id: implementNode.repeat_scope_id!,
            iteration_index: 1
        });
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: implementNode,
            execution_id: currentAttempt.execution_id,
            execution_dir: join(tempRoot, "current"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts
        });
        const provenance = JSON.parse(await readFile(resolved.provenance_path, "utf8"));
        expect(provenance.harness_instructions.files).toEqual([
            expect.objectContaining({ path: "AGENTS.override.md", digest: expect.any(String) }),
            expect.objectContaining({ path: "AGENTS.md", digest: expect.any(String) })
        ]);
        expect(resolved.packet.materials.find((item) => item.key === "repeat_history")).toBeUndefined();
        expect(resolved.packet.omitted).toEqual(expect.arrayContaining([
            expect.objectContaining({
                key: "repeat_history",
                reason: "No prior repeat iterations have completed.",
                if_available: true
            })
        ]));
        const manifest = await readFile(resolved.manifest_path, "utf8");
        expect(manifest).not.toContain("repeat_history");
        expect(manifest).not.toContain("Omitted");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("resolves context selectors against repeat iteration and attempt filters", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-selectors-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        const graph = compileGraph({
            version: "1",
            graph_id: "context-selector-resolution",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "repeat",
                        id: "retry",
                        max_attempts: 3,
                        body: {
                            type: "sequence",
                            id: "body",
                            steps: [
                                {
                                    type: "exec",
                                    id: "produce",
                                    command: "placeholder",
                                    artifacts: {
                                        report: {
                                            from: "output_dir",
                                            path: "report.md",
                                            description: "Markdown report produced by the repeat body."
                                        }
                                    }
                                },
                                {
                                    type: "check",
                                    id: "verify",
                                    check_kind: "deterministic",
                                    command: "placeholder"
                                }
                            ]
                        },
                        until: {
                            node: "verify"
                        }
                    },
                    {
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    kind: "artifact",
                                    ref: "produce.report",
                                    name: "latest_passed_report",
                                    iteration: "latest_passed",
                                    attempt: "latest",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                },
                                {
                                    kind: "artifact",
                                    ref: "produce.report",
                                    name: "iteration_2_attempt_2_report",
                                    iteration: 2,
                                    attempt: 2,
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const produceNode = graph.nodes.find((node) => node.authored_id === "produce")!;
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const attempts = createAttemptRegistry();
        const repeatScopeId = produceNode.repeat_scope_id!;
        const reportOne = join(tempRoot, "iteration-1-report.md");
        const reportTwoFailed = join(tempRoot, "iteration-2-attempt-2-report.md");
        const reportTwoLatest = join(tempRoot, "iteration-2-latest-report.md");
        await writeFile(reportOne, "iteration 1\n");
        await writeFile(reportTwoFailed, "iteration 2 attempt 2\n");
        await writeFile(reportTwoLatest, "iteration 2 latest\n");
        const firstAttempt = openNodeAttempt(attempts, produceNode, join(tempRoot, "attempt-1"), {
            repeat_scope_id: repeatScopeId,
            iteration_index: 1
        });
        await closeFixtureAttempt(attempts, firstAttempt.execution_id, {
            status: "passed",
            outcome: "passed",
            artifacts: { report: reportOne }
        });
        const secondAttempt = openNodeAttempt(attempts, produceNode, join(tempRoot, "attempt-2"), {
            repeat_scope_id: repeatScopeId,
            iteration_index: 2
        });
        await closeFixtureAttempt(attempts, secondAttempt.execution_id, {
            status: "failed",
            outcome: "failed",
            artifacts: { report: reportTwoFailed }
        });
        const thirdAttempt = openNodeAttempt(attempts, produceNode, join(tempRoot, "attempt-3"), {
            repeat_scope_id: repeatScopeId,
            iteration_index: 2
        });
        await closeFixtureAttempt(attempts, thirdAttempt.execution_id, {
            status: "passed",
            outcome: "passed",
            artifacts: { report: reportTwoLatest }
        });
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts
        });
        expect(resolved.packet.materials).toHaveLength(2);
        expect(resolved.packet.materials.map((item) => item.description)).toEqual([
            expect.stringContaining("Producer artifact: Markdown report produced by the repeat body."),
            expect.stringContaining("Producer artifact: Markdown report produced by the repeat body.")
        ]);
        expect(await readFile(resolved.packet.materials[0]!.pointer_path, "utf8")).toBe("iteration 2 latest\n");
        expect(await readFile(resolved.packet.materials[1]!.pointer_path, "utf8")).toBe("iteration 2 attempt 2\n");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("resolves the previous-iteration selector relative to the consumer iteration", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-previous-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        const graph = compileGraph({
            version: "1",
            graph_id: "context-previous-selector",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "repeat",
                        id: "retry",
                        max_attempts: 3,
                        body: {
                            type: "sequence",
                            id: "body",
                            steps: [
                                {
                                    type: "exec",
                                    id: "produce",
                                    command: "placeholder",
                                    artifacts: {
                                        report: {
                                            from: "output_dir",
                                            path: "report.md",
                                            description: "Markdown report produced by the repeat body."
                                        }
                                    }
                                },
                                {
                                    type: "exec",
                                    id: "diff",
                                    command: "placeholder",
                                    support: {
                                        context: [
                                            {
                                                kind: "artifact",
                                                ref: "produce.report",
                                                name: "previous_report",
                                                iteration: "previous",
                                                if_available: true,
                                                what: "Pointer evidence used by the node under test.",
                                                why: "This context is required by the test scenario."
                                            }
                                        ]
                                    }
                                },
                                {
                                    type: "check",
                                    id: "verify",
                                    check_kind: "deterministic",
                                    command: "placeholder"
                                }
                            ]
                        },
                        until: {
                            node: "verify"
                        }
                    }
                ]
            }
        });
        const produceNode = graph.nodes.find((node) => node.authored_id === "produce")!;
        const diffNode = graph.nodes.find((node) => node.authored_id === "diff")!;
        const attempts = createAttemptRegistry();
        const repeatScopeId = produceNode.repeat_scope_id!;
        const reportOne = join(tempRoot, "iter-1.md");
        const reportTwo = join(tempRoot, "iter-2.md");
        await writeFile(reportOne, "iteration 1 output\n");
        await writeFile(reportTwo, "iteration 2 output\n");
        const produceIter1 = openNodeAttempt(attempts, produceNode, join(tempRoot, "produce-1"), {
            repeat_scope_id: repeatScopeId,
            iteration_index: 1
        });
        await closeFixtureAttempt(attempts, produceIter1.execution_id, {
            status: "passed",
            outcome: "passed",
            artifacts: { report: reportOne }
        });
        const produceIter2 = openNodeAttempt(attempts, produceNode, join(tempRoot, "produce-2"), {
            repeat_scope_id: repeatScopeId,
            iteration_index: 2
        });
        await closeFixtureAttempt(attempts, produceIter2.execution_id, {
            status: "passed",
            outcome: "passed",
            artifacts: { report: reportTwo }
        });
        const diffIter2 = openNodeAttempt(attempts, diffNode, join(tempRoot, "diff-2"), {
            repeat_scope_id: repeatScopeId,
            iteration_index: 2
        });
        const resolvedSecond = await resolveExecutionContext({
            compiled_graph: graph,
            node: diffNode,
            execution_id: diffIter2.execution_id,
            execution_dir: join(tempRoot, "diff-context-2"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts
        });
        const previousMaterial = resolvedSecond.packet.materials.find((item) => item.key === "previous_report");
        expect(previousMaterial).toBeDefined();
        expect(await readFile(previousMaterial!.pointer_path, "utf8")).toBe("iteration 1 output\n");
        await closeFixtureAttempt(attempts, diffIter2.execution_id, {
            status: "passed",
            outcome: "passed",
            artifacts: {}
        });
        const diffIter1 = openNodeAttempt(attempts, diffNode, join(tempRoot, "diff-1"), {
            repeat_scope_id: repeatScopeId,
            iteration_index: 1
        });
        const resolvedFirst = await resolveExecutionContext({
            compiled_graph: graph,
            node: diffNode,
            execution_id: diffIter1.execution_id,
            execution_dir: join(tempRoot, "diff-context-1"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts
        });
        expect(resolvedFirst.packet.materials.find((item) => item.key === "previous_report")).toBeUndefined();
        expect(resolvedFirst.packet.omitted.some((item) => item.key === "previous_report" && item.if_available === true)).toBe(true);
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("records pointer metadata without copying source text", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-pointer-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        await writeFile(join(repoDir, "large-note.md"), [
            "# Large note",
            "",
            "Line one should survive.",
            "Line two should survive.",
            "Line three should remain available because context is pointer-only."
        ].join("\n"), "utf8");
        const graph = compileGraph({
            version: "1",
            graph_id: "context-pointer",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    name: "large_note",
                                    kind: "workspace_file",
                                    path: "large-note.md",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const executionDir = join(tempRoot, "consumer");
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: executionDir,
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        });
        expect(resolved.packet.materials).toHaveLength(1);
        expect(resolved.packet.materials[0]).toEqual(expect.objectContaining({
            key: "large_note",
            pointer_path: join(repoDir, "large-note.md"),
            digest: expect.stringMatching(/^[a-f0-9]{64}$/),
            size_bytes: expect.any(Number)
        }));
        const pointerContents = await readFile(resolved.packet.materials[0]!.pointer_path, "utf8");
        const summary = await readFile(resolved.manifest_path, "utf8");
        expect(pointerContents).toContain("Line three should remain available because context is pointer-only.");
        expect(summary).toContain("The runtime does not copy or truncate source context");
        expect(summary).not.toContain("Truncated");
        expect(summary).not.toContain("provenance");
        await expect(readdir(executionDir)).resolves.not.toContain("context");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("fails a missing required live file before rendering agent context", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-missing-file-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        const graph = compileGraph({
            version: "1",
            graph_id: "context-missing-live-file",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        await expect(resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        })).rejects.toMatchObject({
            failure_code: "unresolved_context",
            message: 'Requested context workspace file "watched.txt" was not found at execution time.'
        });
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("keeps non-UTF-8 file inputs as pointers with digests", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-binary-file-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        await writeFile(join(repoDir, "binary.dat"), Buffer.from([0xff, 0xfe, 0xfd]));
        const graph = compileGraph({
            version: "1",
            graph_id: "context-binary-file",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                                    name: "binary",
                                    kind: "workspace_file",
                                    path: "binary.dat",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        });
        expect(resolved.packet.materials).toEqual([
            expect.objectContaining({
                key: "binary",
                pointer_path: join(repoDir, "binary.dat"),
                digest: expect.stringMatching(/^[a-f0-9]{64}$/),
                size_bytes: 3
            })
        ]);
        expect(resolved.packet.omitted).toEqual([]);
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("fails required glob context when it matches no files", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-empty-glob-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        const graph = compileGraph({
            version: "1",
            graph_id: "context-empty-glob",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                                    name: "markdown",
                                    kind: "workspace_glob",
                                    path: "*.md",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        await expect(resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        })).rejects.toMatchObject({
            failure_code: "unresolved_context",
            message: 'Requested context workspace glob "*.md" matched no files after ignore filtering at execution time.'
        });
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("uses sorted filesystem glob resolution and caps matches after sorting", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-fs-glob-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        await writeFile(join(repoDir, "z-last.md"), "z-last\n");
        await writeFile(join(repoDir, "a-first.md"), "a-first\n");
        await writeFile(join(repoDir, "m-middle.md"), "m-middle\n");
        const graph = compileGraph({
            version: "1",
            graph_id: "context-fs-glob",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    name: "markdown",
                                    kind: "workspace_glob",
                                    path: "*.md",
                                    max_files: 2,
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        });
        expect(resolved.packet.materials).toHaveLength(1);
        expect(resolved.packet.materials[0]).toEqual(expect.objectContaining({
            key: "markdown",
            priority_bucket: "reference_set",
            is_broad_reference: true,
            source_authored_order: 0,
            match_count: 3,
            included_count: 2
        }));
        const indexText = await readFile(resolved.packet.materials[0]!.pointer_path, "utf8");
        expect(indexText).toContain("# Context Glob: markdown");
        expect(indexText).toContain("Pattern: `*.md`");
        expect(indexText).toContain("Matches found: 3");
        expect(indexText).toContain("Matches included: 2");
        expect(indexText).toContain("Limit: 2");
        expect(indexText).toContain("This set was limited from 3 matches to 2 included files.");
        expect(indexText).toContain("| 1 | `a-first.md` |");
        expect(indexText).toContain("| 2 | `m-middle.md` |");
        expect(indexText).not.toContain("z-last.md");
        const manifest = await readFile(resolved.manifest_path, "utf8");
        expect(manifest).toContain("## Reference Sets");
        expect(manifest).toContain("| `markdown` | `workspace_glob` | `runtime/globs/markdown.md` | 2 of 3 | This context is required by the test scenario. |");
        expect(manifest).not.toContain("a-first.md");
        expect(resolved.packet.totals).toEqual({
            pointer_count: 1,
            file_count: 2
        });
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("renders mixed context into priority sections and keeps glob file provenance in runtime state", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-priority-"));
        const repoDir = join(tempRoot, "repo");
        const producerDir = join(tempRoot, "producer");
        await mkdir(join(repoDir, "docs"), { recursive: true });
        await mkdir(resolveExecutionArtifactsDirectory(producerDir), { recursive: true });
        await writeFile(join(repoDir, "requirements.md"), "requirements\n", "utf8");
        await writeFile(join(repoDir, "docs", "a.md"), "a doc\n", "utf8");
        await writeFile(join(repoDir, "docs", "b.md"), "b doc\n", "utf8");
        await writeFile(join(resolveExecutionArtifactsDirectory(producerDir), "handoff.md"), "upstream handoff\n", "utf8");
        const graph = compileGraph({
            version: "1",
            graph_id: "context-priority",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "exec",
                        id: "producer",
                        command: "placeholder",
                        artifacts: {
                            handoff: {
                                from: "output_dir",
                                path: "handoff.md",
                                description: "Producer handoff."
                            }
                        }
                    },
                    {
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    kind: "artifact",
                                    ref: "producer.handoff",
                                    name: "producer_handoff",
                                    what: "Upstream handoff.",
                                    why: "It defines the current repair target."
                                },
                                {
                                    name: "requirements",
                                    kind: "workspace_file",
                                    path: "requirements.md",
                                    what: "Requirements.",
                                    why: "They constrain the task."
                                },
                                {
                                    name: "docs",
                                    kind: "workspace_glob",
                                    path: "docs/*.md",
                                    what: "Reference docs.",
                                    why: "Search selectively when requirements need more detail."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const producerNode = graph.nodes.find((node) => node.authored_id === "producer")!;
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const attempts = createAttemptRegistry();
        const producerAttempt = openNodeAttempt(attempts, producerNode, producerDir);
        await closeFixtureAttempt(attempts, producerAttempt.execution_id, {
            status: "passed",
            outcome: "passed",
            artifacts: {
                handoff: join(resolveExecutionArtifactsDirectory(producerDir), "handoff.md")
            }
        });
        const executionDir = join(tempRoot, "consumer");
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: executionDir,
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts
        });
        const manifest = await readFile(resolved.manifest_path, "utf8");
        expect(manifest).toContain("Open read-first pointers before broad search unless the task clearly requires discovery.");
        expect(manifest).toContain("## Current Work");
        expect(manifest).toContain("## Task Context");
        expect(manifest).toContain("## Reference Sets");
        expect(manifest.indexOf("## Current Work")).toBeLessThan(manifest.indexOf("## Task Context"));
        expect(manifest.indexOf("## Task Context")).toBeLessThan(manifest.indexOf("## Reference Sets"));
        expect(manifest).toContain("| `producer_handoff` | `artifact` |");
        expect(manifest).toContain("| `requirements` | `workspace_file` |");
        expect(manifest).toContain("| `docs` | `workspace_glob` | `runtime/globs/docs.md` | 2 of 2 | Search selectively when requirements need more detail. |");
        expect(manifest).not.toContain("human-debug");
        const contextPacket = JSON.parse(await readFile(resolveExecutionRuntimeContextPath(executionDir), "utf8")) as {
            materials: Array<{
                key: string;
                priority_bucket?: string;
                priority_rank?: number;
                source_authored_order?: number;
                match_count?: number;
                included_count?: number;
                glob_files?: Array<{ path: string; resolved_path: string; digest: string; size_bytes: number }>;
            }>;
        };
        expect(contextPacket.materials.map((item) => [item.key, item.priority_bucket, item.priority_rank])).toEqual([
            ["producer_handoff", "current_work", 0],
            ["requirements", "task_context", 0],
            ["docs", "reference_set", 0]
        ]);
        const globMaterial = contextPacket.materials.find((item) => item.key === "docs")!;
        expect(globMaterial).toEqual(expect.objectContaining({
            source_authored_order: 2,
            match_count: 2,
            included_count: 2
        }));
        expect(globMaterial.glob_files).toEqual([
            expect.objectContaining({
                path: "docs/a.md",
                resolved_path: join(repoDir, "docs", "a.md"),
                digest: expect.any(String),
                size_bytes: (await stat(join(repoDir, "docs", "a.md"))).size
            }),
            expect.objectContaining({
                path: "docs/b.md",
                resolved_path: join(repoDir, "docs", "b.md"),
                digest: expect.any(String),
                size_bytes: (await stat(join(repoDir, "docs", "b.md"))).size
            })
        ]);
        const provenance = JSON.parse(await readFile(resolved.provenance_path, "utf8")) as {
            workspace_context: Array<{ key: string; files?: Array<{ size_bytes?: number }> }>;
        };
        expect(provenance.workspace_context.find((entry) => entry.key === "docs")?.files).toEqual([
            expect.objectContaining({ path: "docs/a.md", size_bytes: (await stat(join(repoDir, "docs", "a.md"))).size }),
            expect.objectContaining({ path: "docs/b.md", size_bytes: (await stat(join(repoDir, "docs", "b.md"))).size })
        ]);
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("filters glob inputs through root ignore files and hard runtime excludes", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-ignore-glob-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(join(repoDir, "src"), { recursive: true });
        await mkdir(join(repoDir, "ignored-dir"), { recursive: true });
        await mkdir(join(repoDir, "node_modules"), { recursive: true });
        await mkdir(join(repoDir, ".task-runtime"), { recursive: true });
        await mkdir(join(repoDir, ".agentflow"), { recursive: true });
        await mkdir(join(repoDir, ".agentflow-runtime"), { recursive: true });
        await writeFile(join(repoDir, ".gitignore"), "ignored-dir/\n");
        await writeFile(join(repoDir, ".ignore"), "src/extra.md\n");
        await writeFile(join(repoDir, "src", "keep.md"), "keep\n");
        await writeFile(join(repoDir, "src", "extra.md"), "extra\n");
        await writeFile(join(repoDir, "ignored-dir", "nested.md"), "nested\n");
        await writeFile(join(repoDir, "node_modules", "vendor.md"), "vendor\n");
        await writeFile(join(repoDir, ".task-runtime", "run.md"), "run\n");
        await writeFile(join(repoDir, ".agentflow", "run.md"), "run\n");
        await writeFile(join(repoDir, ".agentflow-runtime", "run.md"), "run\n");
        const graph = compileGraph({
            version: "1",
            graph_id: "context-ignore-glob",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                                    name: "markdown",
                                    kind: "workspace_glob",
                                    path: "**/*.md",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        });
        expect(resolved.packet.materials).toHaveLength(1);
        const indexText = await readFile(resolved.packet.materials[0]!.pointer_path, "utf8");
        expect(indexText).toContain("| 1 | `src/keep.md` |");
        expect(indexText).not.toContain("ignored-dir/skip.md");
        expect(indexText).not.toContain("node_modules/skip.md");
        expect(indexText).not.toContain(".task-runtime/run.md");
        expect(indexText).not.toContain(".agentflow/run.md");
        expect(indexText).not.toContain(".agentflow-runtime/run.md");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("lets explicit file inputs bypass ignore filtering", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-ignore-file-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        await writeFile(join(repoDir, ".gitignore"), "ignored.md\n");
        await writeFile(join(repoDir, "ignored.md"), "still available\n");
        const graph = compileGraph({
            version: "1",
            graph_id: "context-ignore-file",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                                    name: "ignored",
                                    kind: "workspace_file",
                                    path: "ignored.md",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        });
        expect(resolved.packet.materials).toHaveLength(1);
        expect(await readFile(resolved.packet.materials[0]!.pointer_path, "utf8")).toBe("still available\n");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("does not fail solely because many small files are referenced", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-many-files-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        for (const [index, contents] of ["one", "two", "three", "four", "five"].entries()) {
            await writeFile(join(repoDir, `note-${index + 1}.md`), `${contents}\n`, "utf8");
        }
        const graph = compileGraph({
            version: "1",
            graph_id: "context-many-small-files",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    name: "markdown",
                                    kind: "workspace_glob",
                                    path: "*.md",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: join(tempRoot, "consumer"),
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        });
        expect(resolved.packet.materials).toHaveLength(1);
        expect(resolved.packet.totals).toEqual({
            pointer_count: 1,
            file_count: 5
        });
        await rm(tempRoot, { recursive: true, force: true });
    });
        it("points at all requested context items with provenance metadata", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-context-pointers-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        await writeFile(join(repoDir, "first.txt"), "one", "utf8");
        await writeFile(join(repoDir, "second.txt"), "two", "utf8");
        const graph = compileGraph({
            version: "1",
            graph_id: "context-pointers",
            repos: {
                main: { path: "." }
            },
            defaults: {
                launch_profile: "default"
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
                        type: "exec",
                        id: "consumer",
                        command: "placeholder",
                        support: {
                            context: [
                                {
                                    name: "first",
                                    kind: "workspace_file",
                                    path: "first.txt",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                },
                                {
                                    name: "second",
                                    kind: "workspace_file",
                                    path: "second.txt",
                                    what: "Pointer evidence used by the node under test.",
                                    why: "This context is required by the test scenario."
                                }
                            ]
                        }
                    }
                ]
            }
        });
        const consumerNode = graph.nodes.find((node) => node.authored_id === "consumer")!;
        const executionDir = join(tempRoot, "consumer");
        const resolved = await resolveExecutionContext({
            compiled_graph: graph,
            node: consumerNode,
            execution_id: "exec__consumer__attempt_1",
            execution_dir: executionDir,
            workspace_path: repoDir,
            repo_workspaces: {
                main: repoDir
            },
            attempts: createAttemptRegistry()
        });
        expect(resolved.packet.materials.map((material) => material.key)).toEqual(["first", "second"]);
        expect(resolved.packet.materials.map((material) => material.pointer_path)).toEqual([
            join(repoDir, "first.txt"),
            join(repoDir, "second.txt")
        ]);
        await expect(readdir(executionDir)).resolves.not.toContain("context");
        await rm(tempRoot, { recursive: true, force: true });
    });
});
