import type { ProjectReview } from "./verification/project.js";
import type { InterruptedAttempt } from "./interrupted_attempt.js";
import type { WorkspaceBackendBinding } from "./workspace/types.js";
import type { CompiledExecutableNode, CompiledGraph, CompiledRepeatScope } from "../graph/compiled.js";
import type { WorkspaceBackend } from "../graph/schema.js";
import type { AttemptRegistry, RuntimeNodeAttempt } from "./attempts.js";
import type { NodeRepairWitnesses } from "./verification/witnesses.js";
import type { VerificationRecordedPayload } from "./events.js";
import type { SupervisorBudgetRemaining } from "../supervisor/policy.js";
import type {
  SupervisorResumeAction,
  SupervisorDecision,
  SupervisorFailureFingerprintState,
  SupervisorRecoveryChainState,
  SupervisorRecoveryEnvelope
} from "../supervisor/types.js";

export type RuntimeNodeStatus =
  | "pending"
  | "ready"
  | "running"
  | "passed"
  | "failed"
  | "blocked"
  | "canceled"
  | "skipped";

export type RuntimeRunStatus = "pending" | "running" | "passed" | "failed" | "canceled" | "paused";
export type EvidenceStatus = "clean" | "warnings";
export type DeliveryStatus = "pending" | "passed" | "failed";

export interface WorkspaceChangeArtifacts {
  repo_alias: string;
  workspace_path: string;
  status_file: string;
  diff_file: string;
  patch_sha256?: string;
  tree_sha?: string;
  revalidate_nodes?: string[];
  changed_files_file: string;
  changed_files: string[];
  capture_error_file?: string;
}

export interface ExecutionManifestEntry {
  compiled_id: string;
  authored_id: string;
  kind: CompiledExecutableNode["kind"];
  repo_alias: string;
  scope_stack: string[];
  repeat_scope_id?: string;
  effective_policy: CompiledExecutableNode["effective_policy"];
}

export interface ExecutionManifest {
  run_id: string;
  graph_id: string;
  launch_profile: string;
  workspace_backend: WorkspaceBackend;
  supervisor_effective_policy?: CompiledGraph["supervisor_effective_policy"];
  repo_workspaces: Record<string, WorkspaceBackendBinding>;
  nodes: ExecutionManifestEntry[];
}

export interface ActiveExecutionSummary {
  execution_id: string;
  compiled_id: string;
  authored_id: string;
  repo_alias: string;
  kind: CompiledExecutableNode["kind"];
  attempt_index: number;
  repeat_scope_id?: string;
  iteration_index?: number;
  iteration_attempt_index?: number;
  started_at: string;
}

export interface LatestExecutionSummary {
  execution_id: string;
  compiled_id: string;
  authored_id: string;
  kind: CompiledExecutableNode["kind"];
  status: RuntimeNodeStatus;
  attempt_index: number;
  repeat_scope_id?: string;
  iteration_index?: number;
  iteration_attempt_index?: number;
  started_at: string;
  ended_at?: string;
  duration_ms?: number;
  verification?: VerificationRecordedPayload;
}

export interface RepeatScopeState {
  repeat_scope_id: string;
  authored_id: string;
  max_attempts: number;
  until_compiled_id: string;
  latest_iteration_index: number;
  active_iteration_index: number | undefined;
  status: "pending" | "running" | "passed" | "failed";
}

export interface RuntimeCounts {
  total: number;
  pending: number;
  ready: number;
  running: number;
  passed: number;
  failed: number;
  blocked: number;
  canceled: number;
  skipped: number;
}

export interface SoftVerificationCounts {
  passed: number;
  failed: number;
}

export interface FailedSoftVerificationSummary extends VerificationRecordedPayload {
  compiled_id: string;
  authored_id: string;
  execution_id: string;
}

export interface RuntimeSupervisorState {
  project_review?: ProjectReview;
  operator_guidance?: { compiled_id: string; decision_id: string; note: string };
  status: "healthy" | "intervening" | "paused" | "exhausted";
  intervention_count: number;
  budget_remaining: SupervisorBudgetRemaining;
  last_decision_id?: string;
  timeline: SupervisorDecision[];
  active_recovery_envelopes: Record<string, SupervisorRecoveryEnvelope>;
  active_recovery_chains: Record<string, SupervisorRecoveryChainState>;
  failure_fingerprints: Record<string, SupervisorFailureFingerprintState>;
  pause?: {
    decision_id: string;
    reason: string;
    target_compiled_id?: string;
    target_execution_id?: string;
    brief_path?: string;
    resume_options: SupervisorResumeAction[];
  };
  escalations: Array<{
    decision_id: string;
    reason: string;
    target_compiled_id?: string;
  }>;
}

