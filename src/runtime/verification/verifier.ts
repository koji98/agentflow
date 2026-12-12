import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join } from "node:path";

import type { CompiledAgentNode, CompiledGraph } from "../../graph/compiled.js";
import { reviewTimeoutSeconds, type EffectiveSupervisorPolicy } from "../../graph/profiles.js";
import { acceptanceContract, type AcceptanceContract } from "./acceptance.js";
import { normalizeAuthorityRequests } from "../authority.js";
import type { RuntimeNodeAttempt } from "../attempts.js";
import {
  resolveExecutionHumanDebugVerifierDirectory,
  resolveExecutionRuntimeVerifierPath
} from "../../artifacts/paths.js";
import {
  artifactMetadataFields,
  inspectArtifactFile
} from "../../artifacts/metadata.js";
import type { AgentInvocation, HarnessAdapter } from "../harness/types.js";
import { writePromptDiagnostics } from "../harness/prompt_diagnostics.js";
import type { CompletionPacket } from "../completion/index.js";
import type { NodeWorkspaceChangeArtifacts } from "../workspace/types.js";
import { operationScope, pendingOperations } from "../tools/operations.js";
import { buildToolReceiptEvidence, type NativeToolReceipts } from "./tool_receipts.js";
import {
  parseOutcomeVerificationResponse,
  type OutcomeVerificationParseResult
} from "./parser.js";
import {
  renderOutcomeVerificationPrompt,
  truncateForPrompt,
  type OutcomeVerificationPromptArtifactSnippet,
  type OutcomeVerificationPromptCompletionPacket,
  type OutcomeVerificationPromptDecisionLogEntry,
  type OutcomeVerificationPromptExecutionEvidence
} from "./prompt.js";
import type {
  OutcomeVerificationFinding,
  OutcomeVerificationResult,
  RepairWitness
} from "./types.js";

const verifierExecutionIdSuffix = "__verifier";
const maxArtifactPromptBytes = 24 * 1024;
const maxExecutionEvidencePromptBytes = 14 * 1024;
const retryDelaysMs = [250, 1000] as const;
const maxDecisionLogEntries = 40;

export interface PreparedVerification {
  acceptance?: AcceptanceContract;
  prompt: string;
  priorWitnesses: RepairWitness[];
  truncatedArtifacts: string[];
  workspaceDiffStatus: OutcomeVerificationResult["verifier_metadata"]["workspace_diff_status"];
  decisionLogCount: number;
}

export interface VerificationToolAttempt {
  node: CompiledAgentNode;
  attempt: RuntimeNodeAttempt;
  native?: NativeToolReceipts | undefined;
}

export interface RunOutcomeVerificationOptions {
  toolAttempts?: VerificationToolAttempt[];
  priorWitnesses?: RepairWitness[];
  prepared?: PreparedVerification;
  onPrepared?: (prepared: PreparedVerification) => Promise<void>;
  toolReceipts?: NativeToolReceipts | undefined;
  graph: CompiledGraph;
  node: CompiledAgentNode;
  attempt: RuntimeNodeAttempt;
  workspacePath: string;
  outputDir: string;
  contextPacketPath: string;
  contextManifestPath: string;
  contextManifest: string;
  agentResponseArtifactPath?: string;
  declaredArtifactPaths: Record<string, string>;
  completionPacket?: CompletionPacket;
  workspaceChangeArtifacts?: NodeWorkspaceChangeArtifacts;
  harness: HarnessAdapter;
  supervisorPolicy?: EffectiveSupervisorPolicy;
  runId: string;
  baseEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtimeDir?: string;
  now?: () => number;
  onRetry?: (retry: { attempt: number; delay_ms: number; summary: string }) => Promise<void>;
}

