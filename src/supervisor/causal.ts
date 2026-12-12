import type { CompiledExecutableNode, CompiledGraph } from "../graph/compiled.js";
import type { ContextItem } from "../graph/authored.js";
import { listAttemptsForCompiledNode, type AttemptRegistry, type RuntimeNodeAttempt } from "../runtime/attempts.js";
import type { RuntimeNodeExecutionResult } from "../runtime/core/engine.js";
import type { RuntimeNodeStatus } from "../runtime/session.js";
import type { SchedulerTopology } from "../runtime/core/scheduler.js";
import { getIncomingEdges, getOutgoingEdges } from "../runtime/core/scheduler.js";
import type { FailureClassification } from "./classifier.js";
import type { SupervisorRecoveryOperation } from "./types.js";

export interface SupervisorCausalConeNode {
  compiled_id: string;
  authored_id: string;
  kind: CompiledExecutableNode["kind"];
  distance: number;
  status?: RuntimeNodeStatus;
  latest_execution_id?: string;
  latest_attempt_path?: string;
  latest_outcome?: string;
  repo_alias: string;
  artifact_names: string[];
  context_artifact_refs: Array<{
    node: string;
    artifact: string;
  }>;
}

export interface SupervisorRecoveryTarget {
  operation: SupervisorRecoveryOperation;
  target_compiled_id: string;
  target_authored_id: string;
  target_kind: CompiledExecutableNode["kind"];
  confidence: "low" | "medium" | "high";
  reason: string;
  evidence: string[];
  resume_compiled_id: string;
  resume_authored_id: string;
  target_prior_execution_id?: string;
  target_prior_attempt_path?: string;
  target_prior_artifact_paths?: Record<string, string>;
  symptom_compiled_id: string;
  symptom_authored_id: string;
  symptom_execution_id: string;
  requires_investigation: boolean;
}

export interface SupervisorCausalContext {
  symptom: {
    compiled_id: string;
    authored_id: string;
    kind: CompiledExecutableNode["kind"];
    execution_id: string;
    failure_class: string;
    summary: string;
  };
  upstream_cone: SupervisorCausalConeNode[];
  target_candidates: SupervisorRecoveryTarget[];
  selected_target: SupervisorRecoveryTarget;
}

function latestAttempt(attempts: AttemptRegistry, compiledId: string): RuntimeNodeAttempt | undefined {
  return listAttemptsForCompiledNode(attempts, compiledId).at(-1);
}

function contextArtifactRefs(items: ContextItem[]): Array<{ node: string; artifact: string }> {
  return items.flatMap((item) => {
    if ("node" in item && "artifact" in item) {
      return [{ node: item.node, artifact: item.artifact }];
    }
    return [];
  });
}

function nodeSummary(options: {
  graph: CompiledGraph;
  attempts: AttemptRegistry;
  node: CompiledExecutableNode;
  distance: number;
  nodeStatuses: Map<string, RuntimeNodeStatus>;
}): SupervisorCausalConeNode {
  const attempt = latestAttempt(options.attempts, options.node.compiled_id);
  return {
    compiled_id: options.node.compiled_id,
    authored_id: options.node.authored_id,
    kind: options.node.kind,
    distance: options.distance,
    ...(attempt ? { latest_execution_id: attempt.execution_id } : {}),
    ...(attempt ? { latest_attempt_path: attempt.execution_dir } : {}),
    ...(attempt?.outcome ? { latest_outcome: attempt.outcome } : {}),
    ...(options.nodeStatuses.get(options.node.compiled_id)
      ? { status: options.nodeStatuses.get(options.node.compiled_id)! }
      : {}),
    repo_alias: options.node.repo,
    artifact_names: Object.keys(options.node.declared_artifacts),
    context_artifact_refs: contextArtifactRefs(options.node.context)
  };
}

function collectUpstreamCone(options: {
  graph: CompiledGraph;
  topology: SchedulerTopology;
  attempts: AttemptRegistry;
  nodeStatuses: Map<string, RuntimeNodeStatus>;
  symptom: CompiledExecutableNode;
}): SupervisorCausalConeNode[] {
  const visited = new Set<string>([options.symptom.compiled_id]);
  const queue: Array<{ compiled_id: string; distance: number }> = getIncomingEdges(
    options.topology,
    options.symptom.compiled_id
  ).map((edge) => ({ compiled_id: edge.from, distance: 1 }));
  const cone: SupervisorCausalConeNode[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.compiled_id)) {
      continue;
    }
    visited.add(current.compiled_id);

    const node = options.topology.nodes_by_id.get(current.compiled_id);
    if (!node) {
      continue;
    }

    cone.push(nodeSummary({
      graph: options.graph,
      attempts: options.attempts,
      node,
      distance: current.distance,
      nodeStatuses: options.nodeStatuses
    }));

    for (const edge of getIncomingEdges(options.topology, current.compiled_id)) {
      queue.push({ compiled_id: edge.from, distance: current.distance + 1 });
    }
  }

  return cone.sort((left, right) => left.distance - right.distance || left.compiled_id.localeCompare(right.compiled_id));
}

