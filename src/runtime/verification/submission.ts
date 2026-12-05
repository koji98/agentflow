import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { writeJson } from "../../artifacts/json.js";
import { resolveExecutionAgentPromptPath, resolveExecutionAgentResponsePath, resolveExecutionHumanDebugHarnessDirectory, resolveExecutionHumanDebugToolDirectory, resolveExecutionRuntimeCompletionPacketPath, resolveExecutionRuntimeVerifierPath } from "../../artifacts/paths.js";
import type { CompiledAgentNode } from "../../graph/compiled.js";
import type { RuntimeNodeAttempt } from "../attempts.js";
import type { RuntimeEventEnvelope } from "../events.js";
import { readExecutionMilestones } from "../completion/builder.js";
import type { CompletionPacket } from "../completion/types.js";
import type { ContextPacket } from "../context/packet.js";
import { computeHarnessInstructionProvenance } from "../context/provenance.js";
import { listRepoFiles } from "../context/repo_files.js";
import { globPatternToRegExp, splitQualifiedPath } from "../context/common.js";
import type { RuntimeSession } from "../session.js";
import { operationScope, pendingOperations } from "../tools/operations.js";
import { readOperatorObservations } from "../observations/index.js";
import { fingerprintFile, fingerprintWorkspace } from "../workspace/fingerprint.js";
import { snapshotWorkspaceForNode } from "../workspace/node-snapshot.js";
import type { NodeWorkspaceChangeArtifacts } from "../workspace/types.js";
import { readDecisionLogEntries, type PreparedVerification } from "./verifier.js";
import type { OutcomeVerificationResult } from "./types.js";

export interface SubmittedWorker {
  run_id: string;
  execution_id: string;
  execution_dir: string;
  compiled_id: string;
  iteration_index?: number;
  workspace: string;
  tree?: string;
  context: { packet_path: string; manifest_path: string; provenance_path: string };
  artifacts: Record<string, string>;
  changes: NodeWorkspaceChangeArtifacts;
  prepared: PreparedVerification;
  worker_result: unknown;
  worker_metadata?: Record<string, unknown>;
}

