import { readInterruptedAttempt, type InterruptedAttempt } from "./interrupted_attempt.js";
import { changedArtifact } from "./workspace/fingerprint.js";
import type {
  CompiledExecutableNode,
  CompiledGraph,
  CompiledRepeatScope
} from "../graph/compiled.js";
import type { RuntimeEventEnvelope } from "./events.js";
import {
  createAttemptRegistry,
  outcomeVerifierFailed,
  reserveAttemptIndexes,
  type AttemptRegistry,
  type RuntimeNodeAttempt
} from "./attempts.js";
import {
  createRuntimeSession,
  type ExecutionManifest,
  type RuntimeSession,
  type RuntimeStateSnapshot
} from "./session.js";
function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJson(item));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, sortJson((value as Record<string, unknown>)[key])])
    );
  }

  return value;
}

function fingerprintCompiledNode(node: CompiledExecutableNode): string {
  const shared = {
    kind: node.kind,
    repo: node.repo,
    deps: node.deps,
    intent: node.intent,
    effective_policy: node.effective_policy,
    context: node.context,
    skills: node.skills,
    cli: node.cli,
    declared_artifacts: node.declared_artifacts,
    ...(node.managed_runtime ? { managed_runtime: node.managed_runtime } : {}),
    ...(node.managed_prompt ? { managed_prompt: node.managed_prompt } : {}),
    ...(node.lowered_from ? { lowered_from: node.lowered_from } : {})
  };

  if (node.kind === "agent") {
    return JSON.stringify(sortJson({
      ...shared,
      tools: node.tools
    }));
  }

  if (node.kind === "exec") {
    return JSON.stringify(sortJson({
      ...shared,
      command: node.command,
      args: node.args,
      on_failure: node.on_failure,
      ...(node.cwd ? { cwd: node.cwd } : {}),
      ...(node.env_files !== undefined ? { env_files: node.env_files } : {}),
      ...(node.env ? { env: node.env } : {})
    }));
  }

  if (node.kind === "checkpoint") {
    return JSON.stringify(sortJson({
      ...shared,
      review_from: node.review_from
    }));
  }

  return JSON.stringify(sortJson({
    ...shared,
    check_kind: node.check_kind,
    on_failure: node.on_failure,
    ...(node.command ? { command: node.command } : {}),
    ...(node.args ? { args: node.args } : {}),
    ...(node.cwd ? { cwd: node.cwd } : {}),
    ...(node.env_files !== undefined ? { env_files: node.env_files } : {}),
    ...(node.env ? { env: node.env } : {}),
    ...(node.pass_if ? { pass_if: node.pass_if } : {}),
    ...(node.rubric ? { rubric: node.rubric } : {})
  }));
}

function fingerprintRepeatScope(scope: CompiledRepeatScope): string {
  return JSON.stringify(sortJson({
    authored_id: scope.authored_id,
    kind: scope.kind,
    parent_scope_id: scope.parent_scope_id,
    entry_node_ids: scope.entry_node_ids,
    exit_node_ids: scope.exit_node_ids,
    compiled_node_ids: scope.compiled_node_ids,
    max_attempts: scope.max_attempts,
    until_compiled_id: scope.until_compiled_id,
    body_entry_node_ids: scope.body_entry_node_ids,
    body_exit_node_ids: scope.body_exit_node_ids
  }));
}

function fingerprintGraphRunContract(graph: CompiledGraph): string {
  return JSON.stringify(sortJson({
    intent: graph.intent,
    supervision: graph.supervision
  }));
}

