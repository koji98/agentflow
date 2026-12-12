import { parseCoverage, type AcceptanceContract, type AcceptanceEvidence } from "./acceptance.js";
import {
  outcomeVerificationFindingSeverities,
  type OutcomeVerificationFinding,
  type OutcomeVerificationFindingSeverity,
  type RepairWitness,
  type WitnessRecheck
} from "./types.js";

export interface ParsedOutcomeVerification {
  coverage?: AcceptanceEvidence[];
  repair_node?: string;
  passed: boolean;
  summary: string;
  findings: OutcomeVerificationFinding[];
  blockers: OutcomeVerificationFinding[];
  rechecks?: WitnessRecheck[];
}

export type OutcomeVerificationParseResult =
  | {
      ok: true;
      mode: "ok" | "recovered";
      data: ParsedOutcomeVerification;
    }
  | {
      ok: false;
      error: string;
    };

const fencedJsonPattern = /^[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/imu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSeverity(value: unknown): value is OutcomeVerificationFindingSeverity {
  return typeof value === "string"
    && (outcomeVerificationFindingSeverities as readonly string[]).includes(value);
}

function trim(value: string): string {
  return value.trim();
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseFinding(raw: unknown, index: number, requirements: ReadonlySet<string>): OutcomeVerificationFinding {
  if (!isRecord(raw)) {
    throw new Error(`findings[${index}] must be an object.`);
  }

  if (!isSeverity(raw.severity)) {
    throw new Error(`findings[${index}].severity must be one of ${outcomeVerificationFindingSeverities.join(", ")}.`);
  }
  if (typeof raw.category !== "string" || raw.category.trim().length === 0) {
    throw new Error(`findings[${index}].category must be a non-empty string.`);
  }
  if (typeof raw.evidence !== "string" || raw.evidence.trim().length === 0) {
    throw new Error(`findings[${index}].evidence must be a non-empty string.`);
  }
  if (typeof raw.recommendation !== "string" || raw.recommendation.trim().length === 0) {
    throw new Error(`findings[${index}].recommendation must be a non-empty string.`);
  }

  let references: string[] | undefined;
  if (raw.references !== undefined) {
    if (!Array.isArray(raw.references) || !raw.references.every((entry) => typeof entry === "string")) {
      throw new Error(`findings[${index}].references must be an array of strings if provided.`);
    }
    references = raw.references.map(trim).filter((entry) => entry.length > 0);
    if (references.length === 0) {
      references = undefined;
    }
  }

  let witness: OutcomeVerificationFinding["witness"];
  if (raw.severity === "blocker") {
    const w = raw.witness;
    if (!isRecord(w) || typeof w.criterion !== "string" || !requirements.has(w.criterion) ||
        typeof w.input !== "string" || !nonEmpty(w.expected) || !nonEmpty(w.observed)) {
      throw new Error(`findings[${index}].witness must quote an authored requirement and give the exact input, expected and observed results.`);
    }
    witness = { criterion: w.criterion, input: w.input, expected: w.expected, observed: w.observed };
  }
  return {
    severity: raw.severity,
    category: raw.category.trim(),
    evidence: raw.evidence.trim(),
    recommendation: raw.recommendation.trim(),
    ...(witness ? { witness } : {}),
    ...(references ? { references } : {})
  };
}

function parsePassingRechecks(raw: unknown, prior: RepairWitness[]): WitnessRecheck[] {
  const rows = raw === undefined ? [] : raw;
  if (!Array.isArray(rows)) throw new Error("rechecks must be an array.");
  const pending = new Map(prior.map(witness => [witness.id, witness]));
  const checks = rows.map((row): WitnessRecheck => {
    const witness = isRecord(row) && typeof row.id === "string" ? pending.get(row.id) : undefined;
    if (!witness || row.input !== witness.input || !nonEmpty(row.observed) || !nonEmpty(row.evidence) ||
        (row.status !== "satisfied" && row.status !== "out_of_scope")) {
      throw new Error("Each recheck needs a distinct prior witness ID, its exact input, a status, the current observation and supporting evidence.");
    }
    pending.delete(witness.id);
    return { id: witness.id, input: witness.input, status: row.status, observed: row.observed, evidence: row.evidence };
  });
  if (pending.size) throw new Error(`Missing rechecks for prior witnesses: ${[...pending.keys()].join(", ")}.`);
  return checks;
}

function extractJsonCandidate(raw: string): { candidate: string; mode: "ok" | "recovered" } | undefined {
  const fenced = raw.match(fencedJsonPattern);
  if (fenced && fenced[1]) {
    return { candidate: fenced[1].trim(), mode: "ok" };
  }

  const trimmed = raw.trim();
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return { candidate: trimmed.slice(firstBrace, lastBrace + 1), mode: "recovered" };
  }

  return undefined;
}

export function parseOutcomeVerificationResponse(
  rawResponse: string, requirements: ReadonlySet<string>, priorWitnesses: RepairWitness[] = [], acceptance?: AcceptanceContract
): OutcomeVerificationParseResult {
  function invalid(error: unknown): OutcomeVerificationParseResult {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  if (!nonEmpty(rawResponse)) return invalid("Verifier response was empty.");
  const candidate = extractJsonCandidate(rawResponse);
  if (!candidate) {
    return invalid("Verifier response did not contain a JSON object.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.candidate);
  } catch (error) {
    return invalid(`Verifier JSON could not be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!isRecord(parsed)) {
    return invalid("Verifier JSON must be an object at the top level.");
  }

  if (typeof parsed.passed !== "boolean") {
    return invalid("Verifier JSON missing required boolean field `passed`.");
  }

  if (!nonEmpty(parsed.summary)) {
    return invalid("Verifier JSON missing required non-empty string field `summary`.");
  }

  const rawFindings = parsed.findings;
  if (!Array.isArray(rawFindings)) {
    return invalid("Verifier JSON missing required array field `findings`.");
  }

  try {
    const findings = rawFindings.map((entry, index) => parseFinding(entry, index, requirements));
    const blockers = findings.filter(finding => finding.severity === "blocker");
    if (parsed.passed !== (blockers.length === 0)) {
      return invalid("A failed verdict must have a blocker and a passing verdict must have none.");
    }

    const coverage = parsed.passed && acceptance ? parseCoverage(parsed.coverage, acceptance) : undefined;
    const repairNode = !parsed.passed && typeof parsed.repair_node === "string" && acceptance?.repair_targets.includes(parsed.repair_node)
      ? parsed.repair_node : undefined;
    const rechecks = parsed.passed ? parsePassingRechecks(parsed.rechecks, priorWitnesses) : [];
    return {
      ok: true,
      mode: candidate.mode,
      data: {
        passed: parsed.passed,
        ...(coverage ? { coverage } : {}),
        ...(repairNode ? { repair_node: repairNode } : {}),
        summary: parsed.summary.trim(),
        findings,
        blockers,
        ...(rechecks.length ? { rechecks } : {})
      }
    };
  } catch (error) {
    return invalid(error);
  }
}