async function buildArtifactSnippet(
  name: string,
  path: string | undefined,
  description: string,
  maxBytes: number,
  declaredContentType?: string
): Promise<OutcomeVerificationPromptArtifactSnippet> {
  const artifact = { name, description, path: path ?? "(missing)" };
  if (!path) {
    return { ...artifact, read_error: "Artifact path was not captured." };
  }

  try {
    const metadata = await inspectArtifactFile(path, declaredContentType);
    return {
      ...artifact,
      ...artifactMetadataFields(metadata),
      byte_count: metadata.size_bytes,
      ...(metadata.encoding === "binary" ? {} : truncateForPrompt(metadata.text ?? "", maxBytes))
    };
  } catch (error) {
    return { ...artifact, read_error: error instanceof Error ? error.message : String(error) };
  }
}

async function buildWorkspaceDiffSnippet(
  artifacts: NodeWorkspaceChangeArtifacts | undefined
): Promise<{
  status: "captured" | "degraded" | "absent";
  changed_file_count: number;
  diff_path?: string;
  status_path?: string;
  changed_files_path?: string;
  diff_excerpt?: string;
  diff_truncated?: boolean;
  capture_error?: string;
}> {
  if (!artifacts) {
    return {
      status: "absent",
      changed_file_count: 0
    };
  }

  let captureError: string | undefined;
  if (artifacts.capture_error_path) {
    try {
      captureError = (await readFile(artifacts.capture_error_path, "utf8")).trim();
    } catch {
      captureError = "Capture error file present but could not be read.";
    }
  }

  return {
    status: artifacts.status,
    changed_file_count: artifacts.changed_file_count,
    diff_path: artifacts.diff_patch_path,
    status_path: artifacts.status_path,
    changed_files_path: artifacts.changed_files_path,
    ...(captureError ? { capture_error: captureError } : {})
  };
}

function tailText(value: string, maxBytes: number): { content: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { content: value, truncated: false };
  }

  const marker = "\n... [earlier log output omitted] ...\n";
  const buffer = Buffer.from(value, "utf8");
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const sliced = buffer.subarray(Math.max(0, buffer.length - Math.max(0, maxBytes - markerBytes)));
  return {
    content: `${marker}${sliced.toString("utf8")}`,
    truncated: true
  };
}

function extractCommandTranscript(raw: string): string {
  const blocks: string[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.startsWith("{")) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (!isRecord(event) || event.type !== "item.completed" || !isRecord(event.item)) continue;
      const item = event.item;
      if (item.type !== "command_execution" || typeof item.command !== "string") continue;
      const exit = typeof item.exit_code === "number" ? item.exit_code : "unknown";
      const output = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
      blocks.push(`${item.command} (exit ${exit})\n${output}`.trimEnd());
    } catch {
      // Native diagnostics can also include ordinary stderr.
    }
  }
  return blocks.slice(-10).join("\n\n");
}

