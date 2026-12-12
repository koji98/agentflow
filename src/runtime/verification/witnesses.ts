import type { AttemptRegistry, RuntimeNodeAttempt } from "../attempts.js";
import type { OutcomeVerificationResult, RepairWitness } from "./types.js";

export interface NodeRepairWitnesses {
  execution_id: string;
  iteration_index?: number;
  witnesses: RepairWitness[];
}

export function isDeepWorkAttempt(attempt: RuntimeNodeAttempt): boolean {
  return attempt.repeat_scope_id?.endsWith("__managed__pattern_deep_work__work_loop") === true;
}

export function collectRepairWitnesses(registry: AttemptRegistry, attempt: RuntimeNodeAttempt): RepairWitness[] {
  const entry = registry.repair_witnesses.get(attempt.compiled_id);
  return entry && (entry.iteration_index === attempt.iteration_index || isDeepWorkAttempt(attempt))
    ? entry.witnesses
    : [];
}

export function recordVerificationWitnesses(
  registry: AttemptRegistry, attempt: RuntimeNodeAttempt, verdict: OutcomeVerificationResult
): void {
  if (verdict.verifier_metadata.parse_status === "unparseable") return;
  if (verdict.passed) {
    if (!isDeepWorkAttempt(attempt)) registry.repair_witnesses.delete(attempt.compiled_id);
    return;
  }
  const witnesses = mergeFailureWitnesses(collectRepairWitnesses(registry, attempt), verdict);
  if (witnesses.length) registry.repair_witnesses.set(attempt.compiled_id, {
    execution_id: attempt.execution_id,
    ...(attempt.iteration_index !== undefined ? { iteration_index: attempt.iteration_index } : {}), witnesses
  });
}

export function mergeFailureWitnesses(prior: RepairWitness[], verdict: OutcomeVerificationResult): RepairWitness[] {
  const witnesses = [...prior];
  for (const blocker of verdict.blockers) {
    const witness = blocker.witness;
    if (!witness || witnesses.some(prior => prior.criterion === witness.criterion &&
        prior.input === witness.input && prior.expected === witness.expected)) continue;
    witnesses.push({
      ...witness, id: `W${witnesses.length + 1}`,
      ...(blocker.references?.length ? { references: blocker.references } : {})
    });
  }
  return witnesses;
}

export interface ItemRepairWitnesses {
  item_id: string;
  witnesses: RepairWitness[];
}