export interface RuntimeStateSnapshot {
  repair_witnesses?: Record<string, NodeRepairWitnesses>;
  run_id: string;
  graph_id: string;
  snapshot_seq: number;
  status: RuntimeRunStatus;
  graph_status: RuntimeRunStatus;
  delivery_status: DeliveryStatus;
  review_ready: boolean;
  evidence_status: EvidenceStatus;
  workspace_backend: WorkspaceBackend;
  repo_workspaces: Record<string, WorkspaceBackendBinding>;
  workspace_change_artifacts: Record<string, WorkspaceChangeArtifacts>;
  counts: RuntimeCounts;
  soft_verification_counts: SoftVerificationCounts;
  failed_soft_verifications: FailedSoftVerificationSummary[];
  supervisor: RuntimeSupervisorState;
  node_statuses: Record<string, RuntimeNodeStatus>;
  active_executions: Record<string, ActiveExecutionSummary>;
  latest_execution_by_compiled_id: Record<string, LatestExecutionSummary>;
  repeat_scopes: Record<string, RepeatScopeState>;
  started_at: string;
  ended_at?: string;
}

export interface RuntimeSession {
  interrupted_attempts?: Map<string, InterruptedAttempt>;
  verification_candidates?: Map<string, RuntimeNodeAttempt>;
  run_id: string;
  run_root: string;
  graph_path?: string;
  graph: CompiledGraph;
  manifest: ExecutionManifest;
  status: RuntimeRunStatus;
  delivery_status: DeliveryStatus;
  review_ready: boolean;
  next_event_seq: number;
  attempts: AttemptRegistry;
  node_statuses: Map<string, RuntimeNodeStatus>;
  latest_execution_by_compiled_id: Map<string, LatestExecutionSummary>;
  active_executions: Map<string, ActiveExecutionSummary>;
  repeat_scopes: Map<string, RepeatScopeState>;
  supervisor: RuntimeSupervisorState;
  workspace_change_artifacts: Record<string, WorkspaceChangeArtifacts>;
  started_at: string;
  ended_at?: string;
}

function createCounts(values: Iterable<RuntimeNodeStatus>): RuntimeCounts {
  const counts: RuntimeCounts = {
    total: 0,
    pending: 0,
    ready: 0,
    running: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    canceled: 0,
    skipped: 0
  };

  for (const status of values) {
    counts.total += 1;
    counts[status] += 1;
  }

  return counts;
}

export function summarizeSoftVerifications(
  latestExecutionByCompiledId: Iterable<LatestExecutionSummary>
): {
  evidence_status: EvidenceStatus;
  soft_verification_counts: SoftVerificationCounts;
  failed_soft_verifications: FailedSoftVerificationSummary[];
} {
  const verifications = [...latestExecutionByCompiledId]
    .filter((summary): summary is LatestExecutionSummary & { verification: VerificationRecordedPayload } =>
      summary.verification !== undefined
    );
  const failed_soft_verifications = verifications
    .filter((summary) => !summary.verification.passed)
    .map((summary) => ({
      ...summary.verification,
      compiled_id: summary.compiled_id,
      authored_id: summary.authored_id,
      execution_id: summary.execution_id
    }));

  return {
    evidence_status: failed_soft_verifications.length > 0 ? "warnings" : "clean",
    soft_verification_counts: {
      passed: verifications.filter((summary) => summary.verification.passed).length,
      failed: failed_soft_verifications.length
    },
    failed_soft_verifications
  };
}

export function buildExecutionManifest(
  runId: string,
  graph: CompiledGraph,
  repoWorkspaces: Record<string, WorkspaceBackendBinding>
): ExecutionManifest {
  return {
    run_id: runId,
    graph_id: graph.graph_id,
    launch_profile: graph.launch.launch_profile,
    workspace_backend: graph.launch.workspace_backend,
    ...(graph.supervisor_effective_policy ? { supervisor_effective_policy: graph.supervisor_effective_policy } : {}),
    repo_workspaces: repoWorkspaces,
    nodes: graph.nodes.map((node) => ({
      compiled_id: node.compiled_id,
      authored_id: node.authored_id,
      kind: node.kind,
      repo_alias: node.repo,
      scope_stack: node.scope_stack,
      ...(node.repeat_scope_id ? { repeat_scope_id: node.repeat_scope_id } : {}),
      effective_policy: node.effective_policy
    }))
  };
}

