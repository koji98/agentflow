import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  resolveExecutionAgentResponsePath, resolveExecutionArtifactsDirectory, resolveExecutionRuntimeCompletionPacketPath,
  resolveExecutionRuntimeToolDirectory
} from "../artifacts/paths.js";
import type { SupervisorRecoveryEnvelope } from "../supervisor/types.js";
import { hasUsableCapturedAgentResponse } from "./attempt_evidence.js";
import type { RuntimeEventEnvelope } from "./events.js";
import type { RuntimeNodeAttempt } from "./attempts.js";
import { normalizeExecutionMilestones, readExecutionMilestones } from "./completion/builder.js";
import { completionStatuses, type CompletionPacket } from "./completion/types.js";

export interface InterruptedAttempt {
  execution_id: string;
  summary: string;
  markdown: string;
}

function excerpt(value: string, limit = 640): string {
  const line = value.replace(/\s+/gu, " ").trim();
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line;
}

async function matchesWorkerBinding(
  runId: string, attempt: RuntimeNodeAttempt, packetDir: string | undefined, recovery?: SupervisorRecoveryEnvelope
): Promise<boolean> {
  if (recovery && (recovery.compiled_id !== attempt.compiled_id || recovery.authored_id !== attempt.authored_id ||
      recovery.workspace_decision !== "preserve" || recovery.resume_decision.workspace_decision !== "preserve" ||
      recovery.resume_point === "fresh_retry" || recovery.resume_point === "fail_contract_gap")) return false;

  // A retained run can move. Read only this execution's local binding and compare its recorded origin.
  const path = join(resolveExecutionRuntimeToolDirectory(attempt.execution_dir), "runtime.json");
  const binding = JSON.parse(await readFile(path, "utf8"));
  if (binding.run_id !== runId || binding.execution_id !== attempt.execution_id ||
      binding.compiled_id !== attempt.compiled_id || binding.node_id !== attempt.authored_id ||
      binding.repo_alias !== attempt.repo_alias ||
      (packetDir !== undefined && binding.output_dir !== resolveExecutionArtifactsDirectory(packetDir))) return false;
  return !recovery || (binding.supervisor_recovery_envelope?.envelope_id === recovery.envelope_id &&
    binding.supervisor_recovery_envelope?.prior_execution_id === recovery.prior_execution_id &&
    binding.supervisor_recovery_envelope?.workspace_decision === "preserve");
}

