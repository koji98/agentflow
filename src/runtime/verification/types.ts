import type { AcceptanceEvidence } from "./acceptance.js";
import type { AuthorityRequest } from "../authority.js";
import type { RuntimeFailureCode } from "../failure.js";

export const outcomeVerificationFindingSeverities = ["blocker", "high", "medium", "low"] as const;
export type OutcomeVerificationFindingSeverity = (typeof outcomeVerificationFindingSeverities)[number];

export interface FailureWitness {
  criterion: string;
  input: string;
  expected: string;
  observed: string;
}

export interface RepairWitness extends FailureWitness {
  id: string;
  references?: string[];
}

export interface WitnessRecheck {
  id: string;
  input: string;
  status: "satisfied" | "out_of_scope";
  observed: string;
  evidence: string;
}

export interface OutcomeVerificationFinding {
  severity: OutcomeVerificationFindingSeverity;
  category: string;
  evidence: string;
  recommendation: string;
  references?: string[];
  witness?: FailureWitness;
}

export interface OutcomeVerificationVerifierMetadata {
  harness: string;
  model?: string;
  duration_ms: number;
  prompt_path: string;
  response_path: string;
  attempt_count: number;
  truncated_artifacts: string[];
  workspace_diff_status: "captured" | "degraded" | "absent";
  decision_log_count?: number;
  parse_status: "ok" | "recovered" | "unparseable";
  parse_error?: string;
  raw_response_excerpt?: string;
  failure_code?: RuntimeFailureCode;
  canceled?: boolean;
  authority_requests?: AuthorityRequest[];
}

export interface OutcomeVerificationResult {
  coverage?: AcceptanceEvidence[];
  repair_node?: string;
  passed: boolean;
  summary: string;
  findings: OutcomeVerificationFinding[];
  blockers: OutcomeVerificationFinding[];
  rechecks?: WitnessRecheck[];
  verifier_metadata: OutcomeVerificationVerifierMetadata;
}
