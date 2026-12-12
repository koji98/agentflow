import { basename, dirname } from "node:path";

import type { GraphOutcome } from "../graph/schema.js";
import type { CompiledExecutableNode } from "../graph/compiled.js";
import type { ItemRepairWitnesses, NodeRepairWitnesses } from "./verification/witnesses.js";

export interface RuntimeNodeAttempt {
  execution_id: string;
  compiled_id: string;
  authored_id: string;
  kind: CompiledExecutableNode["kind"];
  repo_alias: string;
  execution_dir: string;
  attempt_index: number;
  repeat_scope_id?: string;
  iteration_index?: number;
  iteration_attempt_index?: number;
  status: "running" | "passed" | "failed" | "canceled";
  outcome?: GraphOutcome;
  started_at: string;
  ended_at?: string;
  duration_ms?: number;
  stdout_log_path?: string;
  stderr_log_path?: string;
  result_path?: string;
  prompt_path?: string;
  prompt_sha256?: string;
  context_packet_path?: string;
  context_manifest_path?: string;
  context_provenance_path?: string;
  artifacts: Record<string, string>;
  metadata: Record<string, unknown>;
  managed_items?: { contract_hash: string; accepted_attempt_paths: string[]; repair_witnesses?: ItemRepairWitnesses };
}

export function outcomeVerifierFailed(attempt: RuntimeNodeAttempt): boolean {
  return attempt.metadata.failure_code === "verifier_unavailable" ||
    (attempt.metadata.failure_code === "verification_substrate_failure" &&
      attempt.metadata.outcome_verification !== undefined);
}

export type AttemptSelector =
  | "latest"
  | "latest_passed"
  | "latest_failed"
  | "previous"
  | number;

export interface AttemptRegistry {
  repair_witnesses: Map<string, NodeRepairWitnesses>;
  by_compiled_id: Map<string, RuntimeNodeAttempt[]>;
  active_by_execution_id: Map<string, RuntimeNodeAttempt>;
  next_attempt_index_by_compiled_id: Map<string, number>;
  next_iteration_attempt_index_by_key: Map<string, number>;
}

export function createAttemptRegistry(): AttemptRegistry {
  return {
    repair_witnesses: new Map(),
    by_compiled_id: new Map(),
    active_by_execution_id: new Map(),
    next_attempt_index_by_compiled_id: new Map(),
    next_iteration_attempt_index_by_key: new Map()
  };
}

function iterationAttemptKey(compiledId: string, iterationIndex: number): string {
  return `${compiledId}::iteration_${iterationIndex}`;
}

export interface NextAttemptIndexes {
  attempt_index: number;
  iteration_attempt_index?: number;
}

export function buildExecutionId(
  compiledId: string,
  attemptIndex: number,
  options: {
    repeat_scope_id?: string;
    iteration_index?: number;
  } = {}
): string {
  const base = `exec__${compiledId}__attempt_${attemptIndex}`;

  if (!options.repeat_scope_id || options.iteration_index === undefined) {
    return base;
  }

  return `${base}__repeat_${options.repeat_scope_id}__iter_${options.iteration_index}`;
}

export function reserveAttemptIndexes(
  registry: AttemptRegistry,
  attempt: Pick<RuntimeNodeAttempt, "compiled_id" | "attempt_index" | "iteration_index" | "iteration_attempt_index">
): void {
  const { compiled_id, attempt_index, iteration_index } = attempt;
  const global = registry.next_attempt_index_by_compiled_id;
  global.set(compiled_id, Math.max(global.get(compiled_id) ?? 0, attempt_index));
  if (iteration_index !== undefined) {
    const key = iterationAttemptKey(compiled_id, iteration_index);
    const local = registry.next_iteration_attempt_index_by_key;
    local.set(key, Math.max(local.get(key) ?? 0, attempt.iteration_attempt_index ?? attempt_index));
  }
}

export function openNodeAttempt(
  registry: AttemptRegistry,
  node: CompiledExecutableNode,
  executionDir: string,
  options: {
    repeat_scope_id?: string;
    iteration_index?: number;
    attempt_index?: number;
    iteration_attempt_index?: number;
  } = {}
): RuntimeNodeAttempt {
  const next = peekNextAttemptIndexes(registry, node.compiled_id, options);
  const attempt_index = options.attempt_index ?? next.attempt_index;
  const iteration_attempt_index = options.iteration_index === undefined
    ? undefined
    : options.iteration_attempt_index ?? next.iteration_attempt_index;

  const attempt: RuntimeNodeAttempt = {
    execution_id: buildExecutionId(node.compiled_id, attempt_index, options),
    compiled_id: node.compiled_id,
    authored_id: node.authored_id,
    kind: node.kind,
    repo_alias: node.repo,
    execution_dir: executionDir,
    attempt_index,
    ...(options.repeat_scope_id ? { repeat_scope_id: options.repeat_scope_id } : {}),
    ...(options.iteration_index !== undefined ? { iteration_index: options.iteration_index } : {}),
    ...(iteration_attempt_index !== undefined ? { iteration_attempt_index } : {}),
    status: "running",
    started_at: new Date().toISOString(),
    artifacts: {},
    metadata: {}
  };

  reserveAttemptIndexes(registry, attempt);
  const attempts = registry.by_compiled_id.get(node.compiled_id) ?? [];
  attempts.push(attempt);
  registry.by_compiled_id.set(node.compiled_id, attempts);
  registry.active_by_execution_id.set(attempt.execution_id, attempt);

  return attempt;
}

