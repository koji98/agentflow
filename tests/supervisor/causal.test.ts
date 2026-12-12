import { describe, expect, it } from "vitest";
import type { CompiledAgentNode, CompiledCheckNode, CompiledGraph } from "../../src/graph/compiled.js";
import { createAttemptRegistry, type RuntimeNodeAttempt } from "../../src/runtime/attempts.js";
import { buildSchedulerTopology } from "../../src/runtime/core/scheduler.js";
import { buildSupervisorCausalContext } from "../../src/supervisor/causal.js";
import type { FailureClassification } from "../../src/supervisor/classifier.js";
const policy = {
    profile_name: "default",
    sandbox: "workspace-write" as const,
    timeout_sec: 60,
    artifact_repair: { max_attempts: 1 }
};
const implementNode: CompiledAgentNode = {
    compiled_id: "implement",
    authored_id: "implement",
    kind: "agent",
    intent: {
        goal: "Implement checkout behavior.",
        acceptance_criteria: ["The implementation satisfies the downstream validation gate."],
        constraints: []
    },
    repo: "main",
    deps: [],
    scope_stack: ["root"],
    effective_policy: policy,
    context: [],
    declared_artifacts: {
        summary: {
            from: "output_dir",
            path: "summary.md",
            description: "Implementation summary."
        }
    },
    tools: []
};
const validateNode: CompiledCheckNode = {
    compiled_id: "validate",
    authored_id: "validate",
    kind: "check",
    check_kind: "deterministic",
    intent: {
        goal: "Validate checkout behavior.",
        acceptance_criteria: ["The focused validation command exits successfully."],
        constraints: []
    },
    repo: "main",
    deps: ["implement"],
    scope_stack: ["root"],
    effective_policy: policy,
    context: [
        {
            name: "implementation summary",
            ref: "implement.summary",
            node: "implement",
            artifact: "summary"
        }
    ],
    declared_artifacts: {},
    on_failure: "fail",
    command: "npm",
    args: ["test"]
};
const shipNode: CompiledAgentNode = {
    compiled_id: "ship",
    authored_id: "ship",
    kind: "agent",
    intent: {
        goal: "Ship the UI artifacts.",
        acceptance_criteria: ["The UI artifact validation passes with evidence."],
        constraints: []
    },
    repo: "main",
    deps: ["implement"],
    scope_stack: ["root"],
    effective_policy: policy,
    context: [
        {
            name: "implementation summary",
            ref: "implement.summary",
            node: "implement",
            artifact: "summary"
        }
    ],
    declared_artifacts: {
        handoff: {
            from: "output_dir",
            path: "handoff.md",
            description: "Shipping handoff."
        }
    },
    tools: []
};
const graph: CompiledGraph = {
    graph_id: "causal-test",
    intent: {
        goal: "Ship checkout behavior.",
        acceptance_criteria: ["The workflow validates the implementation."]
    },
    supervision: {
        max_total_interventions: 3
    },
    launch: {
        launch_profile: "default",
        workspace_backend: "inplace"
    },
    entry_node_ids: ["implement"],
    nodes: [implementNode, validateNode, shipNode],
    edges: [
        {
            edge_id: "implement__validate",
            from: "implement",
            to: "validate",
            on: "passed",
            kind: "flow"
        },
        {
            edge_id: "implement__ship",
            from: "implement",
            to: "ship",
            on: "passed",
            kind: "flow"
        }
    ],
    scopes: [],
    authored_to_compiled: {
        implement: ["implement"],
        validate: ["validate"],
        ship: ["ship"]
    }
};
const failedCheckAttempt: RuntimeNodeAttempt = {
    execution_id: "exec__validate__attempt_1",
    compiled_id: "validate",
    authored_id: "validate",
    kind: "check",
    repo_alias: "main",
    execution_dir: "/tmp/validate",
    attempt_index: 1,
    status: "failed",
    outcome: "failed",
    started_at: "2026-05-01T00:00:00.000Z",
    ended_at: "2026-05-01T00:00:01.000Z",
    artifacts: {},
    metadata: {}
};
const failedShipAttempt: RuntimeNodeAttempt = {
    execution_id: "exec__ship__attempt_1",
    compiled_id: "ship",
    authored_id: "ship",
    kind: "agent",
    repo_alias: "main",
    execution_dir: "/tmp/ship",
    attempt_index: 1,
    status: "failed",
    outcome: "failed",
    started_at: "2026-05-01T00:00:00.000Z",
    ended_at: "2026-05-01T00:00:01.000Z",
    artifacts: {},
    metadata: {}
};
const classification: FailureClassification = {
    class: "diagnostic_needed",
    summary: "Focused validation failed.",
    retryable: true,
    recommended_action: "run_diagnostic",
    gather_plan: {
        max_parallel: 1,
        gathers: []
    },
    evidence: {
        deterministic_check_failed: true
    }
};
const verificationSubstrateClassification: FailureClassification = {
    class: "diagnostic_needed",
    summary: "AI check harness crashed before producing a verdict.",
    retryable: true,
    recommended_action: "run_diagnostic",
    gather_plan: {
        max_parallel: 1,
        gathers: []
    },
    evidence: {
        failure_code: "verification_substrate_failure",
        verification_substrate_failure: true
    }
};
const semanticClassification: FailureClassification = {
    class: "semantic_misalignment",
    summary: "Outcome verification rejected the shipping node because validation evidence was incomplete.",
    retryable: true,
    recommended_action: "semantic_evaluation",
    gather_plan: {
        max_parallel: 1,
        gathers: []
    },
    evidence: {}
};
const completionClassification: FailureClassification = {
    class: "completion_contract_failure",
    summary: "Missing expected artifact: handoff",
    retryable: true,
    recommended_action: "retry_with_guidance",
    gather_plan: {
        max_parallel: 1,
        gathers: []
    },
    evidence: {
        completion: {
            completion_status: "incomplete",
            blocking_reasons: ["Missing expected artifact: handoff"],
            packet_path: "/tmp/ship/completion-packet.json"
        }
    }
};
describe("supervisor causal context", () => {
    it("keeps verification substrate failures local to the failed check", () => {
        const attempts = createAttemptRegistry();
        attempts.by_compiled_id.set("validate", [failedCheckAttempt]);
        const topology = buildSchedulerTopology(graph);
        const context = buildSupervisorCausalContext({
            graph,
            topology,
            attempts,
            nodeStatuses: new Map([
                ["implement", "passed"],
                ["validate", "failed"]
            ]),
            symptomNode: validateNode,
            symptomAttempt: failedCheckAttempt,
            classification: verificationSubstrateClassification,
            repeatedFingerprintCount: 1
        });
        expect(context.selected_target).toEqual(expect.objectContaining({
            operation: "rerun_verification",
            target_compiled_id: "validate",
            symptom_compiled_id: "validate",
            confidence: "high"
        }));
        expect(context.target_candidates).not.toEqual(expect.arrayContaining([
            expect.objectContaining({
                operation: "repair_upstream_node",
                target_compiled_id: "implement"
            })
        ]));
    });
    it("treats a failed check as a symptom and targets its live upstream agent", () => {
        const attempts = createAttemptRegistry();
        attempts.by_compiled_id.set("validate", [failedCheckAttempt]);
        const topology = buildSchedulerTopology(graph);
        const context = buildSupervisorCausalContext({
            graph,
            topology,
            attempts,
            nodeStatuses: new Map([
                ["implement", "passed"],
                ["validate", "failed"]
            ]),
            symptomNode: validateNode,
            symptomAttempt: failedCheckAttempt,
            classification,
            repeatedFingerprintCount: 1
        });
        expect(context.selected_target).toEqual(expect.objectContaining({
            operation: "repair_upstream_node",
            target_compiled_id: "implement",
            symptom_compiled_id: "validate",
            confidence: "high"
        }));
        expect(context.upstream_cone).toEqual([
            expect.objectContaining({
                compiled_id: "implement",
                distance: 1,
                status: "passed"
            })
        ]);
    });
    it.each([
        ["explicit input across repos", "other", "current", "implement"],
        ["one same-repo agent", "other", "none", "a-local"],
        ["ambiguous same-repo agents", "main", "none", "validate"],
        ["historical input", "main", "pinned", "validate"],
        ["unavailable producer", "main", "skipped", "validate"]
    ] as const)("routes parallel check recovery with %s", (_, repo, selector, expected) => {
        const local = { ...implementNode, authored_id: "a-local", compiled_id: "a-local" };
        const check = { ...validateNode, deps: [local.compiled_id, implementNode.compiled_id],
            context: selector === "none" ? [] : validateNode.context.map(item =>
                selector === "pinned" ? { ...item, attempt: 1 } : item) };
        const joined = {
            ...graph,
            nodes: [local, { ...implementNode, repo }, check],
            edges: [...graph.edges.slice(0, 1), { ...graph.edges[0]!, edge_id: "local__validate", from: local.compiled_id }]
        };
        const context = buildSupervisorCausalContext({
            graph: joined, topology: buildSchedulerTopology(joined), attempts: createAttemptRegistry(),
            nodeStatuses: new Map([
                [local.compiled_id, "passed"], ["implement", selector === "skipped" ? "skipped" : "passed"], ["validate", "failed"]
            ]),
            symptomNode: check, symptomAttempt: failedCheckAttempt, classification, repeatedFingerprintCount: 1
        });
        expect(context.selected_target.target_compiled_id).toBe(expected);
    });
    it("preserves the producer after a parallel consumer has already used the accepted output", () => {
        const context = buildSupervisorCausalContext({
            graph, topology: buildSchedulerTopology(graph), attempts: createAttemptRegistry(),
            nodeStatuses: new Map([["implement", "passed"], ["ship", "passed"], ["validate", "failed"]]),
            symptomNode: validateNode, symptomAttempt: failedCheckAttempt, classification, repeatedFingerprintCount: 1
        });
        expect(context.selected_target.target_compiled_id).toBe("validate");
    });
    it.each(["workspace", "artifacts", "shared checks"] as const)("offers every safe parallel owner for investigation (%s)", mode => {
        const workers = ["left", "right"].map(id => ({ ...implementNode, authored_id: id, compiled_id: id }));
        const gate = { ...validateNode, compiled_id: "gate", authored_id: "gate", context: [], deps: ["left", "right"] };
        const check = { ...validateNode, deps: mode === "shared checks" ? ["gate"] : ["left", "right"],
            context: mode === "artifacts" ? workers.map(node => ({
                name: node.authored_id, node: node.authored_id, ref: node.authored_id + ".summary",
                artifact: "summary", what: "Current summary.", why: "Compare reports."
            })) : [] };
        const joined = {
            ...graph, nodes: [...workers, ...(mode === "shared checks" ? [gate] : []), check],
            edges: [
                ...workers.map(worker => ({ ...graph.edges[0]!, from: worker.compiled_id,
                    edge_id: worker.compiled_id, to: mode === "shared checks" ? "gate" : "validate" })),
                ...(mode === "shared checks" ? [{ ...graph.edges[0]!, from: "gate" }] : [])
            ],
            authored_to_compiled: { left: ["left"], right: ["right"], gate: ["gate"], validate: ["validate"] }
        };
        const attempts = createAttemptRegistry();
        for (const worker of workers) {
            attempts.by_compiled_id.set(worker.compiled_id, [{
                ...failedShipAttempt, authored_id: worker.authored_id, compiled_id: worker.compiled_id,
                execution_id: worker.authored_id + "-1", status: "passed", outcome: "passed"
            }]);
        }
        const context = buildSupervisorCausalContext({
            graph: joined, topology: buildSchedulerTopology(joined), attempts,
            nodeStatuses: new Map([["left", "passed"], ["right", "passed"], ["gate", "passed"], ["validate", "failed"]]),
            symptomNode: check, symptomAttempt: failedCheckAttempt, classification, repeatedFingerprintCount: 1
        });
        expect(context.selected_target).toMatchObject({ target_compiled_id: "validate", requires_investigation: true });
        const candidates = context.target_candidates.filter(target => target.operation === "repair_upstream_node");
        expect(candidates.map(target => target.target_prior_execution_id)).toEqual(["left-1", "right-1"]);
        expect(candidates.every(target => target.requires_investigation && target.confidence === "medium")).toBe(true);
    });
    it.each(["passed", "running", "ready"] as const)("excludes only the owner with a %s non-replayable consumer", status => {
        const other = { ...implementNode, compiled_id: "other", authored_id: "other" };
        const check = { ...validateNode, context: [], deps: ["implement", "other"] };
        const joined = {
            ...graph, nodes: [implementNode, other, shipNode, check],
            edges: [...graph.edges, { ...graph.edges[0]!, from: "other", edge_id: "other__validate" }]
        };
        const context = buildSupervisorCausalContext({
            graph: joined, topology: buildSchedulerTopology(joined), attempts: createAttemptRegistry(),
            nodeStatuses: new Map([["implement", "passed"], ["ship", status], ["other", "passed"], ["validate", "failed"]]),
            symptomNode: check, symptomAttempt: failedCheckAttempt, classification, repeatedFingerprintCount: 1
        });
        expect(context.target_candidates.map(target => target.target_compiled_id)).toEqual(["validate", "other"]);
        expect(context.selected_target.target_compiled_id).toBe("other");
    });
    it.each(["pinned check", "other repeat", "earlier cycle", "read-only", "managed publisher"])(
        "excludes an unsafe producer behind a passed check (%s)", mode => {
            const worker: CompiledAgentNode = {
                ...implementNode,
                ...(mode === "other repeat" || mode === "earlier cycle" ? { repeat_scope_id: "loop" } : {}),
                ...(mode === "read-only" ? { effective_policy: { ...policy, sandbox: "read-only" } } : {}),
                ...(mode === "managed publisher" ? { lowered_from: "pattern_work_list" } : {})
            };
            const repeat = mode === "earlier cycle" ? { repeat_scope_id: "loop" } : {};
            const gate = {
                ...validateNode, ...repeat, authored_id: "gate", compiled_id: "gate",
                context: mode === "pinned check" ? validateNode.context.map(item => ({ ...item, attempt: 1 })) : []
            };
            const check = { ...validateNode, ...repeat, context: [], deps: ["gate"] };
            const joined = {
                ...graph, nodes: [worker, gate, check],
                edges: [{ ...graph.edges[0]!, to: "gate" }, { ...graph.edges[1]!, from: "gate", to: "validate" }]
            };
            const attempts = createAttemptRegistry();
            attempts.by_compiled_id.set("implement", [{
                ...failedShipAttempt, compiled_id: "implement", authored_id: "implement", status: "passed", outcome: "passed", iteration_index: 1
            }]);
            attempts.by_compiled_id.set("gate", [{
                ...failedCheckAttempt, compiled_id: "gate", authored_id: "gate", status: "passed", outcome: "passed", iteration_index: 2
            }]);
            const context = buildSupervisorCausalContext({
                graph: joined, topology: buildSchedulerTopology(joined), attempts,
                nodeStatuses: new Map([["implement", "passed"], ["gate", "passed"], ["validate", "failed"]]),
                symptomNode: check, symptomAttempt: { ...failedCheckAttempt, ...repeat, iteration_index: 2 },
                classification, repeatedFingerprintCount: 1
            });
            expect(context.target_candidates.map(target => target.target_compiled_id)).toEqual(["validate"]);
        }
    );
    it("stays local when safe owners cannot all fit in the bounded diagnosis", () => {
        const workers = Array.from({ length: 9 }, (_, index) => ({
            ...implementNode, compiled_id: "worker" + index, authored_id: "worker" + index
        }));
        const check = { ...validateNode, context: [], deps: workers.map(worker => worker.compiled_id) };
        const joined = {
            ...graph, nodes: [...workers, check],
            edges: workers.map(worker => ({ ...graph.edges[0]!, from: worker.compiled_id, edge_id: worker.compiled_id }))
        };
        const context = buildSupervisorCausalContext({
            graph: joined, topology: buildSchedulerTopology(joined), attempts: createAttemptRegistry(),
            nodeStatuses: new Map(workers.map(worker => [worker.compiled_id, "passed" as const])),
            symptomNode: check, symptomAttempt: failedCheckAttempt, classification, repeatedFingerprintCount: 1
        });
        expect(context.target_candidates.map(target => target.target_compiled_id)).toEqual(["validate"]);
    });
    it("keeps a failed check local when reaching a worker would cross a successful exec", () => {
        const publish = {
            ...implementNode, kind: "exec" as const, authored_id: "publish", compiled_id: "publish",
            command: "publish", args: [], on_failure: "fail" as const, deps: ["implement"]
        };
        const check = { ...validateNode, deps: ["publish"] };
        const published = {
            ...graph,
            nodes: [implementNode, publish, check],
            edges: [
                { ...graph.edges[0]!, edge_id: "implement__publish", to: "publish" },
                { ...graph.edges[0]!, edge_id: "publish__validate", from: "publish" }
            ]
        };
        const context = buildSupervisorCausalContext({
            graph: published, topology: buildSchedulerTopology(published), attempts: createAttemptRegistry(),
            nodeStatuses: new Map([["implement", "passed"], ["publish", "passed"], ["validate", "failed"]]),
            symptomNode: check, symptomAttempt: failedCheckAttempt, classification, repeatedFingerprintCount: 1
        });
        expect(context.selected_target.target_compiled_id).toBe("validate");
    });
    it("marks repeated fingerprints as requiring causal investigation", () => {
        const attempts = createAttemptRegistry();
        attempts.by_compiled_id.set("validate", [failedCheckAttempt]);
        const topology = buildSchedulerTopology(graph);
        const context = buildSupervisorCausalContext({
            graph,
            topology,
            attempts,
            nodeStatuses: new Map(),
            symptomNode: validateNode,
            symptomAttempt: failedCheckAttempt,
            classification,
            repeatedFingerprintCount: 2
        });
        expect(context.selected_target.requires_investigation).toBe(true);
        expect(context.selected_target.evidence.join(" ")).toContain("Repeated fingerprint");
    });
    it("keeps failed agent outcome verification on the symptom node unless upstream artifact evidence is implicated", () => {
        const attempts = createAttemptRegistry();
        attempts.by_compiled_id.set("ship", [failedShipAttempt]);
        const topology = buildSchedulerTopology(graph);
        const context = buildSupervisorCausalContext({
            graph,
            topology,
            attempts,
            nodeStatuses: new Map([
                ["implement", "passed"],
                ["ship", "failed"]
            ]),
            symptomNode: shipNode,
            symptomAttempt: failedShipAttempt,
            classification: semanticClassification,
            repeatedFingerprintCount: 1
        });
        expect(context.selected_target).toEqual(expect.objectContaining({
            operation: "repair_current_node",
            target_compiled_id: "ship",
            symptom_compiled_id: "ship"
        }));
    });
    it("keeps failed agent completion checks on the symptom node instead of repairing upstream artifacts", () => {
        const attempts = createAttemptRegistry();
        attempts.by_compiled_id.set("ship", [failedShipAttempt]);
        const topology = buildSchedulerTopology(graph);
        const context = buildSupervisorCausalContext({
            graph,
            topology,
            attempts,
            nodeStatuses: new Map([
                ["implement", "passed"],
                ["ship", "failed"]
            ]),
            symptomNode: shipNode,
            symptomAttempt: failedShipAttempt,
            classification: completionClassification,
            repeatedFingerprintCount: 1
        });
        expect(context.selected_target).toEqual(expect.objectContaining({
            operation: "repair_current_node",
            target_compiled_id: "ship",
            symptom_compiled_id: "ship"
        }));
        expect(context.target_candidates).not.toEqual(expect.arrayContaining([
            expect.objectContaining({
                operation: "repair_artifact",
                target_compiled_id: "implement"
            })
        ]));
    });
});