async function collectInvalidatedCompiledIds(options: {
  prior_graph: CompiledGraph;
  graph: CompiledGraph;
  prior_state: RuntimeStateSnapshot;
  attempts_by_compiled_id: Map<string, RuntimeNodeAttempt[]>;
}): Promise<{
  invalidated_compiled_ids: Set<string>;
  restarted_repeat_scope_ids: Set<string>;
}> {
  const priorNodesById = new Map(
    options.prior_graph.nodes.map((node) => [node.compiled_id, node])
  );
  const priorRepeatScopesById = new Map(
    options.prior_graph.scopes
      .filter((scope): scope is CompiledRepeatScope => scope.kind === "repeat")
      .map((scope) => [scope.scope_id, scope])
  );
  const repeatScopes = options.graph.scopes.filter(
    (scope): scope is CompiledRepeatScope => scope.kind === "repeat"
  );
  const invalidated_compiled_ids = new Set(Object.values(options.prior_state.workspace_change_artifacts)
    .flatMap(capture => capture.revalidate_nodes ?? []));
  const restarted_repeat_scope_ids = new Set<string>();
  const runContractChanged =
    fingerprintGraphRunContract(options.prior_graph) !== fingerprintGraphRunContract(options.graph);

  const restartRepeatScope = (scope: CompiledRepeatScope): boolean => {
    if (restarted_repeat_scope_ids.has(scope.scope_id)) {
      return false;
    }

    restarted_repeat_scope_ids.add(scope.scope_id);

    for (const compiledId of scope.compiled_node_ids) {
      invalidated_compiled_ids.add(compiledId);
    }

    return true;
  };

  for (const node of options.graph.nodes) {
    const priorNode = priorNodesById.get(node.compiled_id);

    if (
      runContractChanged ||
      !priorNode ||
      fingerprintCompiledNode(priorNode) !== fingerprintCompiledNode(node)
    ) {
      invalidated_compiled_ids.add(node.compiled_id);
      continue;
    }
    if (options.prior_state.node_statuses[node.compiled_id] === "passed") {
      const latest = options.prior_state.latest_execution_by_compiled_id[node.compiled_id];
      const prior = options.attempts_by_compiled_id.get(node.compiled_id)?.find(attempt => attempt.execution_id === latest?.execution_id);
      if (!prior || prior.outcome !== "passed" || await changedArtifact(prior)) {
        invalidated_compiled_ids.add(node.compiled_id);
      }
    }
  }

  for (const scope of repeatScopes) {
    const priorScope = priorRepeatScopesById.get(scope.scope_id);
    const prior = options.prior_state.repeat_scopes[scope.scope_id];
    const repair = options.prior_state.supervisor.project_review?.repair;
    // A project repair reopens the last accepted Deep Work cycle after the
    // supervisor has spent its intervention. Keep its plan and cycle number
    // across interruption only while that same plan is still valid.
    const repairing = prior?.status === "running" && prior.active_iteration_index === prior.latest_iteration_index &&
      repair?.publisher && scope.compiled_node_ids.includes(repair.owner) &&
      scope.body_entry_node_ids.every(id => options.prior_state.node_statuses[id] === "passed" &&
        options.prior_state.latest_execution_by_compiled_id[id]?.iteration_index === prior.active_iteration_index);
    const hasIncompletePriorNodeState = scope.compiled_node_ids.some(
      (compiledId) => options.prior_state.node_statuses[compiledId] !== "passed"
    );
    const changed =
      scope.compiled_node_ids.some(id => invalidated_compiled_ids.has(id)) ||
      !priorScope ||
      fingerprintRepeatScope(priorScope) !== fingerprintRepeatScope(scope);

    if (runContractChanged || changed || (!repairing && (prior?.status !== "passed" || hasIncompletePriorNodeState))) {
      restartRepeatScope(scope);
    }
  }

  const adjacency = new Map<string, string[]>();

  for (const node of options.graph.nodes) {
    adjacency.set(node.compiled_id, []);
  }

  for (const edge of options.graph.edges) {
    if (edge.kind === "repeat-back") {
      continue;
    }

    adjacency.get(edge.from)?.push(edge.to);
  }

  const queue = [...invalidated_compiled_ids];

  while (queue.length > 0) {
    const next = queue.shift();

    if (!next) {
      continue;
    }

    for (const downstreamId of adjacency.get(next) ?? []) {
      if (invalidated_compiled_ids.has(downstreamId)) {
        continue;
      }

      invalidated_compiled_ids.add(downstreamId);
      queue.push(downstreamId);
    }

    for (const scope of repeatScopes) {
      if (!scope.compiled_node_ids.includes(next)) {
        continue;
      }

      if (!restartRepeatScope(scope)) {
        continue;
      }

      for (const compiledId of scope.compiled_node_ids) {
        if (compiledId === next) {
          continue;
        }

        queue.push(compiledId);
      }
    }
  }

  return {
    invalidated_compiled_ids,
    restarted_repeat_scope_ids
  };
}