export interface WorkerSubmission {
  worker: SubmittedWorker;
  workspace_sha256: string;
  artifact_fingerprints: Record<string, string>;
  sha256: string;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function receiptPath(dir: string): string {
  return join(dir, "runtime", "submission.json");
}

export async function captureSubmissionInputs(session: RuntimeSession, node: CompiledAgentNode, worker: Omit<SubmittedWorker, "prepared">) {
  const packet: ContextPacket = JSON.parse(await readFile(worker.context.packet_path, "utf8"));
  const repoAliases = new Set([node.repo, ...node.context.flatMap(item =>
    "from" in item && (item.from === "workspace_file" || item.from === "workspace_glob") ? [splitQualifiedPath(item.path, node.repo).repo_alias] : []
  )]);
  const repoWorkspaces = Object.fromEntries(Object.entries(session.manifest.repo_workspaces).map(([alias, binding]) =>
    [alias, alias === node.repo ? worker.workspace : binding.workspace_path]));
  const instructions = await computeHarnessInstructionProvenance({ node, repo_workspaces: repoWorkspaces });
  const workspaces = await Promise.all([...repoAliases].sort().map(async alias => {
    return [alias, await fingerprintWorkspace(repoWorkspaces[alias]!, session.run_root)] as const;
  }));
  const logs = resolveExecutionHumanDebugHarnessDirectory(worker.execution_dir);
  const toolDir = resolveExecutionHumanDebugToolDirectory(worker.execution_dir);
  const receiptFiles = await readdir(toolDir).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const paths = new Set([
    join(logs, "stdout.log"), join(logs, "stderr.log"),
    ...receiptFiles.filter(name => name === "index.jsonl" || /^\d+-(input|output)\.json$/u.test(name)).map(name => join(toolDir, name)),
    ...Object.values(worker.artifacts), ...Object.values(worker.context),
    worker.changes.diff_patch_path, worker.changes.changed_files_path, worker.changes.status_path,
    resolveExecutionAgentPromptPath(worker.execution_dir), resolveExecutionAgentResponsePath(worker.execution_dir), resolveExecutionRuntimeCompletionPacketPath(worker.execution_dir),
    ...packet.materials.flatMap(item => [item.pointer_path, ...(item.glob_files ?? []).map(file => file.resolved_path)]),
    ...node.skills.map(skill => skill.path), ...node.tools.flatMap(tool => tool.operation_status_path ? [tool.executable_path, tool.operation_status_path] : [tool.executable_path])
  ]);
  const globInputs = [];
  const repoFiles = new Map<string, string[]>();
  for (const material of packet.materials) {
    if (!material.glob_pattern || !("from" in material.source) || material.source.from !== "workspace_glob") continue;
    const alias = splitQualifiedPath(material.source.path, node.repo).repo_alias;
    const root = repoWorkspaces[alias]!;
    const files = await listRepoFiles(root, repoFiles, material.explicit_ignored_root_opt_in ? {
      include_ignored_root: material.explicit_ignored_root_opt_in
    } : {});
    const matcher = globPatternToRegExp(material.glob_pattern);
    const matches = files.filter(path => matcher.test(path));
    globInputs.push([material.key, matches]);
    for (const path of matches.slice(0, material.glob_limit)) paths.add(join(root, path));
  }
  const files = new Map<string, string>();
  const ordered = [...paths].sort();
  for (let i = 0; i < ordered.length; i += 16) {
    const batch = await Promise.all(ordered.slice(i, i + 16).map(async path => [path, await fingerprintFile(path, true)] as const));
    for (const [path, hash] of batch) files.set(path, hash);
  }
  const artifacts = Object.fromEntries(Object.entries(worker.artifacts).map(([name, path]) => [name, files.get(path)!]));
  const recovery = session.supervisor.active_recovery_envelopes[node.compiled_id];
  const observations = await readOperatorObservations(session.run_root);
  const milestones = await readExecutionMilestones(session.run_root, worker.execution_id);
  const decisions = await readDecisionLogEntries({ runtimeDir: join(session.run_root, "runtime"), executionId: worker.execution_id });
  const witnesses = session.attempts.repair_witnesses.get(node.compiled_id);
  const operations = await pendingOperations(join(session.run_root, "runtime"), operationScope(session.run_id, node.compiled_id, worker.iteration_index), node.tools);
  const sources = new Set([...node.deps, ...node.context.flatMap(item => "ref" in item ? session.graph.authored_to_compiled[item.node] ?? [] : [])]);
  const prerequisites = [...sources].sort().map(id => [id, session.latest_execution_by_compiled_id.get(id)?.execution_id]);
  const sha256 = digest([session.graph, workspaces, [...files], prerequisites, recovery ?? null, observations, milestones, decisions, witnesses, operations, instructions, globInputs]);
  return { sha256, artifact_fingerprints: artifacts, workspace_sha256: workspaces.find(([alias]) => alias === node.repo)![1] };
}

export async function captureWorkerInputs(session: RuntimeSession, node: CompiledAgentNode, worker: Omit<SubmittedWorker, "prepared">) {
  const binding = session.manifest.repo_workspaces[node.repo]!;
  const inputs = await captureSubmissionInputs(session, node, worker);
  if (worker.workspace !== binding.workspace_path) return { worker, inputs };
  const snapshot = await snapshotWorkspaceForNode(worker.workspace, session.run_root);
  if (snapshot.capture_error) throw new Error(snapshot.capture_error);
  return { worker: { ...worker, tree: snapshot.tree_sha }, inputs };
}

export function bindWorkerSubmission(worker: SubmittedWorker, inputs: Awaited<ReturnType<typeof captureSubmissionInputs>>): WorkerSubmission {
  return { worker, workspace_sha256: inputs.workspace_sha256, artifact_fingerprints: inputs.artifact_fingerprints, sha256: digest([worker, inputs.sha256, inputs.artifact_fingerprints]) };
}

export async function submissionMatches(session: RuntimeSession, node: CompiledAgentNode, submission: WorkerSubmission): Promise<boolean> {
  const inputs = await captureSubmissionInputs(session, node, submission.worker);
  const current = bindWorkerSubmission(submission.worker, inputs);
  return current.sha256 === submission.sha256 && current.workspace_sha256 === submission.workspace_sha256 &&
    digest(current.artifact_fingerprints) === digest(submission.artifact_fingerprints);
}

export async function readMatchingSubmission(session: RuntimeSession, node: CompiledAgentNode, previous: RuntimeNodeAttempt, workspace: string, events: RuntimeEventEnvelope[]) {
  try {
    const saved: WorkerSubmission = JSON.parse(await readFile(receiptPath(previous.execution_dir), "utf8"));
    const worker = saved.worker;
    const withinRun = relative(session.run_root, worker.execution_dir);
    const committed = events.some(event => event.type === "worker.submitted" && event.run_id === session.run_id &&
      event.compiled_id === node.compiled_id && event.execution_id === previous.execution_id &&
      event.iteration_index === previous.iteration_index && event.repeat_scope_id === previous.repeat_scope_id &&
      (event.payload as { submission_sha256?: unknown } | null)?.submission_sha256 === saved.sha256);
    if (!committed || worker.run_id !== session.run_id || worker.compiled_id !== node.compiled_id || worker.workspace !== workspace ||
        worker.iteration_index !== previous.iteration_index ||
        (!withinRun || withinRun.startsWith("..") || isAbsolute(withinRun)) ||
        session.supervisor.operator_guidance?.compiled_id === node.compiled_id) return undefined;
    // Each verification-only attempt copies the receipt while preserving the original worker's identity.
    const origin: WorkerSubmission = JSON.parse(await readFile(receiptPath(worker.execution_dir), "utf8"));
    if (origin.sha256 !== saved.sha256 || !await submissionMatches(session, node, saved)) return undefined;
    const packet: CompletionPacket = JSON.parse(await readFile(resolveExecutionRuntimeCompletionPacketPath(worker.execution_dir), "utf8"));
    if (packet.execution_id !== worker.execution_id || packet.compiled_id !== node.compiled_id || !packet.ready_for_verification) return undefined;
    const completed = [...events].reverse().find(event => event.type === "verification.completed" && event.run_id === session.run_id &&
      event.compiled_id === node.compiled_id && event.execution_id === previous.execution_id);
    const verdictDigest = (completed?.payload as { verdict_sha256?: unknown } | null)?.verdict_sha256;
    return { submission: saved, packet, verdict: await readSettledVerdict(previous.execution_dir, saved.sha256, verdictDigest) };
  } catch {
    return undefined;
  }
}

export function writeSubmission(dir: string, submission: WorkerSubmission) {
  return writeJson(receiptPath(dir), submission);
}

export function settledVerdictDigest(submissionSha: string, result: OutcomeVerificationResult): string {
  return digest([submissionSha, result]);
}

async function readSettledVerdict(dir: string, submissionSha: string, expected: unknown): Promise<OutcomeVerificationResult | undefined> {
  if (typeof expected !== "string") return undefined;
  try {
    const result: OutcomeVerificationResult = JSON.parse(await readFile(resolveExecutionRuntimeVerifierPath(dir), "utf8"));
    if (settledVerdictDigest(submissionSha, result) === expected) return result;
  } catch {
    // A missing or incomplete verifier file requires fresh verification of the original submission.
  }
  return undefined;
}
