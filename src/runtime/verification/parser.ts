import {
  outcomeVerificationFindingSeverities,
  type OutcomeVerificationFinding,
  type OutcomeVerificationFindingSeverity,
  type RepairWitness,
  type WitnessRecheck
} from "./types.js";

export interface ParsedOutcomeVerification {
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
      raw_excerpt: string;
    };

const fencedJsonPattern = /^[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/imu;
const maxRawExcerpt = 1024;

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
  if (raw.severity === "blocker" || raw.witness !== undefined) {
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

function parseRechecks(raw: unknown, prior: RepairWitness[], passed: boolean): WitnessRecheck[] {
  const rows = raw === undefined ? [] : raw;
  if (!Array.isArray(rows)) throw new Error("rechecks must be an array.");
  const pending = new Map(prior.map(witness => [witness.id, witness]));
  const checks = rows.map((row): WitnessRecheck => {
    const witness = isRecord(row) && typeof row.id === "string" ? pending.get(row.id) : undefined;
    if (!witness || row.input !== witness.input || !nonEmpty(row.observed) || !nonEmpty(row.evidence) ||
        (row.status !== "satisfied" && row.status !== "still_failing" && row.status !== "out_of_scope")) {
      throw new Error("Each recheck needs a distinct prior witness ID, its exact input, a status, the current observation and supporting evidence.");
    }
    if (passed && row.status === "still_failing") throw new Error(`Cannot pass while ${row.id} still fails.`);
    pending.delete(witness.id);
    return { id: witness.id, input: witness.input, status: row.status, observed: row.observed, evidence: row.evidence };
  });
  if (passed && pending.size) throw new Error(`Missing rechecks for prior witnesses: ${[...pending.keys()].join(", ")}.`);
  return checks;
}

function buildRawExcerpt(raw: string): string {
  if (raw.length <= maxRawExcerpt) {
    return raw;
  }
  return `${raw.slice(0, maxRawExcerpt)}\n... [excerpt truncated at ${maxRawExcerpt} chars] ...`;
}

function extractJsonCandidate(raw: string): { candidate: string; mode: "ok" | "recovered" } | undefined {
  const fenced = raw.match(fencedJsonPattern);
  if (fenced && fenced[1]) {
    return { candidate: fenced[1].trim(), mode: "ok" };
  }

  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return { candidate: trimmed, mode: "recovered" };
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return { candidate: trimmed.slice(firstBrace, lastBrace + 1), mode: "recovered" };
  }

  return undefined;
}

export function parseOutcomeVerificationResponse(
  rawResponse: string, requirements: ReadonlySet<string>, priorWitnesses: RepairWitness[] = []
): OutcomeVerificationParseResult {
  if (typeof rawResponse !== "string" || rawResponse.trim().length === 0) {
    return {
      ok: false,
      error: "Verifier response was empty.",
      raw_excerpt: ""
    };
  }

  const candidate = extractJsonCandidate(rawResponse);
  if (!candidate) {
    return {
      ok: false,
      error: "Verifier response did not contain a JSON object.",
      raw_excerpt: buildRawExcerpt(rawResponse)
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.candidate);
  } catch (error) {
    return {
      ok: false,
      error: `Verifier JSON could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      raw_excerpt: buildRawExcerpt(rawResponse)
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: "Verifier JSON must be an object at the top level.",
      raw_excerpt: buildRawExcerpt(rawResponse)
    };
  }

  if (typeof parsed.passed !== "boolean") {
    return {
      ok: false,
      error: "Verifier JSON missing required boolean field `passed`.",
      raw_excerpt: buildRawExcerpt(rawResponse)
    };
  }

  if (typeof parsed.summary !== "string" || parsed.summary.trim().length === 0) {
    return {
      ok: false,
      error: "Verifier JSON missing required non-empty string field `summary`.",
      raw_excerpt: buildRawExcerpt(rawResponse)
    };
  }

  const rawFindings = parsed.findings;
  if (!Array.isArray(rawFindings)) {
    return {
      ok: false,
      error: "Verifier JSON missing required array field `findings`.",
      raw_excerpt: buildRawExcerpt(rawResponse)
    };
  }

  let findings: OutcomeVerificationFinding[];
  try {
    findings = rawFindings.map((entry, index) => parseFinding(entry, index, requirements));
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      raw_excerpt: buildRawExcerpt(rawResponse)
    };
  }

  const blockers = findings.filter((finding) => finding.severity === "blocker");

  if (parsed.passed === (blockers.length > 0)) {
    return {
      ok: false,
      error: "A failed verdict must have a blocker and a passing verdict must have none.",
      raw_excerpt: buildRawExcerpt(rawResponse)
    };
  }

  let rechecks: WitnessRecheck[] = [];
  let mode = candidate.mode;
  try {
    rechecks = parseRechecks(parsed.rechecks, priorWitnesses, parsed.passed);
  } catch (error) {
    if (parsed.passed) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        raw_excerpt: buildRawExcerpt(rawResponse)
      };
    }
    // The validated blockers establish rejection independently of these optional rechecks.
    mode = "recovered";
  }

  return {
    ok: true,
    mode,
    data: {
      passed: parsed.passed,
      summary: parsed.summary.trim(),
      findings,
      blockers,
      ...(rechecks.length ? { rechecks } : {})
    }
  };
}