// Bound both the number of downstream replay checks and the choice presented
// to the supervisor. Never silently discard part of a larger set of owners.
const maxCheckRepairCandidates = 8;

function readsHistoricalAttempt(node: CompiledExecutableNode): boolean {
  return node.context.some(item => "ref" in item && [item.attempt, item.iteration].some(selector =>
    selector !== undefined && selector !== "latest" && selector !== "latest_passed"));
}

function checkProducers(options: {
  symptom: CompiledExecutableNode;
  symptomAttempt: RuntimeNodeAttempt;
  attempts: AttemptRegistry;
  graph: CompiledGraph;
  topology: SchedulerTopology;
  nodeStatuses: Map<string, RuntimeNodeStatus>;
}): CompiledExecutableNode[] {
  // Only cross gates that can be evaluated again in this execution scope.
  // In particular, a previously successful exec might have external effects.
  const { symptom, topology, nodeStatuses } = options;
  if (symptom.is_cleanup || readsHistoricalAttempt(symptom)) return [];
  const pending = new Set([symptom.compiled_id]);
  const producers = new Set<CompiledExecutableNode>();
  for (const id of pending) {
    for (const edge of getIncomingEdges(topology, id)) {
      const node = topology.nodes_by_id.get(edge.from);
      if (edge.kind !== "flow" || edge.on !== "passed" || edge.is_cleanup || !node || node.is_cleanup ||
          node.repeat_scope_id !== symptom.repeat_scope_id || nodeStatuses.get(edge.from) !== "passed") continue;
      if (node.repeat_scope_id && latestAttempt(options.attempts, edge.from)?.iteration_index !== options.symptomAttempt.iteration_index) continue;
      if (node.kind === "check" && !readsHistoricalAttempt(node)) pending.add(edge.from);
      // Managed plans and publications have narrower jobs than the underlying
      // execution worker. A live Deep Work worker can repair its own cycle.
      if (node.kind === "agent" && !node.lowered_from && !node.managed_runtime &&
          (!node.managed_prompt || (node.repeat_scope_id && node.managed_prompt.phase === "execute"))) producers.add(node);
    }
  }

  const refs = symptom.context.filter(item => "ref" in item);
  const sources = new Set(refs.flatMap(ref => options.graph.authored_to_compiled[ref.node] ?? []));
  const explicit = [...sources].some(id => topology.nodes_by_id.get(id)?.kind !== "check");
  const eligible = [...producers].filter(node => explicit
    ? sources.has(node.compiled_id)
    : node.repo === symptom.repo && node.effective_policy.sandbox !== "read-only");
  if (eligible.length > maxCheckRepairCandidates) return [];

  // A parallel consumer may already have published one producer's old result.
  // Only settled checks can be invalidated and rerun after a repair.
  return eligible.filter(producer => {
    const consumed = new Set([producer.compiled_id]);
    for (const id of consumed) {
      for (const edge of getOutgoingEdges(topology, id)) {
        if (edge.kind !== "flow" || edge.is_cleanup || edge.to === symptom.compiled_id) continue;
        const status = nodeStatuses.get(edge.to);
        if (!status || status === "pending") continue;
        const consumer = topology.nodes_by_id.get(edge.to);
        if (edge.on !== "passed" || status !== "passed" || consumer?.kind !== "check" ||
            consumer.repeat_scope_id !== symptom.repeat_scope_id || readsHistoricalAttempt(consumer)) return false;
        consumed.add(edge.to);
      }
    }
    return true;
  });
}

function resultTimedOut(result: RuntimeNodeExecutionResult | undefined): boolean {
  const payload = result?.result;
  return typeof payload === "object" && payload !== null && "timed_out" in payload && payload.timed_out === true;
}

function makeTarget(options: {
  operation: SupervisorRecoveryOperation;
  target: CompiledExecutableNode;
  symptom: CompiledExecutableNode;
  attempt: RuntimeNodeAttempt;
  attempts: AttemptRegistry;
  confidence: "low" | "medium" | "high";
  reason: string;
  evidence: string[];
  requiresInvestigation?: boolean;
}): SupervisorRecoveryTarget {
  const targetAttempt = latestAttempt(options.attempts, options.target.compiled_id);
  return {
    operation: options.operation,
    target_compiled_id: options.target.compiled_id,
    target_authored_id: options.target.authored_id,
    target_kind: options.target.kind,
    confidence: options.confidence,
    reason: options.reason,
    evidence: options.evidence,
    resume_compiled_id: options.symptom.compiled_id,
    resume_authored_id: options.symptom.authored_id,
    ...(targetAttempt ? { target_prior_execution_id: targetAttempt.execution_id } : {}),
    ...(targetAttempt ? { target_prior_attempt_path: targetAttempt.execution_dir } : {}),
    ...(targetAttempt ? { target_prior_artifact_paths: targetAttempt.artifacts } : {}),
    symptom_compiled_id: options.symptom.compiled_id,
    symptom_authored_id: options.symptom.authored_id,
    symptom_execution_id: options.attempt.execution_id,
    requires_investigation: options.requiresInvestigation ?? false
  };
}