async function buildResumeAttemptRegistry(options: {
  run_root: string;
  prior_graph: CompiledGraph;
  graph: CompiledGraph;
  prior_state: RuntimeStateSnapshot;
  attempts: RuntimeNodeAttempt[];
  events: RuntimeEventEnvelope[];
}): Promise<{
  interrupted_attempts: Map<string, InterruptedAttempt>;
  verification_candidates: Map<string, RuntimeNodeAttempt>;
  registry: AttemptRegistry;
  compatibleRecoveryTargets: Set<string>;
  preserved_compiled_ids: Set<string>;
  restarted_repeat_scope_ids: Set<string>;
}> {
  const registry = createAttemptRegistry();
  // The state or event journal can outlive an execution record. Reserve those IDs without publishing an attempt.
  const recorded = new Set<string>();
  for (const attempt of [
    ...options.attempts,
    ...Object.values(options.prior_state.latest_execution_by_compiled_id),
    ...Object.values(options.prior_state.active_executions)
  ]) {
    reserveAttemptIndexes(registry, attempt);
    recorded.add(attempt.execution_id);
  }
  for (const event of options.events) {
    if (event.type === "node.started" && event.run_id === options.prior_state.run_id &&
        event.execution_id && !recorded.has(event.execution_id) && event.compiled_id &&
        typeof event.attempt_index === "number" && Number.isSafeInteger(event.attempt_index) && event.attempt_index > 0) {
      // A start event has the global index, an upper bound for its lost iteration-local index.
      reserveAttemptIndexes(registry, {
        compiled_id: event.compiled_id,
        attempt_index: event.attempt_index,
        ...(event.iteration_index !== undefined ? { iteration_index: event.iteration_index } : {})
      });
    }
  }
  const attempts_by_compiled_id = new Map<string, RuntimeNodeAttempt[]>();

  for (const attempt of options.attempts) {
    const current = attempts_by_compiled_id.get(attempt.compiled_id) ?? [];
    current.push(attempt);
    attempts_by_compiled_id.set(attempt.compiled_id, current);
  }

  const {
    invalidated_compiled_ids,
    restarted_repeat_scope_ids
  } = await collectInvalidatedCompiledIds({
    prior_graph: options.prior_graph,
    graph: options.graph,
    prior_state: options.prior_state,
    attempts_by_compiled_id
  });

  const compatibleNodes = new Map(options.graph.nodes
    .filter(node => !invalidated_compiled_ids.has(node.compiled_id))
    .map(node => [node.compiled_id, node.authored_id]));
  const compatibleRecoveryTargets = new Set(compatibleNodes.keys());
  const envelopes = options.prior_state.supervisor.active_recovery_envelopes ?? {};
  for (const [target, envelope] of Object.entries(envelopes)) {
    // retry_scheduled persists the envelope before an upstream repair chain exists.
    const symptom = envelope.symptom_compiled_id;
    const compatibleSymptom = symptom === undefined
      ? envelope.symptom_authored_id === undefined && envelope.symptom_execution_id === undefined
      : compatibleNodes.has(symptom) &&
        (envelope.symptom_authored_id === undefined || compatibleNodes.get(symptom) === envelope.symptom_authored_id);
    const supersededUpstreamTarget = symptom !== undefined && symptom !== target &&
      options.prior_state.node_statuses[target] === "passed" &&
      options.prior_state.latest_execution_by_compiled_id[target]?.execution_id !== envelope.prior_execution_id;
    if (target !== envelope.compiled_id || compatibleNodes.get(target) !== envelope.authored_id || !compatibleSymptom || supersededUpstreamTarget) {
      compatibleRecoveryTargets.delete(target);
    }
  }
  for (const [target, chain] of Object.entries(options.prior_state.supervisor.active_recovery_chains ?? {})) {
    const envelope = envelopes[target];
    if (target !== chain.target_compiled_id || !compatibleNodes.has(chain.symptom_compiled_id) ||
        !compatibleNodes.has(chain.resume_ready_node.compiled_id) ||
        (envelope?.symptom_compiled_id !== undefined && envelope.symptom_compiled_id !== chain.symptom_compiled_id) ||
        (envelope?.symptom_execution_id !== undefined && envelope.symptom_execution_id !== chain.symptom_execution_id)) {
      compatibleRecoveryTargets.delete(target);
    }
  }

  const preserved_compiled_ids = new Set<string>();

  const interrupted_attempts = new Map<string, InterruptedAttempt>();
  const verification_candidates = new Map<string, RuntimeNodeAttempt>();
  for (const node of options.graph.nodes) {
    if (
      node.repeat_scope_id
      && restarted_repeat_scope_ids.has(node.repeat_scope_id)
    ) {
      continue;
    }

    if (invalidated_compiled_ids.has(node.compiled_id)) continue;
    const witnesses = options.prior_state.repair_witnesses?.[node.compiled_id];
    if (witnesses) registry.repair_witnesses.set(node.compiled_id, witnesses);
    const nodeAttempts = attempts_by_compiled_id.get(node.compiled_id) ?? [];
    const latest = options.prior_state.latest_execution_by_compiled_id[node.compiled_id];
    const selected = nodeAttempts.find(attempt => attempt.execution_id === latest?.execution_id);
    const status = options.prior_state.node_statuses[node.compiled_id];
    const recovery = envelopes[node.compiled_id];
    if (status === "passed" && selected?.outcome === "passed") {
      // The prior pass is the input to an already scheduled upstream repair.
      if (compatibleRecoveryTargets.has(node.compiled_id) && recovery?.symptom_compiled_id &&
          recovery.symptom_compiled_id !== node.compiled_id) continue;
      const history = nodeAttempts
        .filter(attempt => attempt.attempt_index <= selected.attempt_index)
        .sort((a, b) => a.attempt_index - b.attempt_index);
      registry.by_compiled_id.set(node.compiled_id, history);
      preserved_compiled_ids.add(node.compiled_id);
      continue;
    }

    if (!selected || !latest || status !== latest.status || status !== selected.status ||
        !(status === "canceled" || (status === "failed" && outcomeVerifierFailed(selected))) ||
        node.kind !== "agent" || node.managed_runtime || !compatibleRecoveryTargets.has(node.compiled_id) ||
        selected.kind !== node.kind || selected.repo_alias !== node.repo ||
        selected.authored_id !== node.authored_id || selected.attempt_index !== latest.attempt_index) {
      continue;
    }

    verification_candidates.set(node.compiled_id, selected);
    if (status !== "canceled") continue;
    const rejected = nodeAttempts.find(attempt =>
      attempt.status === "failed" && attempt.attempt_index === selected.attempt_index - 1 &&
      options.events.some(event =>
        event.type === "supervisor.retry_scheduled" && event.run_id === options.prior_state.run_id &&
        event.compiled_id === node.compiled_id && event.execution_id === attempt.execution_id &&
        event.payload && typeof event.payload === "object" && "target_execution_id" in event.payload &&
        event.payload.target_execution_id === attempt.execution_id));
    const capture = options.prior_state.workspace_change_artifacts[node.repo];
    const handoff = await readInterruptedAttempt({
      runRoot: options.run_root,
      runId: options.prior_state.run_id,
      attempt: selected,
      capturedFiles: capture?.repo_alias === node.repo && !capture.capture_error_file ? capture.changed_files : [],
      events: options.events,
      ...(recovery ? { recovery } : {}),
      previousVerifier: rejected?.metadata.outcome_verification
    });
    if (handoff) interrupted_attempts.set(node.compiled_id, handoff);
  }

  return {
    interrupted_attempts,
    verification_candidates,
    registry,
    compatibleRecoveryTargets,
    preserved_compiled_ids,
    restarted_repeat_scope_ids
  };
}

