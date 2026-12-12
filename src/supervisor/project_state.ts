import { join } from "node:path";

import { writeJson } from "../artifacts/json.js";
import {
  resolveExecutionRuntimeCompletionPacketPath,
  resolveExecutionRuntimeVerifierPath,
  resolveMilestoneStatePath,
  resolveRunArtifactPaths
} from "../artifacts/paths.js";
import { readSupervisorInterventions } from "../artifacts/reader.js";
import { operatorObservationsPath, readOperatorObservations } from "../runtime/observations/index.js";
import type { RuntimeSession } from "../runtime/session.js";
import type { RepairWitness } from "../runtime/verification/types.js";
import type { SupervisorProjectContext } from "./types.js";

// Only selected executions are evidence. A newer attempt may have been invalidated
// by resume, or may still be running alongside a recovery decision.
export function projectSources(session: RuntimeSession) {
  const sources: Record<string, string> = {};
  const attempts = [];
  for (const node of session.graph.nodes) {
    const latest = session.latest_execution_by_compiled_id.get(node.compiled_id);
    if (!latest) continue;
    const attempt = session.attempts.by_compiled_id.get(node.compiled_id)?.find(a => a.execution_id === latest.execution_id);
    if (!attempt) throw new Error(`Missing project evidence for ${node.authored_id}.`);
    const source: string = `S${attempts.length + 1}`;
    sources[source] = attempt.execution_id;
    const { verification, ...execution } = latest;
    attempts.push({
      source, id: node.compiled_id, repo: node.repo, kind: node.kind, intent: node.intent,
      execution: { ...execution, verification: verification && {
        verifier_kind: verification.verifier_kind, check_kind: verification.check_kind,
        passed: verification.passed, exit_code: verification.exit_code
      } },
      evidence_directory: attempt.execution_dir, artifacts: attempt.artifacts, prompt: attempt.prompt_path,
      context: attempt.context_manifest_path, stdout: attempt.stdout_log_path, stderr: attempt.stderr_log_path,
      result: attempt.result_path,
      verified_tree: typeof attempt.metadata.verified_tree === "string" ? attempt.metadata.verified_tree : undefined,
      verifier: attempt.metadata.outcome_verification ? resolveExecutionRuntimeVerifierPath(attempt.execution_dir) : undefined,
      completion: attempt.metadata.completion ? resolveExecutionRuntimeCompletionPacketPath(attempt.execution_dir) : undefined,
      milestones: node.kind === "agent" ? resolveMilestoneStatePath(join(session.run_root, "runtime"), attempt.execution_id) : undefined
    });
  }
  return { sources, attempts };
}

function excerpt(text: string, limit = 300): string {
  // Keep unstructured operator and witness text bounded and omit credential-bearing notes.
  if (/(?:token|secret|password|passwd|api[_-]?key|credential|authorization)\s*[:=]|\bbearer\s+|\b(?:sk-|gh[pousr]_|github_pat_)\S{8,}|-----BEGIN .*PRIVATE KEY/iu.test(text)) {
    return "[sensitive text omitted]";
  }
  const line = text.trim().replace(/\s+/gu, " ");
  return line.length <= limit ? line : `${line.slice(0, limit - 1)}…`;
}

function witnessSummary({ id, criterion, input, expected, observed }: RepairWitness) {
  return { id, criterion: excerpt(criterion), input: excerpt(input), expected: excerpt(expected), observed: excerpt(observed) };
}

// A successfully applied intervention is not proof of recovery. Report the first
// subsequent execution separately, even if another retry eventually passed.
function nextExecution(session: RuntimeSession, compiledId: string | undefined, executionId: string | undefined) {
  if (!compiledId || !executionId) return;
  const history = session.attempts.by_compiled_id.get(compiledId);
  const prior = history?.find(a => a.execution_id === executionId);
  const next = prior && history?.filter(a => a.attempt_index > prior.attempt_index)
    .sort((a, b) => a.attempt_index - b.attempt_index)[0];
  if (!next) return;
  return {
    execution_id: next.execution_id, iteration_index: next.iteration_index,
    status: next.outcome ?? next.status, result: next.result_path
  };
}