function classifyCurrentNodeOperation(classification: FailureClassification): SupervisorRecoveryOperation {
  if (classification.evidence.verification_substrate_failure === true) {
    return "rerun_verification";
  }
  if (classification.class === "graph_context_gap" || classification.class === "unprovable_requirement") {
    return "fail_contract_gap";
  }
  if (classification.class === "context_contract_failure" || classification.class === "missing_context") {
    return "repair_context";
  }
  if (classification.class === "artifact_contract_failure") {
    return "repair_artifact";
  }
  if (classification.evidence.workspace_repair_candidate === true) {
    return "repair_workspace";
  }
  if (classification.evidence.environment_repair_candidate === true) {
    return "repair_environment";
  }
  if (classification.class === "authority_required") {
    return "pause_for_authority";
  }
  if (classification.class === "policy_or_scope_risk") {
    return "fail_contract_gap";
  }
  return "repair_current_node";
}

export function buildSupervisorCausalContext(options: {
  graph: CompiledGraph;
  topology: SchedulerTopology;
  attempts: AttemptRegistry;
  nodeStatuses: Map<string, RuntimeNodeStatus>;
  symptomNode: CompiledExecutableNode;
  symptomAttempt: RuntimeNodeAttempt;
  result?: RuntimeNodeExecutionResult;
  classification: FailureClassification;
  repeatedFingerprintCount: number;
}): SupervisorCausalContext {
  const upstreamCone = collectUpstreamCone({
    graph: options.graph,
    topology: options.topology,
    attempts: options.attempts,
    nodeStatuses: options.nodeStatuses,
    symptom: options.symptomNode
  });
  const candidates: SupervisorRecoveryTarget[] = [];
  const currentOperation = classifyCurrentNodeOperation(options.classification);

  candidates.push(makeTarget({
    operation: currentOperation,
    target: options.symptomNode,
    symptom: options.symptomNode,
    attempt: options.symptomAttempt,
    attempts: options.attempts,
    confidence: currentOperation === "pause_for_authority" || currentOperation === "rerun_verification" ? "high" : "medium",
    reason: "The failed node remains a valid recovery target because it owns the immediate failed attempt.",
    evidence: [
      `Failure class: ${options.classification.class}`,
      `Failure summary: ${options.classification.summary}`
    ],
    requiresInvestigation: options.repeatedFingerprintCount >= 2
  }));

  if (
    options.symptomNode.kind === "check"
    && !resultTimedOut(options.result)
    && options.classification.retryable
    && currentOperation === "repair_current_node"
  ) {
    const workers = checkProducers({ ...options, symptom: options.symptomNode });
    const ambiguous = workers.length > 1;
    if (ambiguous) {
      candidates[0]!.requires_investigation = true;
      candidates[0]!.evidence.push("Multiple producers could own the failing input. Identify the responsible execution before retrying a worker.");
    }
    for (const upstreamWorker of workers) {
      candidates.push(makeTarget({
        operation: "repair_upstream_node",
        target: upstreamWorker,
        symptom: options.symptomNode,
        attempt: options.symptomAttempt,
        attempts: options.attempts,
        confidence: ambiguous ? "medium" : "high",
        reason: ambiguous
          ? "This passed agent is one possible owner of the checked input."
          : "A single passed agent owns the checked input within the current execution scope.",
        evidence: [
          `Failed check goal: ${options.symptomNode.intent.goal}`,
          `Upstream worker: ${upstreamWorker.authored_id} (${upstreamWorker.repo})`,
          ...contextArtifactRefs(options.symptomNode.context).map(ref => `Context artifact ref: ${ref.node}.${ref.artifact}`)
        ],
        requiresInvestigation: ambiguous || options.repeatedFingerprintCount >= 2
      }));
    }
  }

  // The first entry is always the symptom. Never break a tie by graph order.
  const selected = candidates.length === 2 ? candidates[1]! : candidates[0]!;

  if (options.repeatedFingerprintCount >= 2 && selected.operation !== "pause_for_authority") {
    selected.requires_investigation = true;
    selected.evidence = [
      ...selected.evidence,
      "Repeated fingerprint: widen causal search and change tactic before another repair."
    ];
  }

  return {
    symptom: {
      compiled_id: options.symptomNode.compiled_id,
      authored_id: options.symptomNode.authored_id,
      kind: options.symptomNode.kind,
      execution_id: options.symptomAttempt.execution_id,
      failure_class: options.classification.class,
      summary: options.classification.summary
    },
    upstream_cone: upstreamCone,
    target_candidates: candidates,
    selected_target: selected
  };
}

export function collectDownstreamCone(options: {
  topology: SchedulerTopology;
  startCompiledId: string;
}): string[] {
  const visited = new Set<string>();
  const queue = [options.startCompiledId];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of getOutgoingEdges(options.topology, current)) {
      if (visited.has(edge.to)) {
        continue;
      }
      visited.add(edge.to);
      queue.push(edge.to);
    }
  }

  return [...visited];
}