export function createRuntimeSession(
  runId: string,
  runRoot: string,
  graph: CompiledGraph,
  attempts: AttemptRegistry,
  repoWorkspaces: Record<string, WorkspaceBackendBinding>,
  graphPath?: string
): RuntimeSession {
  const started_at = new Date().toISOString();
  const budgetRemaining: SupervisorBudgetRemaining = {
    max_total_interventions: graph.supervision.max_total_interventions
  };
  const repeat_scopes = new Map<string, RepeatScopeState>(
    graph.scopes
      .filter((scope): scope is CompiledRepeatScope => scope.kind === "repeat")
      .map((scope) => [
        scope.scope_id,
        {
          repeat_scope_id: scope.scope_id,
          authored_id: scope.authored_id,
          max_attempts: scope.max_attempts,
          until_compiled_id: scope.until_compiled_id,
          latest_iteration_index: 0,
          active_iteration_index: undefined,
          status: "pending"
        }
      ])
  );

  return {
    run_id: runId,
    run_root: runRoot,
    ...(graphPath ? { graph_path: graphPath } : {}),
    graph,
    manifest: buildExecutionManifest(runId, graph, repoWorkspaces),
    status: "pending",
    delivery_status: "pending",
    review_ready: false,
    next_event_seq: 1,
    attempts,
    node_statuses: new Map(graph.nodes.map((node) => [node.compiled_id, "pending"])),
    latest_execution_by_compiled_id: new Map(),
    active_executions: new Map(),
    repeat_scopes,
    supervisor: {
      status: "healthy",
      intervention_count: 0,
      budget_remaining: budgetRemaining,
      timeline: [],
      active_recovery_envelopes: {},
      active_recovery_chains: {},
      failure_fingerprints: {},
      escalations: []
    },
    workspace_change_artifacts: {},
    started_at
  };
}

export function setNodeStatus(
  session: RuntimeSession,
  compiledId: string,
  status: RuntimeNodeStatus
): void {
  session.node_statuses.set(compiledId, status);
}

export function registerActiveExecution(
  session: RuntimeSession,
  attempt: RuntimeNodeAttempt
): void {
  setNodeStatus(session, attempt.compiled_id, "running");
  session.active_executions.set(attempt.execution_id, {
    execution_id: attempt.execution_id,
    compiled_id: attempt.compiled_id,
    authored_id: attempt.authored_id,
    repo_alias: attempt.repo_alias,
    kind: attempt.kind,
    attempt_index: attempt.attempt_index,
    ...(attempt.repeat_scope_id ? { repeat_scope_id: attempt.repeat_scope_id } : {}),
    ...(attempt.iteration_index !== undefined ? { iteration_index: attempt.iteration_index } : {}),
    ...(attempt.iteration_attempt_index !== undefined
      ? { iteration_attempt_index: attempt.iteration_attempt_index }
      : {}),
    started_at: attempt.started_at
  });
}

export function finalizeExecutionSummary(
  session: RuntimeSession,
  attempt: RuntimeNodeAttempt
): void {
  session.active_executions.delete(attempt.execution_id);
  const summary = buildLatestExecutionSummary(attempt);
  setNodeStatus(session, attempt.compiled_id, summary.status);
  session.latest_execution_by_compiled_id.set(attempt.compiled_id, summary);
}

export function buildLatestExecutionSummary(attempt: RuntimeNodeAttempt): LatestExecutionSummary {
  const status =
    attempt.status === "canceled" ? "canceled" : (attempt.outcome ?? attempt.status) as RuntimeNodeStatus;

  return {
    execution_id: attempt.execution_id,
    compiled_id: attempt.compiled_id,
    authored_id: attempt.authored_id,
    kind: attempt.kind,
    status,
    attempt_index: attempt.attempt_index,
    ...(attempt.repeat_scope_id ? { repeat_scope_id: attempt.repeat_scope_id } : {}),
    ...(attempt.iteration_index !== undefined ? { iteration_index: attempt.iteration_index } : {}),
    ...(attempt.iteration_attempt_index !== undefined
      ? { iteration_attempt_index: attempt.iteration_attempt_index }
      : {}),
    started_at: attempt.started_at,
    ...(attempt.ended_at ? { ended_at: attempt.ended_at } : {}),
    ...(attempt.duration_ms !== undefined ? { duration_ms: attempt.duration_ms } : {}),
    ...(attempt.metadata?.verification &&
    typeof attempt.metadata.verification === "object" &&
    attempt.metadata.verification !== null
      ? { verification: attempt.metadata.verification as VerificationRecordedPayload }
      : {})
  };
}