async function buildExecutionEvidenceSnippet(attempt: RuntimeNodeAttempt): Promise<OutcomeVerificationPromptExecutionEvidence | undefined> {
  if (!attempt.stdout_log_path && !attempt.stderr_log_path) {
    return undefined;
  }

  const readErrors: string[] = [];
  let stderr = "";
  let stdout = "";

  if (attempt.stderr_log_path) {
    try {
      stderr = await readFile(attempt.stderr_log_path, "utf8");
    } catch (error) {
      readErrors.push(`stderr: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (attempt.stdout_log_path) {
    try {
      stdout = await readFile(attempt.stdout_log_path, "utf8");
    } catch (error) {
      readErrors.push(`stdout: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const commandTranscript = stderr.length > 0 ? extractCommandTranscript(stderr) : "";
  const fallbackTranscript = commandTranscript.length > 0
    ? commandTranscript
    : [stderr, stdout].filter((entry) => entry.trim().length > 0).join("\n\n");
  const { content, truncated } = tailText(fallbackTranscript, maxExecutionEvidencePromptBytes);

  return {
    ...(attempt.stdout_log_path ? { stdout_path: attempt.stdout_log_path } : {}),
    ...(attempt.stderr_log_path ? { stderr_path: attempt.stderr_log_path } : {}),
    ...(content.trim().length > 0 ? { excerpt: content } : {}),
    ...(truncated ? { truncated } : {}),
    ...(readErrors.length > 0 ? { read_error: readErrors.join("; ") } : {})
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readEvidenceSummaries(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    if (!isRecord(entry)) {
      return [];
    }
    const kind = typeof entry.kind === "string" ? entry.kind : undefined;
    const summary = typeof entry.summary === "string" && entry.summary.trim().length > 0 ? entry.summary : undefined;
    if (!kind || !summary) {
      return [];
    }
    const ref = typeof entry.ref === "string" && entry.ref.trim().length > 0 ? ` (${entry.ref})` : "";
    const status = typeof entry.status === "string" && entry.status.trim().length > 0 ? ` [${entry.status}]` : "";
    return [`${kind}${ref}${status}: ${summary}`];
  });
}

export async function readDecisionLogEntries(options: {
  runtimeDir?: string;
  executionId: string;
}): Promise<OutcomeVerificationPromptDecisionLogEntry[]> {
  if (!options.runtimeDir) {
    return [];
  }

  const logPath = join(options.runtimeDir, "log.jsonl");
  let raw: string;
  try {
    raw = await readFile(logPath, "utf8");
  } catch {
    return [];
  }

  const entries: OutcomeVerificationPromptDecisionLogEntry[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!isRecord(parsed)) {
      continue;
    }
    if (parsed.execution_id !== options.executionId || parsed.type !== "decision") {
      continue;
    }
    if (typeof parsed.decision !== "string" || typeof parsed.rationale !== "string") {
      continue;
    }
    const evidence = readEvidenceSummaries(parsed.evidence);
    if (evidence.length === 0) {
      continue;
    }

    entries.push({
      decision: parsed.decision,
      rationale: parsed.rationale,
      ...(typeof parsed.contract_implication === "string" ? { contract_implication: parsed.contract_implication } : {}),
      evidence,
      ...(typeof parsed.created_at === "string" ? { created_at: parsed.created_at } : {}),
      ...(typeof parsed.log_id === "string" ? { log_id: parsed.log_id } : {})
    });
  }

  return entries.slice(-maxDecisionLogEntries);
}

function renderResultMarkdown(result: OutcomeVerificationResult, node?: CompiledAgentNode): string {
  const lines: string[] = [
    node ? `# Outcome Verification: ${node.authored_id}` : "# Project review",
    "",
    ...(node ? [`- Compiled id: \`${node.compiled_id}\``] : []),
    `- Verdict: \`${result.passed ? "passed" : "failed"}\``,
    `- Findings: ${result.findings.length} (blockers: ${result.blockers.length})`,
    `- Verifier harness: \`${result.verifier_metadata.harness}\``,
    ...(result.verifier_metadata.model ? [`- Verifier model: \`${result.verifier_metadata.model}\``] : []),
    `- Duration: \`${result.verifier_metadata.duration_ms}ms\``,
    `- Workspace diff: \`${result.verifier_metadata.workspace_diff_status}\``,
    `- Parse status: \`${result.verifier_metadata.parse_status}\``,
    "",
    "## Summary",
    "",
    result.summary
  ];

  if (result.coverage) {
    lines.push("", "## Project acceptance", "");
    for (const row of result.coverage) lines.push(`- ${row.id} (${row.source}) — ${row.evidence}`);
  }
  if (result.rechecks?.length) {
    lines.push("", "## Prior witness checks", "");
    for (const check of result.rechecks) lines.push(`- ${check.id} (${check.status}) — ${check.observed}. ${check.evidence}`);
  }
  if (result.findings.length === 0) {
    lines.push("", "## Findings", "", "No findings reported.");
    return lines.join("\n");
  }

  lines.push("", "## Findings", "");
  for (const finding of result.findings) {
    lines.push(`- **${finding.severity}** [${finding.category}]: ${finding.evidence}`);
    lines.push(`  - Recommendation: ${finding.recommendation}`);
    if (finding.witness) lines.push(`  - Witness: ${JSON.stringify(finding.witness)}`);
    if (finding.references && finding.references.length > 0) {
      lines.push(`  - References: ${finding.references.join(", ")}`);
    }
  }

  return lines.join("\n");
}

export async function persistVerificationResult(options: {
  attempt: VerificationExecution;
  result: OutcomeVerificationResult;
  node?: CompiledAgentNode;
}): Promise<{ jsonPath: string; markdownPath: string }> {
  const jsonPath = resolveExecutionRuntimeVerifierPath(options.attempt.execution_dir);
  const markdownPath = join(resolveExecutionHumanDebugVerifierDirectory(options.attempt.execution_dir), "verdict.md");
  await Promise.all([mkdir(dirname(jsonPath), { recursive: true }), mkdir(dirname(markdownPath), { recursive: true })]);
  await writeFile(jsonPath, `${JSON.stringify(options.result, null, 2)}\n`, "utf8");
  await writeFile(markdownPath, `${renderResultMarkdown(options.result, options.node)}\n`, "utf8");
  return { jsonPath, markdownPath };
}

function buildPromptPath(attempt: VerificationExecution): string {
  return join(resolveExecutionHumanDebugVerifierDirectory(attempt.execution_dir), "prompt.md");
}

function buildResponsePath(attempt: VerificationExecution): string {
  return join(resolveExecutionHumanDebugVerifierDirectory(attempt.execution_dir), "raw-response.md");
}

function buildVerifierExecutionId(attempt: VerificationExecution): string {
  return `${attempt.execution_id}${verifierExecutionIdSuffix}`;
}

function buildVerifierOutputDir(attempt: VerificationExecution): string {
  return join(resolveExecutionHumanDebugVerifierDirectory(attempt.execution_dir), "session");
}

function buildVerifierInvocation(options: {
  prompt: string;
  attempt: VerificationExecution;
  node: CompiledAgentNode;
  workspacePath: string;
  contextPacketPath: string;
  contextManifestPath: string;
  contextManifest: string;
  outputDir: string;
  runId: string;
  baseEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  runtimeDir?: string;
  supervisorPolicy?: EffectiveSupervisorPolicy;
}): AgentInvocation {
  const policy = options.supervisorPolicy;
  return {
    promptKind: "outcome_verification",
    runId: options.runId,
    executionId: buildVerifierExecutionId(options.attempt),
    repoAlias: options.node.repo,
    repoPath: options.workspacePath,
    sandbox: "read-only",
    skipGitRepoCheck: true,
    ...(policy?.harness_config ?? options.node.effective_policy.harness_config
      ? { harnessConfig: policy?.harness_config ?? options.node.effective_policy.harness_config }
      : {}),
    model: policy?.model ?? options.node.effective_policy.model,
    ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
    ...(policy?.reasoning_effort ?? options.node.effective_policy.reasoning_effort
      ? { reasoningEffort: policy?.reasoning_effort ?? options.node.effective_policy.reasoning_effort }
      : {}),
    ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
    nodeGoal: "Audit the just-finished node attempt against the captured prompt.",
    nodeAcceptanceCriteria: [
      "Respond with a single fenced JSON object that follows the schema described in the prompt."
    ],
    nodeConstraints: [
      "Do not edit, write, or move any files.",
      "Do not invoke plugin tools.",
      "Do not produce any prose outside the fenced JSON block."
    ],
    contextPacketPath: options.contextPacketPath,
    contextManifestPath: options.contextManifestPath,
    contextManifest: options.contextManifest,
    outputDir: options.outputDir,
    artifacts: {},
    timeoutSec: Math.min(policy?.timeout_sec ?? reviewTimeoutSeconds, reviewTimeoutSeconds),
    signal: options.signal,
    rubric: options.prompt
  };
}

function buildFailureClosedResult(options: {
  parseError: string;
  raw: string;
  attemptCount: number;
  metadataBase: {
    harness: string;
    model?: string;
    duration_ms: number;
    prompt_path: string;
    response_path: string;
    truncated_artifacts: string[];
    workspace_diff_status: "captured" | "degraded" | "absent";
  };
}): OutcomeVerificationResult {
  const finding: OutcomeVerificationFinding = {
    severity: "blocker",
    category: "verification_substrate_failure",
    evidence: options.parseError,
    recommendation: "Rerun only outcome verification after inspecting verifier prompt/response debug files; do not redo completed worker output unless a later trusted verdict identifies a work defect."
  };
  return {
    passed: false,
    summary: `Outcome verifier substrate failed before producing a trusted verdict: ${options.parseError}`,
    findings: [finding],
    blockers: [finding],
    verifier_metadata: {
      ...options.metadataBase,
      attempt_count: options.attemptCount,
      parse_status: "unparseable",
      parse_error: options.parseError,
      failure_code: "verification_substrate_failure",
      ...(options.raw.length > 0 ? { raw_response_excerpt: options.raw.slice(0, 1024) } : {})
    }
  };
}

function nowMs(now: (() => number) | undefined): number {
  return now ? now() : Math.floor(performance.now());
}

function selectRawResponse(harnessResult: Awaited<ReturnType<HarnessAdapter["run"]>>): string {
  if (harnessResult.transcript?.last_message && harnessResult.transcript.last_message.length > 0) {
    return harnessResult.transcript.last_message;
  }
  return harnessResult.stdout ?? "";
}

function selectHarnessFailureDetail(harnessResult: Awaited<ReturnType<HarnessAdapter["run"]>>): string | undefined {
  if (typeof harnessResult.stderr === "string" && harnessResult.stderr.trim().length > 0) {
    return harnessResult.stderr.trim();
  }
  if (typeof harnessResult.metadata?.error === "string" && harnessResult.metadata.error.trim().length > 0) {
    return harnessResult.metadata.error.trim();
  }
  return undefined;
}

function collectTruncatedArtifactNames(snippets: OutcomeVerificationPromptArtifactSnippet[]): string[] {
  return snippets.filter((snippet) => snippet.truncated === true).map((snippet) => snippet.name);
}

function buildPromptCompletionPacket(packet: CompletionPacket): OutcomeVerificationPromptCompletionPacket {
  return {
    completion_status: packet.completion_status,
    ready_for_verification: packet.ready_for_verification,
    authority_requests: packet.authority_requests.map((request) => ({
      kind: request.kind,
      source: request.source,
      summary: request.summary
    })),
    blocking_reasons: packet.blocking_reasons,
    missing_artifacts: packet.missing_artifacts,
    declared_artifacts: packet.declared_artifacts.map((artifact) => ({
      name: artifact.name,
      status: artifact.status,
      current_attempt: artifact.current_attempt,
      ...(artifact.size_bytes !== undefined ? { size_bytes: artifact.size_bytes } : {}),
      ...(artifact.content_type ? { content_type: artifact.content_type } : {}),
      ...(artifact.detected_content_type ? { detected_content_type: artifact.detected_content_type } : {}),
      ...(artifact.media_kind ? { media_kind: artifact.media_kind } : {}),
      ...(artifact.encoding ? { encoding: artifact.encoding } : {}),
      ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
      ...(artifact.preview ? { preview: artifact.preview } : {})
    })),
    artifact_findings: packet.artifact_findings.map((finding) => ({
      artifact: finding.artifact,
      kind: finding.kind,
      summary: finding.summary
    })),
    orientation: {
      orient_called: packet.orientation.orient_called,
      orient_call_count: packet.orientation.orient_call_count,
      ...(packet.orientation.first_orient_at ? { first_orient_at: packet.orientation.first_orient_at } : {}),
      ...(packet.orientation.last_orient_at ? { last_orient_at: packet.orientation.last_orient_at } : {}),
      modes_seen: packet.orientation.modes_seen
    },
    milestones: {
      total: packet.milestones.total,
      active: packet.milestones.active,
      completed: packet.milestones.completed,
      blocked: packet.milestones.blocked,
      validation_logs: packet.milestones.validation_logs,
      milestones: packet.milestones.milestones.map((milestone) => ({
        id: milestone.id,
        title: milestone.title,
        status: milestone.status,
        ...(milestone.completion_evidence ? { completion_evidence: milestone.completion_evidence } : {}),
        ...(milestone.blocked_on ? { blocked_on: milestone.blocked_on } : {}),
        logs: milestone.logs.map((log) => ({
          kind: log.kind,
          summary: log.summary,
          ...(log.command ? { command: log.command } : {}),
          ...(log.result ? { result: log.result } : {}),
          ...(log.evidence ? { evidence: log.evidence } : {})
        }))
      }))
    },
    packet_path: packet.packet_path
  };
}

async function prepareVerification(options: RunOutcomeVerificationOptions): Promise<PreparedVerification> {
  const agentResponseSnippet = await buildArtifactSnippet(
    "agent_response",
    options.agentResponseArtifactPath,
    "Agent's final captured response.",
    maxArtifactPromptBytes
  );

  const declaredArtifactSnippets: OutcomeVerificationPromptArtifactSnippet[] = [];
  for (const [name, definition] of Object.entries(options.node.declared_artifacts)) {
    if (name === "agent_response") {
      continue;
    }
    const path = options.declaredArtifactPaths[name];
    declaredArtifactSnippets.push(
      await buildArtifactSnippet(name, path, definition.description, maxArtifactPromptBytes, definition.content_type)
    );
  }

  const workspaceDiffSnippet = await buildWorkspaceDiffSnippet(options.workspaceChangeArtifacts);
  const executionEvidence = await buildExecutionEvidenceSnippet(options.attempt);
  const toolAttempts = options.toolAttempts ?? [{ node: options.node, attempt: options.attempt, native: options.toolReceipts }];
  const claims = [agentResponseSnippet, ...declaredArtifactSnippets].map(snippet => snippet.content).join("\n");
  const toolEvidence = (await Promise.all(toolAttempts.map(async ({ node, attempt, native }) => {
    const evidence = await buildToolReceiptEvidence({
      runId: options.runId,
      executionId: attempt.execution_id,
      executionDir: attempt.execution_dir,
      pluginTools: node.tools.map(tool => tool.callable_name),
      ...(options.runtimeDir ? { pending: await pendingOperations(options.runtimeDir,
        operationScope(options.runId, node.compiled_id, attempt.iteration_index), node.tools) } : {}),
      claims, native
    });
    if (!evidence) return "";
    return toolAttempts.length === 1 ? evidence : `Execution ${attempt.execution_id}\n${evidence}`;
  }))).filter(Boolean).join("\n");
  const decisionLogEntries = await readDecisionLogEntries({
    executionId: options.attempt.execution_id,
    ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {})
  });
  const truncatedArtifacts = collectTruncatedArtifactNames([agentResponseSnippet, ...declaredArtifactSnippets]);

  const acceptance = options.graph.nodes.length === 1 && !options.node.repeat_scope_id && !options.node.managed_runtime
    ? acceptanceContract(options.graph.intent, { S1: options.attempt.execution_id })
    : undefined;
  const prompt = renderOutcomeVerificationPrompt({
    ...(acceptance ? { acceptance } : {}),
    ...(options.priorWitnesses?.length ? { prior_witnesses: options.priorWitnesses } : {}),
    graph_goal: options.graph.intent.goal ?? "",
    graph_acceptance_criteria: options.graph.intent.acceptance_criteria ?? [],
    graph_constraints: options.graph.intent.constraints ?? [],
    node_authored_id: options.node.authored_id,
    node_compiled_id: options.node.compiled_id,
    node_goal: options.node.intent.goal ?? "",
    node_acceptance_criteria: options.node.intent.acceptance_criteria ?? [],
    node_constraints: options.node.intent.constraints ?? [],
    ...(options.node.context?.length && options.contextManifestPath ? { context_manifest_path: options.contextManifestPath } : {}),
    agent_response_snippet: agentResponseSnippet,
    declared_artifact_snippets: declaredArtifactSnippets,
    decision_log_entries: decisionLogEntries,
    ...(executionEvidence ? { execution_evidence: executionEvidence } : {}),
    ...(toolEvidence ? { tool_receipts: toolEvidence } : {}),
    ...(options.completionPacket ? { completion_packet: buildPromptCompletionPacket(options.completionPacket) } : {}),
    workspace_diff_snippet: workspaceDiffSnippet,
    workspace_path: options.workspacePath,
    attempt: {
      execution_id: options.attempt.execution_id,
      attempt_index: options.attempt.attempt_index,
      ...(options.attempt.iteration_index !== undefined
        ? { iteration_index: options.attempt.iteration_index }
        : {})
    }
  });

  return { prompt, ...(acceptance ? { acceptance } : {}), priorWitnesses: options.priorWitnesses ?? [], truncatedArtifacts,
    workspaceDiffStatus: workspaceDiffSnippet.status, decisionLogCount: decisionLogEntries.length };
}

export async function runOutcomeVerification(options: RunOutcomeVerificationOptions): Promise<OutcomeVerificationResult> {
  const prepared = options.prepared ?? await prepareVerification(options);
  await options.onPrepared?.(prepared);
  return runPreparedVerification(options, prepared);
}

type VerificationExecution = Pick<RuntimeNodeAttempt, "execution_id" | "execution_dir">;
type VerificationOptions = Omit<RunOutcomeVerificationOptions, "attempt" | "declaredArtifactPaths"> & {
  attempt: VerificationExecution;
  projectReview?: boolean;
};

export async function runPreparedVerification(options: VerificationOptions, prepared: PreparedVerification): Promise<OutcomeVerificationResult> {
  const { prompt, truncatedArtifacts } = prepared;
  const promptPath = buildPromptPath(options.attempt);
  const responsePath = buildResponsePath(options.attempt);
  await mkdir(buildVerifierOutputDir(options.attempt), { recursive: true });
  await mkdir(dirname(promptPath), { recursive: true });
  await writeFile(promptPath, prompt, "utf8");
  const invocation = buildVerifierInvocation({
    prompt,
    attempt: options.attempt,
    node: options.node,
    workspacePath: options.workspacePath,
    contextPacketPath: options.contextPacketPath,
    contextManifestPath: options.contextManifestPath,
    contextManifest: options.contextManifest,
    outputDir: buildVerifierOutputDir(options.attempt),
    runId: options.runId,
    ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.runtimeDir ? { runtimeDir: options.runtimeDir } : {}),
    ...(options.supervisorPolicy ? { supervisorPolicy: options.supervisorPolicy } : {})
  });
  await writePromptDiagnostics({
    invocation,
    prompt,
    renderer: options.projectReview ? "runProjectReview" : "renderOutcomeVerificationPrompt",
    promptPath,
    metadata: {
      harness: options.harness.kind,
      ...(options.projectReview ? {} : { compiledId: options.node.compiled_id, authoredId: options.node.authored_id })
    }
  });

  const startedAt = nowMs(options.now);
  const metadataBase = {
    harness: options.harness.kind,
    ...(options.supervisorPolicy?.profile_name ? { profile_name: options.supervisorPolicy.profile_name } : {}),
    ...(options.supervisorPolicy?.model ?? options.node.effective_policy.model
      ? { model: options.supervisorPolicy?.model ?? options.node.effective_policy.model }
      : {}),
    duration_ms: 0,
    prompt_path: promptPath,
    response_path: responsePath,
    truncated_artifacts: truncatedArtifacts,
    workspace_diff_status: prepared.workspaceDiffStatus,
    decision_log_count: prepared.decisionLogCount
  };

  let attemptCount = 0;
  const elapsed = () => nowMs(options.now) - startedAt;
  // Share the original two-call timeout allowance across all local attempts.
  const windowMs = invocation.timeoutSec * 2_000 + retryDelaysMs[0];
  const remainingMs = () => windowMs - elapsed();
  const failure = (parseError: string, raw = "") => buildFailureClosedResult({
    parseError, raw, attemptCount,
    metadataBase: { ...metadataBase, duration_ms: elapsed() }
  });
  const canceled = () => {
    const result = failure("Verification was canceled.");
    result.verifier_metadata.canceled = true;
    return result;
  };
  const verify = async (): Promise<OutcomeVerificationResult> => {
    if (options.signal?.aborted) return canceled();
    const outputDir = join(invocation.outputDir, `call-${attemptCount + 1}`);
    await mkdir(outputDir, { recursive: true });
    if (invocation.rubric && invocation.rubric !== prompt) {
      await writeFile(join(outputDir, "prompt.md"), invocation.rubric, "utf8");
    }
    const timeoutSec = Math.min(invocation.timeoutSec, remainingMs() / 1000);
    if (timeoutSec <= 0) return failure("Verification time allowance expired.");
    attemptCount++;
    let harnessResult: Awaited<ReturnType<HarnessAdapter["run"]>>;
    try {
      harnessResult = await options.harness.run({ ...invocation, outputDir, timeoutSec });
    } catch (error) {
      if (options.signal?.aborted) return canceled();
      await writeFile(responsePath, "", "utf8");
      return failure(`Verifier harness failed to launch: ${error instanceof Error ? error.message : String(error)}`);
    }

    const raw = selectRawResponse(harnessResult);
    await writeFile(responsePath, raw, "utf8");
    if (options.signal?.aborted || harnessResult.status === "canceled") return canceled();
    const requests = normalizeAuthorityRequests(harnessResult.metadata?.authority_requests);
    if (requests.length) {
      const result = failure(requests[0]!.summary, raw);
      result.verifier_metadata.authority_requests = requests;
      return result;
    }
    if (harnessResult.status !== "passed") {
      const detail = selectHarnessFailureDetail(harnessResult);
      const result = failure([
        `Verifier harness exited with status "${harnessResult.status}" (exit ${harnessResult.exitCode}).`, detail
      ].filter(Boolean).join(" "), raw);
      const code = harnessResult.metadata?.failure_code;
      if (code === "harness_unavailable" || code === "harness_configuration_unsupported") {
        result.verifier_metadata.failure_code = "verifier_unavailable";
      }
      return result;
    }

    const intents = options.projectReview ? [options.graph.intent] : [options.node.intent, options.graph.intent];
    const requirements = new Set(intents.flatMap(intent => [
      intent.goal, ...(intent.acceptance_criteria ?? []), ...(intent.constraints ?? [])
    ]).filter((text): text is string => !!text));
    const parsed: OutcomeVerificationParseResult = parseOutcomeVerificationResponse(raw, requirements, prepared.priorWitnesses, prepared.acceptance);
    if (!parsed.ok) {
      // A schema retry can correct a missing witness or coverage row without repeating worker work.
      invocation.rubric = `${prompt}\n\nYour previous verdict was invalid. Correct this output error and assess the same evidence again.\n${parsed.error.slice(0, 512)}`;
      return failure(parsed.error, raw);
    }

    return {
      ...parsed.data,
      verifier_metadata: {
        ...metadataBase,
        duration_ms: elapsed(),
        attempt_count: attemptCount,
        parse_status: parsed.mode
      }
    };
  };

  let result = await verify();
  for (const delayMs of retryDelaysMs) {
    if (!shouldRetryVerifier(result) || remainingMs() <= delayMs) break;
    await options.onRetry?.({ attempt: attemptCount + 1, delay_ms: delayMs, summary: result.summary.slice(0, 512) });
    try {
      await delay(delayMs, undefined, { signal: options.signal });
    } catch (error) {
      if (!options.signal?.aborted) throw error;
      result = canceled();
      break;
    }
    if (remainingMs() <= 0) break;
    result = await verify();
  }
  await persistVerificationResult({ attempt: options.attempt, result, ...(options.projectReview ? {} : { node: options.node }) });
  return result;
}

function shouldRetryVerifier(result: OutcomeVerificationResult): boolean {
  const metadata = result.verifier_metadata;
  return metadata.failure_code === "verification_substrate_failure"
    && !metadata.authority_requests?.length && !metadata.canceled;
}