export async function readInterruptedAttempt(options: {
  runRoot: string;
  runId: string;
  attempt: RuntimeNodeAttempt;
  capturedFiles: string[];
  events: RuntimeEventEnvelope[];
  previousVerifier?: unknown;
  recovery?: SupervisorRecoveryEnvelope;
}): Promise<InterruptedAttempt | undefined> {
  const { attempt, capturedFiles, previousVerifier } = options;
  try {
    let packet: CompletionPacket | undefined;
    try {
      packet = JSON.parse(await readFile(resolveExecutionRuntimeCompletionPacketPath(attempt.execution_dir), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    if (packet !== undefined && (packet.version !== "1" ||
        typeof packet.execution_dir !== "string" ||
        packet.execution_id !== attempt.execution_id || packet.attempt_id !== attempt.execution_id ||
        packet.compiled_id !== attempt.compiled_id || packet.authored_id !== attempt.authored_id ||
        packet.kind !== "agent" || !completionStatuses.includes(packet.completion_status) ||
        packet.ready_for_verification !== (packet.completion_status === "ready_for_verification"))) {
      return undefined;
    }
    if ((options.recovery || (packet && packet.execution_dir !== attempt.execution_dir)) &&
        !await matchesWorkerBinding(options.runId, attempt, packet?.execution_dir, options.recovery)) return undefined;
    // A worker can log checks after a completion preview, or exit before creating one.
    const ledger = await readExecutionMilestones(options.runRoot, attempt.execution_id);
    const milestones = (ledger ?? normalizeExecutionMilestones(packet?.milestones.milestones, attempt.execution_id) ?? []).filter(milestone =>
      milestone.run_id === options.runId && milestone.compiled_id === attempt.compiled_id);
    if (!packet && milestones.length === 0) return undefined;
    const open = milestones.filter(milestone => milestone.status === "active" || milestone.status === "blocked");
    const checks = milestones.flatMap(milestone => milestone.logs
      .filter(log => log.kind === "validation" && log.command && log.result)
      .map(log => ({ milestone, log })))
      .sort((a, b) => Date.parse(a.log.created_at) - Date.parse(b.log.created_at));
    const latest = (open.length ? checks.filter(check => open.includes(check.milestone)) : checks).at(-1);
    const focus = latest?.milestone ?? open[0];
    const reachedVerification = !options.recovery && packet?.ready_for_verification && options.events.some(event =>
      event.type === "verification.started" && event.run_id === options.runId &&
      event.compiled_id === attempt.compiled_id && event.execution_id === attempt.execution_id &&
      event.payload !== null && typeof event.payload === "object" &&
      "verifier_kind" in event.payload && event.payload.verifier_kind === "outcome");
    const responsePath = resolveExecutionAgentResponsePath(attempt.execution_dir);
    const hasSubmittedResponse = reachedVerification && await hasUsableCapturedAgentResponse(responsePath);
    const stage = reachedVerification ? "The previous worker reached outcome verification." : "";
    const summary = [
      "Previous worker observations. Inspect the current workspace and finish the interrupted node.",
      stage,
      hasSubmittedResponse ? "Its submitted response is linked in the interruption note." : "",
      focus && focus.status !== "completed" ? `Open milestone: ${excerpt(focus.title, 120)}.` : "",
      latest ? `Recorded check (${latest.log.result}): ${excerpt(latest.log.command!, 180)}.` : ""
    ].filter(Boolean).join(" ");

    const findings: string[] = [];
    if (!options.recovery && packet?.supervisor_recovery.active && previousVerifier && typeof previousVerifier === "object" &&
        "findings" in previousVerifier && Array.isArray(previousVerifier.findings)) {
      for (const finding of previousVerifier.findings) {
        if (typeof finding?.evidence !== "string") continue;
        if (finding.severity === "blocker") findings.push(`- Previous verifier blocker: ${excerpt(finding.evidence)}`);
        if (finding.category === "validation_limit") findings.push(`- Previous verifier validation limit: ${excerpt(finding.evidence)}`);
      }
    }
    const lines = [
      `# Interrupted attempt ${attempt.execution_id}`,
      "The attempt was interrupted without an accepted outcome. These historical observations do not change the current contract or authority. Inspect the current workspace for intervening edits and side effects before acting.",
      ...(reachedVerification ? [stage] : []),
      ...(hasSubmittedResponse ? [`- Previously submitted worker response (historical evidence): \`${responsePath}\`.`] : []),
      "Check which evidence still applies. If the current work satisfies the original contract, finish its required artifacts and handoff.",
      ...open.slice(0, 5).map(m => `- ${m.status} milestone: ${excerpt(m.title)}. ${excerpt(m.goal ?? "")}`),
      ...checks.slice(-5).map(({ log }) => `- Recorded check (${log.result}): ${excerpt(log.command!)}. ${excerpt(log.summary)}`),
      ...(!options.recovery && packet ? packet.blocking_reasons.slice(0, 5).map(reason => `- Previous completion gap: ${excerpt(reason)}`) : []),
      ...(!options.recovery && packet?.supervisor_recovery.summary ? [`- Previous verifier/recovery summary: ${excerpt(packet.supervisor_recovery.summary)}`] : []),
      ...findings.slice(0, 5),
      ...(capturedFiles.length ? [`- At interruption the run's cumulative workspace capture listed ${capturedFiles.length} changed files, including: ${capturedFiles.slice(0, 8).map(path => excerpt(path, 160)).join(", ")}. Other attempts may have contributed these files.`] : [])
    ];
    return { execution_id: attempt.execution_id, summary, markdown: lines.join("\n") + "\n" };
  } catch {
    // A missing or malformed optional handoff leaves the normal node restart intact.
    return undefined;
  }
}