export function openRepeatIteration(
  session: RuntimeSession,
  repeatScopeId: string
): RepeatScopeState {
  const repeatScope = session.repeat_scopes.get(repeatScopeId);

  if (!repeatScope) {
    throw new Error(`Unknown repeat scope "${repeatScopeId}".`);
  }

  repeatScope.latest_iteration_index += 1;
  repeatScope.active_iteration_index = repeatScope.latest_iteration_index;
  repeatScope.status = "running";
  return repeatScope;
}

export function completeRepeatIteration(
  session: RuntimeSession,
  repeatScopeId: string,
  outcome: "passed" | "failed"
): RepeatScopeState {
  const repeatScope = session.repeat_scopes.get(repeatScopeId);

  if (!repeatScope) {
    throw new Error(`Unknown repeat scope "${repeatScopeId}".`);
  }

  repeatScope.active_iteration_index = undefined;
  repeatScope.status = outcome;
  return repeatScope;
}

export function buildRuntimeStateSnapshot(session: RuntimeSession): RuntimeStateSnapshot {
  const snapshot_seq = Math.max(0, session.next_event_seq - 1);
  const softVerificationSummary = summarizeSoftVerifications(session.latest_execution_by_compiled_id.values());

  return {
    run_id: session.run_id,
    graph_id: session.graph.graph_id,
    snapshot_seq,
    status: session.status,
    graph_status: session.status,
    delivery_status: session.delivery_status,
    review_ready: session.review_ready,
    evidence_status: softVerificationSummary.evidence_status,
    workspace_backend: session.manifest.workspace_backend,
    repo_workspaces: session.manifest.repo_workspaces,
    workspace_change_artifacts: session.workspace_change_artifacts,
    ...(session.attempts.repair_witnesses.size ? { repair_witnesses: Object.fromEntries(session.attempts.repair_witnesses) } : {}),
    counts: createCounts(session.node_statuses.values()),
    soft_verification_counts: softVerificationSummary.soft_verification_counts,
    failed_soft_verifications: softVerificationSummary.failed_soft_verifications,
    supervisor: {
      ...session.supervisor,
      budget_remaining: {
        max_total_interventions: session.supervisor.budget_remaining.max_total_interventions
      },
      timeline: session.supervisor.timeline.map((decision) => ({ ...decision })),
      active_recovery_envelopes: Object.fromEntries(
        Object.entries(session.supervisor.active_recovery_envelopes).map(([compiledId, envelope]) => [
          compiledId,
          {
            ...envelope,
            preserve_progress: [...envelope.preserve_progress],
            do_not_redo: [...envelope.do_not_redo],
            retry_directive: {
              ...envelope.retry_directive,
              must_do: [...envelope.retry_directive.must_do],
              must_not_do: [...envelope.retry_directive.must_not_do],
              evidence_to_read: [...envelope.retry_directive.evidence_to_read],
              validation_focus: [...envelope.retry_directive.validation_focus],
              unchanged_contract: { ...envelope.retry_directive.unchanged_contract }
            }
          }
        ])
      ),
      active_recovery_chains: Object.fromEntries(
        Object.entries(session.supervisor.active_recovery_chains).map(([compiledId, chain]) => [
          compiledId,
          {
            ...chain,
            resume_ready_node: { ...chain.resume_ready_node }
          }
        ])
      ),
      failure_fingerprints: Object.fromEntries(
        Object.entries(session.supervisor.failure_fingerprints).map(([compiledId, state]) => [
          compiledId,
          { ...state }
        ])
      ),
      ...(session.supervisor.pause ? { pause: { ...session.supervisor.pause } } : {}),
      escalations: session.supervisor.escalations.map((escalation) => ({ ...escalation }))
    },
    node_statuses: Object.fromEntries(session.node_statuses),
    active_executions: Object.fromEntries(session.active_executions),
    latest_execution_by_compiled_id: Object.fromEntries(session.latest_execution_by_compiled_id),
    repeat_scopes: Object.fromEntries(session.repeat_scopes),
    started_at: session.started_at,
    ...(session.ended_at ? { ended_at: session.ended_at } : {})
  };
}
