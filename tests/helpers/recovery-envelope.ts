import type { SupervisorRecoveryEnvelope } from "../../src/supervisor/types.js";

export function recoveryEnvelope(priorExecutionId: string): SupervisorRecoveryEnvelope {
  const priorAttemptRoot = "/run/nodes/worker/executions/001";
  return {
    envelope_id: "env-1",
    compiled_id: "root__worker",
    authored_id: "worker",
    prior_execution_id: priorExecutionId,
    prior_attempt_evidence: {
      identity: {
        execution_id: priorExecutionId,
        authored_id: "worker",
        compiled_id: "root__worker"
      },
      agent_paths: {
        attempt_root: priorAttemptRoot,
        response_path: `${priorAttemptRoot}/agent/response.md`,
        artifacts_dir: `${priorAttemptRoot}/artifacts`,
        artifact_paths: {
          handoff: "/run/artifacts/handoff.md"
        }
      },
      audit_paths: {
        result_path: `${priorAttemptRoot}/runtime/result.json`
      }
    },
    recovery_plan_path: "/debug/recovery-plan.json",
    case_file_path: "/debug/case-file.json",
    action: "retry_node",
    classification: "semantic_misalignment",
    failure_fingerprint: "semantic:worker",
    repeated_fingerprint_count: 1,
    resume_point: "continue_from_milestone",
    workspace_decision: "preserve",
    resume_decision: {
      resume_point: "continue_from_milestone",
      restart_boundary: "milestone",
      workspace_decision: "preserve",
      reuse: ["Implementation edits from milestone m1 are still valid."],
      discard: ["Incomplete handoff artifact draft."],
      reason_code: "validated_progress",
      confidence: "high",
      evidence: ["m1 validation passed before handoff verification failed."],
      required_next_action: "Repair the handoff artifact and rerun completion checks.",
      validation_gate: ["af complete check must pass."]
    },
    preserve_progress: ["Keep the implementation edits that satisfied milestone m1."],
    do_not_redo: ["Do not restart discovery from scratch."],
    required_next_action: "Repair the handoff artifact and rerun completion checks.",
    retry_directive: {
      summary: "Prior attempt finished implementation but failed handoff verification.",
      must_do: ["Read prior handoff and validation evidence."],
      must_not_do: ["Do not delete implementation files."],
      evidence_to_read: [
        "/run/human-debug/interventions/evidence-patch.md",
        "/run/runtime/context.json",
        "/run/agent/context.md",
        "/run/evidence/prior-handoff.md"
      ],
      validation_focus: ["Handoff cites validation."],
      unchanged_contract: {
        goal: true,
        acceptance_criteria: true,
        constraints: true,
        repo_authority: true,
        sandbox: true,
        declared_artifacts: true
      }
    },
    created_at: "2026-05-18T00:00:00.000Z"
  };
}