export async function createResumedRuntimeSession(options: {
  run_root: string;
  graph_path?: string;
  prior_graph: CompiledGraph;
  graph: CompiledGraph;
  manifest: ExecutionManifest;
  prior_state: RuntimeStateSnapshot;
  attempts: RuntimeNodeAttempt[];
  events: RuntimeEventEnvelope[];
  reset_supervisor_budget?: boolean;
}): Promise<{
  session: RuntimeSession;
  previous_status: RuntimeStateSnapshot["status"];
  preserved_node_count: number;
  restarted_node_count: number;
}> {
  const {
    interrupted_attempts,
    verification_candidates,
    registry,
    compatibleRecoveryTargets,
    preserved_compiled_ids,
    restarted_repeat_scope_ids
  } = await buildResumeAttemptRegistry(options);

  const session = createRuntimeSession(
    options.prior_state.run_id,
    options.run_root,
    options.graph,
    registry,
    options.manifest.repo_workspaces,
    options.graph_path
  );

  session.interrupted_attempts = interrupted_attempts;
  session.verification_candidates = verification_candidates;
  session.manifest = options.manifest;
  session.started_at = options.prior_state.started_at;
  session.delivery_status = "pending";
  session.review_ready = false;
  if (fingerprintGraphRunContract(options.prior_graph) === fingerprintGraphRunContract(options.graph)) {
    const budgetRemaining = options.reset_supervisor_budget
      ? session.supervisor.budget_remaining
      : {
          max_total_interventions: options.prior_state.supervisor.budget_remaining.max_total_interventions
        };
    session.supervisor = {
      ...options.prior_state.supervisor,
      status:
        options.reset_supervisor_budget && options.prior_state.supervisor.status === "exhausted"
          ? "healthy"
          : options.prior_state.supervisor.status,
      budget_remaining: budgetRemaining,
      timeline: options.prior_state.supervisor.timeline.map((decision) => ({ ...decision })),
      active_recovery_envelopes: Object.fromEntries(
        Object.entries(options.prior_state.supervisor.active_recovery_envelopes ?? {})
          .filter(([id]) => compatibleRecoveryTargets.has(id)).map(([compiledId, envelope]) => [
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
        Object.entries(options.prior_state.supervisor.active_recovery_chains ?? {})
          .filter(([id]) => compatibleRecoveryTargets.has(id)).map(([compiledId, chain]) => [
          compiledId,
          {
            ...chain,
            resume_ready_node: { ...chain.resume_ready_node }
          }
        ])
      ),
      failure_fingerprints: Object.fromEntries(
        Object.entries(options.prior_state.supervisor.failure_fingerprints ?? {})
          .filter(([id]) => compatibleRecoveryTargets.has(id)).map(([compiledId, state]) => [
          compiledId,
          { ...state }
        ])
      ),
      ...(options.prior_state.supervisor.pause
        ? { pause: { ...options.prior_state.supervisor.pause } }
        : {}),
      escalations: options.prior_state.supervisor.escalations.map((escalation) => ({ ...escalation }))
    };
    // A pass belongs to the prior delivery. Keep unresolved witnesses for rechecks.
    if (session.supervisor.project_review?.passed) delete session.supervisor.project_review;
    const review = session.supervisor.project_review;
    if (review?.repair) {
      const { owner, publisher, checks } = review.repair;
      // A graph edit can turn a former sibling into the owner's prerequisite.
      if (![owner, ...checks, ...(publisher ? [publisher] : [])].every(id => compatibleRecoveryTargets.has(id))) {
        const { repair, ...priorReview } = review;
        session.supervisor.project_review = priorReview;
      }
    }
  }
  session.next_event_seq = Math.max(
    options.prior_state.snapshot_seq + 1,
    (options.events.at(-1)?.seq ?? 0) + 1
  );

  for (const node of options.graph.nodes) {
    if (preserved_compiled_ids.has(node.compiled_id)) {
      session.node_statuses.set(node.compiled_id, "passed");
      session.latest_execution_by_compiled_id.set(
        node.compiled_id,
        options.prior_state.latest_execution_by_compiled_id[node.compiled_id]!
      );
      continue;
    }

    session.node_statuses.set(node.compiled_id, "pending");
  }

  for (const scope of options.graph.scopes) {
    if (scope.kind !== "repeat") {
      continue;
    }

    const existing = options.prior_state.repeat_scopes[scope.scope_id];
    const shouldRestart = restarted_repeat_scope_ids.has(scope.scope_id);
    const repairing = !shouldRestart && existing?.status === "running" &&
      !preserved_compiled_ids.has(scope.until_compiled_id);

    session.repeat_scopes.set(scope.scope_id, {
      repeat_scope_id: scope.scope_id,
      authored_id: scope.authored_id,
      max_attempts: scope.max_attempts,
      until_compiled_id: scope.until_compiled_id,
      latest_iteration_index: shouldRestart ? 0 : (existing?.latest_iteration_index ?? 0),
      active_iteration_index: repairing ? existing.latest_iteration_index : undefined,
      status: shouldRestart ? "pending" : repairing ? "running" : "passed"
    });
  }

  return {
    session,
    previous_status: options.prior_state.status,
    preserved_node_count: preserved_compiled_ids.size,
    restarted_node_count: options.graph.nodes.length - preserved_compiled_ids.size
  };
}
