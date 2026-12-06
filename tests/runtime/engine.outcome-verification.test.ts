import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AuthoredGraphDocument } from "../../src/graph/authored.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import { getHarnessCapabilities } from "../../src/graph/harness_capabilities.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import {
    resolveExecutionArtifactsDirectory,
    resolveExecutionHumanDebugVerifierDirectory,
    resolveExecutionRuntimeCompletionPacketPath,
    resolveExecutionRuntimeVerifierPath
} from "../../src/artifacts/paths.js";
import { createAttemptRegistry, openNodeAttempt } from "../../src/runtime/attempts.js";
import { runOutcomeVerification } from "../../src/runtime/verification/verifier.js";
import { createAuthorityRequest } from "../../src/runtime/authority.js";
import { runCompiledGraph } from "../../src/runtime/core/engine.js";
import { createResumedRuntimeSession } from "../../src/runtime/resume.js";
import { readExecutionManifest } from "../../src/artifacts/reader.js";
import type { AgentInvocation, HarnessAdapter } from "../../src/runtime/harness/types.js";
import { markInvocationRuntimeReady } from "../helpers/agentflow-runtime.js";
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
    const normalized = normalizeAuthoredGraphDocument({
        intent: {
            goal: `Exercise ${document.graph_id}.`,
            acceptance_criteria: ["The runtime behavior matches the test contract."]
        },
        ...withNodeIntentDefaults(document)
    });
    expect(normalized.diagnostics).toEqual([]);
    const launch = resolveLaunchConfig(normalized.document!);
    const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes);
    expect(compilation.diagnostics).toEqual([]);
    return compilation.compiled_graph!;
}
function fencedJson(payload: Record<string, unknown>): string {
    return ["```json", JSON.stringify(payload, null, 2), "```"].join("\n");
}
const workerCriterion = "The implementation actually does the work.";
function witness(input: string, expected: string, observed: string) {
    return { criterion: workerCriterion, input, expected, observed };
}
function recheck(id: string, input: string) {
    return { id, input, status: "satisfied", observed: "Expected result reproduced", evidence: "Focused fixture assertion passed." };
}
function passingVerification(summary = "Verifier accepts.", rechecks?: ReturnType<typeof recheck>[]): string {
    return fencedJson({
        passed: true,
        summary,
        findings: [],
        ...(rechecks ? { rechecks } : {})
    });
}
function failingVerification(category: string, summary: string): string {
    return fencedJson({
        passed: false,
        summary,
        findings: [
            {
                severity: "blocker",
                category,
                witness: witness("task output", "requested result", "incomplete result"),
                evidence: "Captured agent response does not satisfy the acceptance criteria.",
                recommendation: "Address the blocker and re-run the node."
            }
        ]
    });
}
function harnessOk(invocation: AgentInvocation, lastMessage = "agent done"): Awaited<ReturnType<HarnessAdapter["run"]>> {
    void invocation;
    return {
        status: "passed",
        exitCode: 0,
        transcript: { last_message: lastMessage }
    };
}
function makeAgentGraph(graphId: string, agentNodeId = "implement") {
    return compileGraph({
        version: "1",
        graph_id: graphId,
        intent: {
            goal: `Run ${graphId}.`,
            acceptance_criteria: ["Agent ships the change.", "Outcome verifier accepts the change."]
        },
        repos: { main: { path: "." } },
        defaults: { launch_profile: "default", workspace_backend: "inplace" },
        profiles: { default: { harness: "codex-cli" } },
        graph: {
            type: "sequence",
            id: "root",
            steps: [
                {
                    type: "agent",
                    id: agentNodeId,
                    intent: {
                        goal: "Implement the change such that the verifier passes.",
                        acceptance_criteria: ["The implementation actually does the work."],
                        constraints: []
                    }
                }
            ]
        }
    });
}
function buildHarness(handler: (invocation: AgentInvocation) => Promise<Awaited<ReturnType<HarnessAdapter["run"]>>>): HarnessAdapter {
    return {
        kind: "codex-cli",
        capabilities: getHarnessCapabilities("codex-cli")!,
        async run(invocation) {
            if (invocation.promptKind === "delivery_curator") {
                return createPassingDeliveryHarness().run(invocation);
            }
            const result = await handler(invocation);
            await markInvocationRuntimeReady(invocation, result);
            return result;
        },
        async cancel() {
            return;
        }
    };
}
describe("runtime engine outcome verification", () => {
    it("emits outcome.verified passed=true and persists verify-outcome artifacts when the verifier accepts", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-pass-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = makeAgentGraph("verify-pass");
        let agentCalls = 0;
        let verifierCalls = 0;
        const harness = buildHarness(async (invocation) => {
            if (invocation.promptKind === "delivery_curator") {
                return createPassingDeliveryHarness().run(invocation);
            }
            if (invocation.promptKind === "outcome_verification") {
                verifierCalls += 1;
                return harnessOk(invocation, passingVerification("Verifier OK."));
            }
            agentCalls += 1;
            const response = "Fixed the handling of the literal INTENTIONAL_FAILURE_DO_NOT_ACCEPT and verified the change.";
            await writeFile(join(invocation.outputDir, "agent-response.md"), response, "utf8");
            return harnessOk(invocation, response);
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        expect(run.outcome).toBe("passed");
        expect(agentCalls).toBe(1);
        expect(verifierCalls).toBe(1);
        const verifiedEvents = run.events.filter((event) => event.type === "outcome.verified");
        expect(verifiedEvents).toHaveLength(1);
        expect(verifiedEvents[0]?.payload).toEqual(expect.objectContaining({
            passed: true,
            findings_count: 0,
            blockers_count: 0,
            verifier_harness: "codex-cli"
        }));
        const attempt = run.attempts[0]!;
        const verifyJsonPath = resolveExecutionRuntimeVerifierPath(attempt.execution_dir);
        const verifyMdPath = join(resolveExecutionHumanDebugVerifierDirectory(attempt.execution_dir), "verdict.md");
        const parsed = JSON.parse(await readFile(verifyJsonPath, "utf8")) as {
            passed: boolean;
            verifier_metadata: {
                parse_status: string;
                harness: string;
            };
        };
        expect(parsed.passed).toBe(true);
        expect(parsed.verifier_metadata.parse_status).toBe("ok");
        expect(parsed.verifier_metadata.harness).toBe("codex-cli");
        expect(await readFile(verifyMdPath, "utf8")).toContain("Verdict: `passed`");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("does not synthesize missing declared artifacts from the final response", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-no-synth-artifact-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = compileGraph({
            version: "1",
            graph_id: "no-synth-artifact",
            intent: {
                goal: "Run without synthesizing missing artifacts.",
                acceptance_criteria: ["Declared artifacts are real current-attempt outputs."]
            },
            supervision: {
                profile: "supervisor",
                max_total_interventions: 2
            },
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: {
                default: { harness: "codex-cli" },
                supervisor: { sandbox: "read-only" }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "agent",
                        id: "implement",
                        intent: {
                            goal: "Write a declared handoff artifact.",
                            acceptance_criteria: ["The handoff artifact exists as a current-attempt artifact."],
                            constraints: []
                        },
                        artifacts: {
                            handoff: {
                                from: "output_dir",
                                path: "handoff.md",
                                description: "Current-attempt handoff."
                            }
                        }
                    }
                ]
            }
        });
        const harness = buildHarness(async (invocation) => {
            if (invocation.promptKind === "outcome_verification") {
                throw new Error("Outcome verifier should not run for mechanically incomplete completion.");
            }
            if (invocation.promptKind === "artifact_repair") {
                throw new Error("Artifact repair harness should not be used for final-response synthesis.");
            }
            return harnessOk(invocation, "The handoff content is only in the final response.");
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        expect(run.outcome).not.toBe("passed");
        const attempt = run.attempts[0]!;
        const expectedArtifact = join(resolveExecutionArtifactsDirectory(attempt.execution_dir), "handoff.md");
        await expect(readFile(expectedArtifact, "utf8")).rejects.toThrow();
        const packet = JSON.parse(await readFile(resolveExecutionRuntimeCompletionPacketPath(attempt.execution_dir), "utf8")) as {
            completion_status: string;
            missing_artifacts: string[];
        };
        expect(packet.completion_status).toBe("incomplete");
        expect(packet.missing_artifacts).toEqual(["handoff"]);
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("uses the dedicated supervisor profile for outcome verification when configured", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-supervisor-profile-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = compileGraph({
            version: "1",
            graph_id: "verify-supervisor-profile",
            intent: {
                goal: "Run verifier with dedicated supervisor profile.",
                acceptance_criteria: ["The supervisor verifier accepts."]
            },
            supervision: {
                profile: "supervisor",
                max_total_interventions: 3
            },
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: {
                default: {
                    harness: "codex-cli",
                    model: "worker-model",
                    reasoning_effort: "low"
                },
                supervisor: {
                    model: "supervisor-model",
                    reasoning_effort: "high",
                    sandbox: "read-only"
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
                            goal: "Write evidence for the verifier.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        }
                    }
                ]
            }
        });
        const invocations: AgentInvocation[] = [];
        const harness = buildHarness(async (invocation) => {
            invocations.push(invocation);
            if (invocation.promptKind === "outcome_verification") {
                return harnessOk(invocation, passingVerification("Supervisor verifier OK."));
            }
            await writeFile(join(invocation.outputDir, "agent-response.md"), "Agent did the work.\n", "utf8");
            return harnessOk(invocation);
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        expect(run.outcome).toBe("passed");
        expect(invocations.find((invocation) => invocation.promptKind !== "outcome_verification")).toEqual(expect.objectContaining({
            model: "worker-model",
            reasoningEffort: "low"
        }));
        expect(invocations.find((invocation) => invocation.promptKind === "outcome_verification")).toEqual(expect.objectContaining({
            model: "supervisor-model",
            reasoningEffort: "high",
            sandbox: "read-only",
            timeoutSec: 600
        }));
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("includes milestone evidence and keeps workspace diff as supporting evidence in outcome verification", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-decision-log-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = compileGraph({
            version: "1",
            graph_id: "verify-decision-log",
            intent: {
                goal: "Publish a reviewable PR-style handoff.",
                acceptance_criteria: ["The handoff explains the branch, base, and evidence."]
            },
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "agent",
                        id: "publish_pr",
                        support: {
                            context: [{
                                name: "repository_guide", kind: "workspace_file", path: "README.md",
                                what: "Repository guide", why: "Defines the expected handoff."
                            }]
                        },
                        intent: {
                            goal: "Publish a PR-style handoff.",
                            acceptance_criteria: ["The milestone evidence records the branch decision."],
                            constraints: []
                        },
                        artifacts: {
                            pr_handoff: {
                                from: "output_dir",
                                path: "pr-handoff.md",
                                description: "PR URL, base, head, head SHA, checks, and risks."
                            }
                        }
                    }
                ]
            }
        });
        let verifierPrompt = "";
        const harness = buildHarness(async (invocation) => {
            if (invocation.promptKind === "outcome_verification") {
                verifierPrompt = invocation.rubric ?? "";
                return harnessOk(invocation, passingVerification("Verifier accepts PR-style evidence."));
            }
            await mkdir(invocation.runtimeDir!, { recursive: true });
            await appendFile(join(invocation.runtimeDir!, "log.jsonl"), `${JSON.stringify({
                log_id: "log_branch_decision",
                run_id: invocation.runId,
                graph_id: "verify-decision-log",
                agent_id: "publish_pr",
                execution_id: invocation.executionId,
                node_id: "publish_pr",
                compiled_id: "root__publish_pr",
                type: "decision",
                summary: "Use agentflow/p1-example as the PR branch",
                decision: "Use agentflow/p1-example as the PR branch",
                rationale: "The branch name matches the node contract and existing PR evidence.",
                contract_implication: "The handoff must cite the branch, base, and checks evidence.",
                evidence: [
                    {
                        kind: "command_output",
                        ref: "gh pr view 123 --json baseRefName,headRefName,headRefOid",
                        summary: "Matched main, agentflow/p1-example, abc123.",
                        status: "passed"
                    },
                    {
                        kind: "tool_output",
                        ref: "babysit-pr",
                        summary: "babysit-pr passed for abc123.",
                        status: "passed"
                    }
                ],
                created_at: "2026-04-28T12:00:00.000Z"
            })}\n`, "utf8");
            await writeFile(join(repoDir, "README.md"), "seed\nmisleading workspace diff body\n", "utf8");
            await writeFile(join(invocation.outputDir, "pr-handoff.md"), "PR: https://example.invalid/pr/123\nBase: main\nHead: agentflow/p1-example\nHead SHA: abc123\nChecks: passed\n", "utf8");
            await writeFile(join(invocation.outputDir, "agent-response.md"), "PR handoff written.\n", "utf8");
            return harnessOk(invocation, "PR handoff written.");
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        expect(run.outcome).toBe("passed");
        expect(verifierPrompt).toContain("## Completion Packet");
        expect(verifierPrompt).toContain("- Status: ready_for_verification");
        expect(verifierPrompt).toContain("- Ready for verification: true");
        expect(verifierPrompt).toContain("## Runtime Decision Evidence");
        const artifactSection = verifierPrompt.split("### `pr_handoff`")[1]!;
        expect(artifactSection).toContain("Encoding: utf-8");
        expect(artifactSection).toMatch(/SHA-256: [0-9a-f]{64}/u);
        expect(verifierPrompt).toContain("Use agentflow/p1-example as the PR branch");
        expect(verifierPrompt).toContain("The branch name matches the node contract and existing PR evidence.");
        expect(verifierPrompt).toContain("The handoff must cite the branch, base, and checks evidence.");
        expect(verifierPrompt).toContain("babysit-pr passed for abc123");
        const contextPath = /^Node context index: (.+)$/mu.exec(verifierPrompt)?.[1];
        expect(contextPath).toBeDefined();
        expect(await readFile(contextPath!, "utf8")).toContain("repository_guide");
        expect(verifierPrompt.indexOf(contextPath!)).toBeLessThan(verifierPrompt.indexOf("## Agent Response"));
        expect(verifierPrompt).not.toContain("misleading workspace diff body");
        expect(verifierPrompt).toContain("Explain how a retry could demonstrate recovery.");
        expect(verifierPrompt).toContain("ambiguous_configuration_mismatch");
        expect(verifierPrompt).toContain("irreducible_external_blocker");
        const attempt = run.attempts.find((entry) => entry.authored_id === "publish_pr");
        expect(attempt).toBeDefined();
        const payload = JSON.parse(await readFile(resolveExecutionRuntimeVerifierPath(attempt!.execution_dir), "utf8")) as {
            verifier_metadata: {
                decision_log_count?: number;
            };
        };
        expect(payload.verifier_metadata.decision_log_count).toBe(1);
        await rm(tempRoot, { recursive: true, force: true });
    });
    it.each(["grounded", "missing", "partial", "different iteration", "missing findings", "malformed findings", "empty findings"])("keeps investigator advice optional and scoped (%s)", async mode => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-successive-repairs-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const graph = makeAgentGraph("successive-repairs");
            graph.supervision.max_total_interventions = 2;
            const blocker = (evidence: string, recommendation: string) => ({
                severity: "blocker", category: "incorrect_output", evidence, recommendation, witness: witness(evidence, "distinct rendering", "colliding rendering")
            });
            const earlier = "Failure details lose repeated spaces.";
            const latest = [
                blocker("A tab and a space render alike.", "Compare their rendered details."),
                blocker("Distinct IDs share a label.", "Check the label in dependency rows.")
            ];
            const verdicts = [
                fencedJson({ passed: false, summary: earlier, findings: [blocker(earlier, "Check whitespace rendering.")] }),
                fencedJson({ passed: false, summary: "Labels and details lose information.", findings: latest }),
                passingVerification("All three examples pass.", [recheck("W1", earlier), ...latest.map((b, i) => recheck(`W${i + 2}`, b.witness.input))])
            ];
            const helperRounds: number[] = [];
            const advice = {
                prior_change: "Escaping repeated spaces fixed the recorded spacing example.",
                diagnosis: "The probe compared ordinary spaces only. It did not exercise another whitespace encoding.",
                next_step: "Keep the working ID mapping and inspect the output transformation before changing it.",
                check: "Compare rendered tab and space values while keeping the existing repeated-space probe passing."
            };
            const unconstrained = "Rewrite the entire renderer around a different platform.";
            const gathered: AgentInvocation[] = [];
            const harness = buildHarness(async invocation => {
                if (invocation.promptKind === "outcome_verification") return harnessOk(invocation, verdicts.shift()!);
                if (invocation.promptKind === "supervisor_evidence") {
                    helperRounds.push(3 - verdicts.length);
                    gathered.push(invocation);
                    const investigation = invocation.supervisorEvidence?.gatherKind === "investigate_failure";
                    const shape = investigation && mode === "partial" ? { ...advice, check: "" } : advice;
                    const findings = [{ kind: "credential_or_auth_mention", summary: "Incidental auth warning in logs." }];
                    const authority = mode === "missing findings" ? {} : {
                        authority_findings: mode === "malformed findings" ? [...findings, { kind: "repo_scope_expansion" }]
                            : mode === "empty findings" ? [] : findings
                    };
                    return { status: "passed", exitCode: 0, outputJson: {
                        confidence: "high", retry_guidance: [unconstrained], ...authority,
                        ...(mode !== "missing" || !investigation ? { repair_advice: shape } : {})
                    } };
                }
                if (mode === "different iteration" && invocation.supervisorRecoveryEnvelope && verdicts.length === 2) {
                    // A stale intervention for this same node in another iteration cannot justify a change of strategy.
                    const path = join(root, "run", "interventions.jsonl");
                    const records = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
                    for (const record of records) record.target_execution_id += "__repeat_previous__iter_2";
                    await writeFile(path, records.map(record => JSON.stringify(record)).join("\n") + "\n");
                }
                return harnessOk(invocation);
            });
            const run = await runCompiledGraph({
                run_root: join(root, "run"), compiled_graph: graph, repo_sources: { main: repo },
                harnesses: { "codex-cli": harness }
            });
            expect(run.outcome).toBe("passed");
            expect(run.state.supervisor.intervention_count).toBe(2);
            expect(new Set(helperRounds)).toEqual(new Set([2]));
            const prompts = await Promise.all(run.attempts.map(attempt => readFile(attempt.prompt_path!, "utf8")));
            for (const b of latest) {
                expect(prompts[2]).toContain(b.evidence);
                expect(prompts[2]).toContain(b.recommendation);
            }
            const helper = gathered.find(h => h.supervisorEvidence?.gatherKind === "investigate_failure")!;
            const investigated = mode !== "different iteration";
            const helperPrompt = await readFile(helper.promptPath!, "utf8");
            expect(helperPrompt.includes("per-attempt")).toBe(investigated);
            for (const other of gathered.filter(h => h !== helper)) {
                expect((await readFile(other.promptPath!, "utf8"))).not.toContain("reviewPriorRepair");
                expect((await readFile(other.promptPath!, "utf8"))).not.toContain('"repair_advice"');
            }
            const last = run.attempts.at(-1)!;
            const packet = JSON.parse(await readFile(resolveExecutionRuntimeCompletionPacketPath(last.execution_dir), "utf8"));
            if (investigated) expect(JSON.stringify(packet.supervisor_recovery)).not.toContain(unconstrained);
            const brief = await readFile(join(last.execution_dir, "agent", "supervisor-recovery.md"), "utf8");
            const expectAdvice = mode === "grounded" || mode === "empty findings";
            for (const entry of Object.values(advice)) {
                expect(prompts[1]).not.toContain(entry);
                expect(prompts[2]!.includes(entry)).toBe(expectAdvice);
                expect(brief.includes(entry)).toBe(expectAdvice);
                expect(JSON.stringify(packet.supervisor_recovery)).not.toContain(entry);
            }
            for (const prompt of prompts.slice(1)) {
                expect(prompt).toContain("underlying rule");
                expect(prompt).toContain("related case");
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it.each([
        { count: 1, mixed: false },
        { count: 2, mixed: false },
        { count: 2, mixed: true }
    ])("routes $count verifier defects directly only for a clear worker repair (mixed categories $mixed)", async ({ count, mixed }) => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-fail-then-pass-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = makeAgentGraph("verify-fail-then-pass");
        graph.supervision.max_total_interventions = 1;
        let helperCalls = 0;
        const workerCalls: AgentInvocation[] = [];
        const blockers = [
            { severity: "blocker", category: "incorrect_output", evidence: "A failed task persisted a partial result.", recommendation: "Isolate runner results and repeat the failed task." },
            { severity: "blocker", category: mixed ? "ambiguous_configuration_mismatch" : "incorrect_output", evidence: "The report hides task identifiers.", recommendation: "Escape identifiers and check the rendered report." }
        ].slice(0, count).map(b => ({ ...b, witness: witness(b.evidence, "correct output", "incorrect output") }));
        let verifierCalls = 0;
        const harness = buildHarness(async (invocation) => {
            if (invocation.promptKind === "delivery_curator") {
                return createPassingDeliveryHarness().run(invocation);
            }
            if (invocation.promptKind === "outcome_verification") {
                verifierCalls += 1;
                return harnessOk(invocation, verifierCalls === 1
                    ? fencedJson({ passed: false, summary: "Agent claimed success but the work is wrong.", findings: blockers })
                    : passingVerification("Verifier accepts the corrected attempt.", blockers.map((b, i) => recheck(`W${i + 1}`, b.witness.input))));
            }
            if (invocation.promptKind === "supervisor_evidence") {
                helperCalls++;
                return { status: "passed", exitCode: 0, outputJson: {
                    authority_findings: [{ kind: "sandbox_expansion", summary: "Sandbox capability was observed. The repair requires only local execution.", evidence: [] }]
                } };
            }
            workerCalls.push(invocation);
            await writeFile(join(invocation.outputDir, "agent-response.md"), `Agent attempt ${workerCalls.length}\n`, "utf8");
            return harnessOk(invocation);
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        if (mixed) {
            expect(run.outcome).toBe("failed");
            expect(helperCalls).toBeGreaterThan(0);
            expect(workerCalls).toHaveLength(1);
            await rm(tempRoot, { recursive: true, force: true });
            return;
        }
        expect(run.outcome).toBe("passed");
        expect(workerCalls).toHaveLength(2);
        const [original, retry] = workerCalls;
        expect(retry!.sandbox).toBe(original!.sandbox);
        expect(retry!.repoPath).toBe(original!.repoPath);
        expect(retry!.harnessConfig).toEqual(original!.harnessConfig);
        expect(retry!.nodeConstraints).toEqual(original!.nodeConstraints);
        for (const blocker of blockers) {
            expect(retry!.supervisorRecoveryEnvelope?.required_next_action).toContain(blocker.evidence);
            expect(retry!.supervisorRecoveryEnvelope?.required_next_action).toContain(blocker.recommendation);
        }
        expect(helperCalls).toBe(0);
        expect(verifierCalls).toBe(2);
        const verifiedEvents = run.events.filter((event) => event.type === "outcome.verified");
        expect(verifiedEvents.map((event) => (event.payload as {
            passed: boolean;
        }).passed)).toEqual([
            false,
            true
        ]);
        expect(run.state.supervisor.intervention_count).toBe(1);
        const implementAttempts = run.attempts.filter((attempt) => attempt.authored_id === "implement");
        expect(implementAttempts.map((attempt) => attempt.outcome)).toEqual(["failed", "passed"]);
        const failingAttempt = implementAttempts[0]!;
        const failingPayload = JSON.parse(await readFile(resolveExecutionRuntimeVerifierPath(failingAttempt.execution_dir), "utf8")) as {
            passed: boolean;
        };
        expect(failingPayload.passed).toBe(false);
        const plan = JSON.parse(await readFile(retry!.supervisorRecoveryEnvelope!.recovery_plan_path, "utf8"));
        expect(plan.apply_action).toBe("retry_with_evidence");
        expect(plan.retry_directive).toEqual(retry!.supervisorRecoveryEnvelope!.retry_directive);
        await rm(tempRoot, { recursive: true, force: true });
    });
    it.each([
        { budget: 0, expected: "passed", calls: 3 },
        { budget: 3, expected: "failed", calls: 3 },
        { budget: 3, expected: "paused", calls: 1 },
        { budget: 3, expected: "canceled", calls: 1 },
        { budget: 3, expected: "failed", calls: 1, obstruct: "verdict" },
        { budget: 3, expected: "failed", calls: 0, obstruct: "prompt" }
    ])("keeps verifier recovery local to a parallel repeat worker ($expected after $calls verifier calls)", async ({ budget, expected, calls, obstruct }) => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-verifier-retry-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const graph = compileGraph({
                version: "1", graph_id: "verifier-retry",
                profiles: { default: { harness: "codex-cli" } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" },
                graph: { type: "sequence", id: "root", steps: [
                    { type: "repeat", id: "review", max_attempts: 2, until: { node: "gate" },
                      body: { type: "sequence", id: "body", steps: [
                          { type: "exec", id: "start", command: process.execPath, args: ["--version"] },

                          { type: "parallel", id: "pair", steps: [
                              { type: "agent", id: "once" },
                              { type: "exec", id: "sibling", command: process.execPath, args: ["--version"] }
                          ] },
                          { type: "check", id: "gate", check_kind: "deterministic", command: process.execPath, args: ["--version"] }
                      ] } },
                    { type: "exec", id: "finish", command: process.execPath, args: ["--version"] }
                ] }
            });
            graph.supervision.max_total_interventions = budget;
            const prompts: string[] = [];
            const directories = new Set<string>();
            let workers = 0;
            const harness = buildHarness(async invocation => {
                if (invocation.promptKind === "outcome_verification") {
                    prompts.push(invocation.rubric!);
                    directories.add(invocation.outputDir);
                    if (obstruct) return harnessOk(invocation, passingVerification());
                    if (expected === "canceled") return { status: "canceled", exitCode: 1 };
                    if (expected === "paused") return {
                        status: "failed", exitCode: 1,
                        metadata: { authority_requests: [createAuthorityRequest({
                            kind: "missing_harness_auth", source: "harness", summary: "Verifier needs authentication."
                        })] }
                    };
                    if (expected === "failed" || prompts.length <= 2) throw new Error("Verifier service interrupted.");
                    return harnessOk(invocation, passingVerification());
                }
                if (invocation.promptKind === "supervisor_evidence") return harnessOk(invocation, "{}");
                workers++;
                await writeFile(join(repo, "receipt"), "operation completed", { flag: "wx" });
                const executionDir = join(invocation.outputDir, "..");
                if (obstruct === "verdict") await mkdir(resolveExecutionRuntimeVerifierPath(executionDir), { recursive: true });
                if (obstruct === "prompt") await mkdir(join(resolveExecutionHumanDebugVerifierDirectory(executionDir), "prompt.md"), { recursive: true });
                return harnessOk(invocation, "Operation completed.");
            });
            const run = await runCompiledGraph({
                run_root: join(root, "run"), compiled_graph: graph, repo_sources: { main: repo },
                executors: { exec: async ({node, signal}) => {
                    if (node.authored_id === "sibling" && expected === "failed" && !obstruct) {
                        if (!signal?.aborted) await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true }));
                        return { status: "failed", outcome: "failed", result: {}, stdout: "", stderr: "Interrupted" };
                    }
                    return { status: "passed", outcome: "passed", result: {}, stdout: "", stderr: "" };
                } },
                harnesses: { "codex-cli": harness }
            });
            expect(run.events.filter(event => event.type === "repeat.iteration.started")).toHaveLength(1);
            expect(workers).toBe(1);
            expect(prompts).toHaveLength(calls);
            expect(new Set(prompts).size).toBe(calls ? 1 : 0);
            expect(run.outcome).toBe(expected);
            expect(directories.size).toBe(calls);
            expect(run.events.filter(event => event.type === "verification.retry")).toHaveLength(Math.max(0, calls - 1));
            expect(run.attempts.some(attempt => attempt.authored_id === "finish")).toBe(expected === "passed");
            const spent = expected === "paused" ? 1 : 0;
            expect(run.state.supervisor.intervention_count).toBe(spent);
            expect(run.state.supervisor.budget_remaining.max_total_interventions).toBe(budget - spent);
            const worker = run.attempts.find(attempt => attempt.authored_id === "once")!;
            if (obstruct) {
                const error = expect.stringContaining(obstruct === "verdict" ? "verifier.json" : "prompt.md");
                expect(JSON.parse(await readFile(worker.result_path!, "utf8"))).toMatchObject({ failure_code: "verifier_unavailable", error });
                expect(await readFile(worker.artifacts.agent_response!, "utf8")).toContain("Operation completed.");
                expect(run.events.find(event => event.type === "verification.completed")?.payload).toMatchObject({ passed: false, summary: error });
                expect(run.events.some(event => event.type === "outcome.verified")).toBe(false);
                return;
            }
            const verdict = JSON.parse(await readFile(resolveExecutionRuntimeVerifierPath(worker.execution_dir), "utf8"));
            expect(verdict.verifier_metadata.attempt_count).toBe(calls);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it("caps local verifier retries at the original two-call time allowance", async () => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-verifier-window-"));
        try {
            const graph = makeAgentGraph("time-allowance");
            const node = graph.nodes[0]!;
            if (node.kind !== "agent") throw new Error("Expected worker");
            const attempt = openNodeAttempt(createAttemptRegistry(), node, root);
            let clock = 0;
            const timeouts: number[] = [];
            const harness = buildHarness(async invocation => {
                timeouts.push(invocation.timeoutSec);
                clock += 4_000;
                return harnessOk(invocation, "invalid");
            });
            const result = await runOutcomeVerification({
                graph, node, attempt, workspacePath: root, outputDir: root, contextPacketPath: "", contextManifestPath: "",
                contextManifest: "", declaredArtifactPaths: {}, harness, runId: "fixture",
                supervisorPolicy: { ...graph.supervisor_effective_policy!, timeout_sec: 4 }, now: () => clock,
                onRetry: async () => { clock += 1_250; }
            });
            expect(timeouts).toEqual([4, 3]);
            expect(result.verifier_metadata.attempt_count).toBe(2);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it("keeps old and new witnesses for the next repair when a rejection misquotes a prior input", async () => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-rejected-repair-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const graph = makeAgentGraph("rejected-repair");
            graph.supervision.max_total_interventions = 2;
            const inputs = ["plain label", String.raw`a\b`, "repeated  spaces"];
            const blockers = inputs.map(input => ({
                severity: "blocker", category: "incorrect_output", evidence: `Label ${input} changed in the output.`,
                recommendation: "Preserve the original label.", witness: witness(input, input, "changed label")
            }));
            const checks = inputs.map((input, i) => recheck(`W${i + 1}`, input));
            let workers = 0;
            let verifiers = 0;
            let handoff: unknown;
            const harness = buildHarness(async invocation => {
                if (invocation.promptKind === "supervisor_evidence") {
                    return { status: "passed", exitCode: 0, outputJson: { confidence: "high", authority_findings: [] } };
                }
                if (invocation.promptKind === "outcome_verification") {
                    verifiers++;
                    if (workers === 1) return harnessOk(invocation, fencedJson({
                        passed: false, summary: "Two labels changed.", findings: blockers.slice(0, 2)
                    }));
                    if (workers === 2) return harnessOk(invocation, fencedJson({
                        passed: false, summary: "Repeated spaces collapse.", findings: [blockers[2]],
                        rechecks: [checks[0], recheck("W2", String.raw`a\\b`)]
                    }));
                    return harnessOk(invocation, passingVerification("All three labels are preserved.", checks));
                }
                workers++;
                if (workers === 3) {
                    handoff = JSON.parse(await readFile(join(dirname(invocation.contextManifestPath!), "repair-witnesses.json"), "utf8"));
                }
                return harnessOk(invocation);
            });
            const run = await runCompiledGraph({ run_root: join(root, "run"), compiled_graph: graph,
                repo_sources: { main: repo }, harnesses: { "codex-cli": harness } });
            expect(run.outcome).toBe("passed");
            expect([workers, verifiers]).toEqual([3, 3]);
            expect(handoff).toEqual({ current_node: blockers.map((b, i) => ({ ...b.witness, id: `W${i + 1}` })) });
            const rejection = run.attempts[1]!.metadata.outcome_verification;
            expect(rejection).toMatchObject({ passed: false, blockers: [blockers[2]],
                verifier_metadata: { parse_status: "recovered", attempt_count: 1 } });
            expect(rejection).not.toHaveProperty("rechecks");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it("fails closed when a repair verifier tests only a neighboring input, and preserves the original across resume", async () => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-witness-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const graph = makeAgentGraph("original-witness");
            graph.supervision.max_total_interventions = 1;
            const original = witness("--from --help", "select literal label", "usage error");
            const blocker = { severity: "blocker", category: "incorrect_output", evidence: "Literal label fails.",
                recommendation: "Support unambiguous label selection.", witness: original };
            let workers = 0;
            let verifiers = 0;
            const harness = buildHarness(async invocation => {
                if (invocation.promptKind === "outcome_verification") {
                    verifiers++;
                    if (verifiers === 1) return harnessOk(invocation, fencedJson({ passed: false, summary: "Literal fails.", findings: [blocker] }));
                    expect(invocation.rubric).toContain(JSON.stringify(original.input));
                    return harnessOk(invocation, passingVerification("Equals spelling works.", [recheck("W1", "--from=--help")]));
                }
                workers++;
                if (workers === 2) {
                    const handoff = JSON.parse(await readFile(join(dirname(invocation.contextManifestPath!), "repair-witnesses.json"), "utf8"));
                    expect(handoff).toEqual({ current_node: [{ ...original, id: "W1" }] });
                }
                return harnessOk(invocation);
            });
            const runRoot = join(root, "run");
            const run = await runCompiledGraph({ run_root: runRoot, compiled_graph: graph,
                repo_sources: { main: repo }, harnesses: { "codex-cli": harness } });
            expect(run.outcome).toBe("failed");
            expect(workers).toBe(2);
            expect(verifiers).toBe(4);
            const attempt = run.attempts.at(-1)!;
            expect(attempt.metadata.outcome_verification).toMatchObject({ passed: false, verifier_metadata: {
                failure_code: "verification_substrate_failure", parse_error: expect.stringContaining("exact input") } });
            const resume = { run_root: runRoot, prior_graph: graph, graph, manifest: await readExecutionManifest(runRoot),
                prior_state: run.state, attempts: run.attempts, events: run.events };
            const restored = await createResumedRuntimeSession(resume);
            expect(restored.session.attempts.repair_witnesses.get(attempt.compiled_id)?.witnesses).toEqual([{ ...original, id: "W1" }]);
            const changed = structuredClone(graph);
            changed.nodes[0]!.intent.acceptance_criteria = ["Use the new filter syntax."];
            const replaced = await createResumedRuntimeSession({ ...resume, graph: changed });
            expect(replaced.session.attempts.repair_witnesses.has(attempt.compiled_id)).toBe(false);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it("fails the run when verifier keeps rejecting until retry budget is exhausted", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-exhaust-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = makeAgentGraph("verify-exhaust");
        let verifierCalls = 0;
        const harness = buildHarness(async (invocation) => {
            if (invocation.promptKind === "outcome_verification") {
                verifierCalls += 1;
                return harnessOk(invocation, failingVerification("incorrect_output", "Verifier keeps rejecting the attempt."));
            }
            await writeFile(join(invocation.outputDir, "agent-response.md"), "Attempted work.\n", "utf8");
            return harnessOk(invocation);
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        expect(run.outcome).toBe("failed");
        expect(verifierCalls).toBeGreaterThanOrEqual(2);
        const verifiedEvents = run.events.filter((event) => event.type === "outcome.verified");
        expect(verifiedEvents.length).toBeGreaterThanOrEqual(2);
        for (const event of verifiedEvents) {
            expect((event.payload as {
                passed: boolean;
            }).passed).toBe(false);
        }
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("fails closed and emits a failure outcome.verified event when the verifier returns malformed JSON", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-malformed-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = makeAgentGraph("verify-malformed");
        const harness = buildHarness(async (invocation) => {
            if (invocation.promptKind === "outcome_verification") {
                return harnessOk(invocation, "I refuse to answer in JSON.");
            }
            await writeFile(join(invocation.outputDir, "agent-response.md"), "Agent finished.\n", "utf8");
            return harnessOk(invocation);
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        const failedAttempt = run.attempts.find((attempt) => attempt.authored_id === "implement");
        expect(failedAttempt).toBeDefined();
        const payload = JSON.parse(await readFile(resolveExecutionRuntimeVerifierPath(failedAttempt!.execution_dir), "utf8")) as {
            passed: boolean;
            verifier_metadata: {
                parse_status: string;
                attempt_count: number;
                failure_code?: string;
            };
            findings: Array<{ category: string }>;
        };
        expect(payload.passed).toBe(false);
        expect(payload.verifier_metadata.parse_status).toBe("unparseable");
        expect(payload.verifier_metadata.attempt_count).toBeGreaterThanOrEqual(2);
        expect(payload.verifier_metadata.failure_code).toBe("verification_substrate_failure");
        expect(payload.findings).toEqual([
            expect.objectContaining({ category: "verification_substrate_failure" })
        ]);
        expect(failedAttempt!.metadata.failure_code).toBe("verification_substrate_failure");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("fails closed when the verifier harness throws", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-harness-error-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = makeAgentGraph("verify-harness-error");
        const harness = buildHarness(async (invocation) => {
            if (invocation.promptKind === "outcome_verification") {
                throw new Error("synthetic verifier harness failure");
            }
            await writeFile(join(invocation.outputDir, "agent-response.md"), "Agent finished.\n", "utf8");
            return harnessOk(invocation);
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        const failedAttempt = run.attempts.find((attempt) => attempt.authored_id === "implement");
        expect(failedAttempt).toBeDefined();
        const payload = JSON.parse(await readFile(resolveExecutionRuntimeVerifierPath(failedAttempt!.execution_dir), "utf8")) as {
            passed: boolean;
            verifier_metadata: {
                parse_error?: string;
            };
        };
        expect(payload.passed).toBe(false);
        expect(payload.verifier_metadata.parse_error).toContain("synthetic verifier harness failure");
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("runs exec and check in the authored environment and keeps agent verification separate", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-command-"));
        try {
            const repoDir = join(tempRoot, "repo");
            await mkdir(join(repoDir, "tools"), { recursive: true });
            await initGitRepo(repoDir);
            await writeFile(join(repoDir, "settings.env"), "BUILD_FLAVOR=example\n");
            await writeFile(join(repoDir, "second.md"), "secondary\n");
            const context = [
                { name: "guide", path: "README.md" },
                { name: "GUIDE", path: "second.md" },
                { name: "release-notes", path: "second.md" }
            ].map(item => ({ ...item, kind: "workspace_file" as const, what: "Local build instructions.", why: "Check the startup source." }));
            const graph = compileGraph({
                version: "1",
                graph_id: "command-environment",
                repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" },
                profiles: { default: { harness: "codex-cli" } },
                graph: {
                    type: "sequence", id: "root", steps: [{
                        type: "exec", id: "build", command: process.execPath,
                        cwd: "tools", env_files: ["settings.env"], on_failure: "continue",
                        support: { context },
                        args: ["-e", [
                            "const fs = require('node:fs');",
                            "console.log(JSON.stringify({ flavor: process.env.BUILD_FLAVOR, dir: require('node:path').basename(process.cwd()),",
                            "guide: fs.readFileSync(process.env.AGENTFLOW_CONTEXT_GUIDE, 'utf8').trim(),",
                            "invalidName: 'AGENTFLOW_CONTEXT_RELEASE-NOTES' in process.env }));"
                        ].join("\n")]
                    }, {
                        type: "check", id: "check_flavor", check_kind: "deterministic",
                        command: process.execPath, env_files: ["settings.env"],
                        args: ["-e", "process.exit(process.env.BUILD_FLAVOR === 'example' ? 0 : 1)"]
                    }]
                }
            });
            const run = await runCompiledGraph({
                run_root: join(tempRoot, "run"), compiled_graph: graph, repo_sources: { main: repoDir },
                harnesses: { "codex-cli": createPassingDeliveryHarness() }
            });
            expect(run.outcome).toBe("passed");
            expect(run.state.soft_verification_counts).toEqual({ passed: 1, failed: 0 });
            expect(JSON.parse(await readFile(run.attempts[0]!.stdout_log_path!, "utf8"))).toEqual({
                flavor: "example", dir: "tools", guide: "seed", invalidName: false
            });
            expect(run.events.filter(event => event.type === "outcome.verified")).toEqual([]);
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("preserves a worker timeout even when the adapter returns no transcript or stderr", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-worker-timeout-"));
        try {
            const repoDir = join(tempRoot, "repo");
            await mkdir(repoDir);
            await initGitRepo(repoDir);
            const graph = makeAgentGraph("worker-timeout");
            graph.supervision.max_total_interventions = 0;
            const harness = buildHarness(async () => ({ status: "failed", exitCode: 124, metadata: { timed_out: true } }));
            const run = await runCompiledGraph({
                run_root: join(tempRoot, "run"), compiled_graph: graph, repo_sources: { main: repoDir },
                harnesses: { "codex-cli": harness }
            });
            expect(run.outcome).toBe("failed");
            expect(run.attempts[0]!.metadata).toMatchObject({ failure_code: "timeout", error: expect.stringContaining("timed out") });
            expect(run.events.some(event => event.type === "outcome.verified")).toBe(false);
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("preserves a previously verified attempt across a resume so the verifier is not re-run", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-verify-resume-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        const graph = makeAgentGraph("verify-resume");
        let verifierCalls = 0;
        const harness = buildHarness(async (invocation) => {
            if (invocation.promptKind === "outcome_verification") {
                verifierCalls += 1;
                return harnessOk(invocation, passingVerification());
            }
            await writeFile(join(invocation.outputDir, "agent-response.md"), "Agent done.\n", "utf8");
            return harnessOk(invocation);
        });
        const run = await runCompiledGraph({
            run_root: runRoot,
            compiled_graph: graph,
            repo_sources: { main: repoDir },
            harnesses: { "codex-cli": harness }
        });
        expect(run.outcome).toBe("passed");
        expect(verifierCalls).toBe(1);
        const manifest = await readExecutionManifest(runRoot);
        const resumed = await createResumedRuntimeSession({
            run_root: runRoot,
            prior_graph: graph,
            graph,
            manifest,
            prior_state: run.state,
            attempts: run.attempts,
            events: run.events
        });
        expect(resumed.preserved_node_count).toBe(1);
        expect(resumed.restarted_node_count).toBe(0);
        expect(verifierCalls).toBe(1);
        await rm(tempRoot, { recursive: true, force: true });
    });
});
void resolveExecutionArtifactsDirectory;