export function peekNextAttemptIndex(
  registry: AttemptRegistry,
  compiledId: string
): number {
  return (registry.next_attempt_index_by_compiled_id.get(compiledId) ?? 0) + 1;
}

export function peekNextAttemptIndexes(
  registry: AttemptRegistry,
  compiledId: string,
  options: {
    iteration_index?: number;
  } = {}
): NextAttemptIndexes {
  const attempt_index = peekNextAttemptIndex(registry, compiledId);

  if (options.iteration_index === undefined) {
    return { attempt_index };
  }

  return {
    attempt_index,
    iteration_attempt_index:
      (registry.next_iteration_attempt_index_by_key.get(
        iterationAttemptKey(compiledId, options.iteration_index)
      ) ?? 0) + 1
  };
}

export function closeNodeAttempt(
  registry: AttemptRegistry,
  executionId: string,
  update: {
    status: "passed" | "failed" | "canceled";
    outcome?: GraphOutcome;
    stdout_log_path?: string;
    stderr_log_path?: string;
    result_path?: string;
    context_packet_path?: string;
    context_manifest_path?: string;
    context_provenance_path?: string;
    artifacts?: Record<string, string>;
    metadata?: Record<string, unknown>;
  }
): RuntimeNodeAttempt {
  const attempt = registry.active_by_execution_id.get(executionId);

  if (!attempt) {
    throw new Error(`Unknown execution_id "${executionId}".`);
  }

  const endedAt = new Date().toISOString();
  const duration_ms = Math.max(0, Date.parse(endedAt) - Date.parse(attempt.started_at));

  attempt.status = update.status;
  attempt.ended_at = endedAt;
  attempt.duration_ms = duration_ms;

  if (update.outcome) {
    attempt.outcome = update.outcome;
  }

  if (update.stdout_log_path) {
    attempt.stdout_log_path = update.stdout_log_path;
  }

  if (update.stderr_log_path) {
    attempt.stderr_log_path = update.stderr_log_path;
  }

  if (update.result_path) {
    attempt.result_path = update.result_path;
  }

  if (update.context_packet_path) {
    attempt.context_packet_path = update.context_packet_path;
  }

  if (update.context_manifest_path) {
    attempt.context_manifest_path = update.context_manifest_path;
  }

  if (update.context_provenance_path) {
    attempt.context_provenance_path = update.context_provenance_path;
  }

  if (update.artifacts) {
    attempt.artifacts = update.artifacts;
  }

  if (update.metadata) {
    attempt.metadata = update.metadata;
  }

  registry.active_by_execution_id.delete(executionId);
  return attempt;
}

export function listAttemptsForCompiledNode(
  registry: AttemptRegistry,
  compiledId: string
): RuntimeNodeAttempt[] {
  return [...(registry.by_compiled_id.get(compiledId) ?? [])];
}

export function selectAttempt(
  attempts: RuntimeNodeAttempt[],
  selector: AttemptSelector
): RuntimeNodeAttempt | undefined {
  if (attempts.length === 0) {
    return undefined;
  }

  if (typeof selector === "number") {
    return attempts.find((attempt) => attempt.attempt_index === selector);
  }

  if (selector === "latest") {
    return attempts.at(-1);
  }

  if (selector === "latest_passed") {
    return [...attempts].reverse().find((attempt) => attempt.outcome === "passed");
  }

  if (selector === "previous") {
    return attempts.length >= 2 ? attempts.at(-2) : undefined;
  }

  return [...attempts].reverse().find((attempt) => attempt.outcome === "failed");
}

export function latestOutcomeForIteration(
  registry: AttemptRegistry,
  compiledId: string,
  iterationIndex?: number
): GraphOutcome | undefined {
  const attempts = listAttemptsForCompiledNode(registry, compiledId)
    .filter((attempt) => attempt.iteration_index === iterationIndex);

  return attempts.at(-1)?.outcome;
}

export function finalAttemptIds(
  attempts: readonly RuntimeNodeAttempt[],
  selected: Record<string, { execution_id: string }>
): Set<string> {
  const final = new Set(Object.values(selected).map((attempt) => attempt.execution_id));
  const acceptedItemDirs = new Set(attempts
    .filter((attempt) => final.has(attempt.execution_id))
    .flatMap((attempt) => attempt.managed_items?.accepted_attempt_paths ?? []));
  // A parent retry can accept an item from an earlier parent execution.
  // Its phase records live directly under that accepted item's phases/ directory.
  for (const attempt of attempts) {
    const parentDir = dirname(attempt.execution_dir);
    if (acceptedItemDirs.has(attempt.execution_dir) ||
        (basename(parentDir) === "phases" && acceptedItemDirs.has(dirname(parentDir)))) {
      final.add(attempt.execution_id);
    }
  }
  return final;
}