export async function writeProjectState(session: RuntimeSession, path: string, extra: Record<string, unknown> = {}) {
  const [observations, interventions] = await Promise.all([
    readOperatorObservations(session.run_root), readSupervisorInterventions(session.run_root)
  ]);
  const { graph, supervisor } = session;
  const paths = resolveRunArtifactPaths(session.run_root);
  const { sources, attempts } = projectSources(session);
  const selected = new Map(attempts.map(a => [a.id, a.source]));
  const nodes = graph.nodes.map(node => ({
    id: node.compiled_id, authored_id: node.authored_id, repo: node.repo, kind: node.kind,
    check_kind: node.kind === "check" ? node.check_kind : undefined,
    intent: node.intent, deps: node.deps, scope_stack: node.scope_stack,
    managed: node.managed_runtime || node.managed_prompt ? {
      kind: node.managed_runtime?.kind ?? node.lowered_from, root: node.managed_runtime?.root_id,
      phase: node.managed_prompt?.phase ?? node.managed_runtime?.phase,
      task: node.managed_prompt && excerpt(node.managed_prompt.task)
    } : undefined,
    repeat_scope_id: node.repeat_scope_id, is_cleanup: node.is_cleanup,
    sandbox: node.effective_policy.sandbox, declared_artifacts: Object.keys(node.declared_artifacts),
    status: session.node_statuses.get(node.compiled_id) ?? "pending", source: selected.get(node.compiled_id)
  }));
  const active = [...session.active_executions.values()].map(execution => ({
    ...execution, milestones: execution.kind === "agent"
      ? resolveMilestoneStatePath(join(session.run_root, "runtime"), execution.execution_id) : undefined
  }));
  const byDecision = new Map(interventions.map(record => [record.decision_id, record]));
  const timeline = supervisor.timeline.map(decision => {
    const record = byDecision.get(decision.decision_id);
    const plan = decision.intervention_decision;
    const project = decision.evidence?.project as SupervisorProjectContext | undefined;
    const diagnosis = project?.decision;
    const symptom = decision.evidence?.symptom_compiled_id;
    const failed = decision.evidence?.symptom_execution_id;
    const target = record?.target_compiled_id ?? decision.target_compiled_id;
    const prior = record?.target_execution_id ?? decision.target_execution_id;
    return {
      decision_id: decision.decision_id, created_at: decision.created_at, classification: decision.classification,
      target, prior_execution_id: prior, action: decision.action, strategy: plan?.selected_strategy,
      boundary: plan?.restart_boundary, workspace: plan?.workspace_decision,
      material_delta: plan?.material_delta.map(item => item.kind),
      intervention_id: record?.intervention_id, intervention_status: record?.status,
      recovery_plan: record?.artifact_paths.recovery_plan_json, next_execution: nextExecution(session, target, prior),
      diagnosis: diagnosis && {
        action: diagnosis.action, finding: excerpt(diagnosis.diagnosis), evidence: diagnosis.evidence,
        next_step: diagnosis.repair && excerpt(diagnosis.repair.next_step),
        validation: diagnosis.repair && excerpt(diagnosis.repair.validation), prior_state: project.path
      },
      // Repairing an upstream owner only counts when the original symptom clears.
      symptom: typeof symptom === "string" && typeof failed === "string" && symptom !== target
        ? { id: symptom, failed, next_execution: nextExecution(session, symptom, failed) } : undefined
    };
  });
  const guidance = supervisor.operator_guidance;
  const notes = observations
    .filter(o => o.status === "active" && (!o.run_id || o.run_id === session.run_id))
    .map(o => ({
      id: o.observation_id, node: o.node, attempt: o.attempt, kind: o.kind,
      blocking: o.kind === "blocker" || !!o.blocking, message: excerpt(o.message)
    }));
  const review = supervisor.project_review;
  const repairWitnesses = Object.fromEntries([...session.attempts.repair_witnesses].map(([id, entry]) => [
    id, { execution_id: entry.execution_id, iteration_index: entry.iteration_index, witnesses: entry.witnesses.map(witnessSummary) }
  ]));
  const list = (ids: string[]) => excerpt(ids.join(", ") || "none", 180);
  const summary = [
    `Project goal: ${excerpt(graph.intent.goal, 420)}`,
    `Progress: ${nodes.filter(n => n.status === "passed").length}/${nodes.length} passed. Active: ${list(active.map(a => a.compiled_id))}.`,
    `Failed or blocked: ${list(nodes.filter(n => n.status === "failed" || n.status === "blocked").map(n => n.id))}.`,
    `Pending or ready: ${list(nodes.filter(n => n.status === "pending" || n.status === "ready").map(n => n.id))}.`,
    `Supervisor: ${supervisor.intervention_count} interventions, ${supervisor.budget_remaining.max_total_interventions} remaining. Active operator observations: ${notes.length} (${notes.filter(n => n.blocking).length} blocking).`,
    ...timeline.slice(-3).map(d => excerpt(
      `${d.target ?? "project"}: ${d.classification}, ${d.strategy ?? d.action ?? "decision"} → next execution ${d.next_execution?.status ?? "not observed"}.` +
      (d.symptom ? ` Original symptom ${d.symptom.id}: ${d.symptom.next_execution?.status ?? "not retested"}.` : ""), 160))
  ].join("\n").slice(0, 1800);
  await writeJson(path, {
    ...extra, graph_id: graph.graph_id, run_id: session.run_id, snapshot_seq: session.next_event_seq - 1,
    summary, intent: graph.intent, workspaces: session.manifest.repo_workspaces, nodes, sources, attempts,
    active_executions: active, repeat_scopes: [...session.repeat_scopes.values()], repair_witnesses: repairWitnesses,
    supervisor: {
      status: supervisor.status, intervention_count: supervisor.intervention_count, budget_remaining: supervisor.budget_remaining,
      timeline, active_recovery: Object.values(supervisor.active_recovery_envelopes).map(envelope => ({
        target: envelope.compiled_id, symptom: envelope.symptom_compiled_id, prior_execution_id: envelope.prior_execution_id,
        classification: envelope.classification, resume_point: envelope.resume_point, recovery_plan: envelope.recovery_plan_path
      })),
      project_review: review && {
        passed: review.passed, verdict: review.verdict_path, repair: review.repair,
        witnesses: review.passed ? [] : review.witnesses.map(witnessSummary)
      }
    },
    operator: { observations: notes, guidance: guidance && { ...guidance, note: excerpt(guidance.note) } },
    evidence_paths: {
      compiled_graph: paths.compiled_graph_file,
      observations: operatorObservationsPath(session.run_root), interventions: paths.interventions_file,
      timeline: paths.supervisor_timeline_file, events: paths.events_file
    }
  });
  return { path, summary, sources };
}
