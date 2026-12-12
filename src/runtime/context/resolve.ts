import type { InterruptedAttempt } from "../interrupted_attempt.js";
import { collectRepairWitnesses } from "../verification/witnesses.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { resolveSubpathWithinRoot } from "../../path_rules.js";
import {
  resolveExecutionAgentContextPath,
  resolveExecutionAgentRecoveryBriefPath,
  resolveExecutionHumanDebugDirectory,
  resolveExecutionRuntimeContextPath
} from "../../artifacts/paths.js";
import type { ContextItem } from "../../graph/authored.js";
import type { CompiledExecutableNode, CompiledGraph } from "../../graph/compiled.js";
import type { AttemptRegistry, AttemptSelector, RuntimeNodeAttempt } from "../attempts.js";
import { listAttemptsForCompiledNode, selectAttempt } from "../attempts.js";
import type {
  ContextInputProvenance,
  ContextPacket,
  ContextPacketGlobFile,
  ContextPacketMaterializedItem,
  ContextPacketOmittedItem,
  ContextPacketSource,
  RuntimeSupervisorContextRepairContext,
  ContextProvenance,
  ContextPriorityBucket,
  PluginFileContextProvenance,
  WorkspaceFileContextProvenance,
  WorkspaceGlobContextProvenance
} from "./packet.js";
import { renderContextManifest } from "./manifest.js";
import {
  aggregateDigest,
  createDigest
} from "./digests.js";
import {
  createContextDiscoveryCache,
  computeHarnessInstructionProvenance,
  type ContextDiscoveryCache
} from "./provenance.js";
import { RuntimeFailureError } from "../failure.js";
import { changedArtifact } from "../workspace/fingerprint.js";
import { renderAttemptEvidenceMarkdown } from "../attempt_evidence.js";
import {
  globPatternToRegExp,
  normalizeRelativePath,
  splitQualifiedPath
} from "./common.js";
import {
  defaultContextIgnoredRoots,
  listRepoFiles
} from "./repo_files.js";
import { buildRepeatHistory } from "./repeat_history.js";
import type { SupervisorRecoveryEnvelope } from "../../supervisor/types.js";

interface MaterializationAccumulator {
  materials: ContextPacketMaterializedItem[];
  omitted: ContextPacketOmittedItem[];
}

export interface ResolveContextOptions {
  compiled_graph: CompiledGraph;
  node: CompiledExecutableNode;
  execution_id: string;
  execution_dir: string;
  workspace_path: string;
  repo_workspaces: Record<string, string>;
  attempts: AttemptRegistry;
  recovery_envelope?: SupervisorRecoveryEnvelope;
  interrupted_attempt?: InterruptedAttempt;
  operator_guidance?: { decision_id: string; note: string };
}

async function writeRuntimeContextFile(
  destinationPath: string,
  text: string
): Promise<Pick<ContextPacketMaterializedItem, "pointer_path" | "digest" | "size_bytes">> {
  await mkdir(dirname(destinationPath), { recursive: true });
  await writeFile(destinationPath, text, "utf8");
  const contents = Buffer.from(text, "utf8");
  return {
    pointer_path: destinationPath,
    digest: createDigest(contents),
    size_bytes: contents.byteLength
  };
}

function buildFilePointer(
  pointerPath: string,
  contents: Buffer
): Pick<ContextPacketMaterializedItem, "pointer_path" | "digest" | "size_bytes"> {
  return {
    pointer_path: pointerPath,
    digest: createDigest(contents),
    size_bytes: contents.byteLength
  };
}

type ArtifactContextItem = Extract<ContextItem, { ref: string }>;

function isArtifactContextItem(item: ContextItem): item is ArtifactContextItem {
  return "ref" in item;
}

function artifactReferenceKey(reference: {
  node: string;
  artifact: string;
  iteration?: unknown;
  attempt?: unknown;
}): string {
  return JSON.stringify({
    node: reference.node,
    artifact: reference.artifact,
    iteration: reference.iteration,
    attempt: reference.attempt
  });
}

function describeReservedArtifact(artifact: string): string | undefined {
  if (artifact === "agent_response") {
    return "Final response captured from the producer node.";
  }

  if (artifact === "verification_json") {
    return "Structured verification record captured from the producer node.";
  }

  if (artifact === "stdout") {
    return "Captured stdout log from the producer node.";
  }

  if (artifact === "stderr") {
    return "Captured stderr log from the producer node.";
  }

  return undefined;
}

function describeArtifactReference(
  graph: CompiledGraph,
  compiledIds: string[],
  reference: ArtifactContextItem
): string | undefined {
  const declaredDescription = compiledIds
    .map((compiledId) => graph.nodes.find((node) => node.compiled_id === compiledId))
    .map((node) => node?.declared_artifacts[reference.artifact]?.description)
    .find((description): description is string => typeof description === "string");

  return declaredDescription ?? describeReservedArtifact(reference.artifact);
}

function describeContextItem(item: ContextItem, index: number): string {
  const key = `context_${index + 1}`;

  if (isArtifactContextItem(item)) {
    return `${key} (artifact "${item.ref}")`;
  }

  if (item.from === "workspace_file") {
    return `${key} (workspace file "${item.path}")`;
  }

  if (item.from === "plugin_file") {
    return `${key} (plugin file "${item.path}")`;
  }

  return `${key} (workspace glob "${item.path}")`;
}

function explicitIgnoredRootOptIn(pattern: string): string | undefined {
  const normalized = normalizeRelativePath(pattern).replace(/^\/+/u, "");
  const [first] = normalized.split("/");
  return first && defaultContextIgnoredRoots.includes(first as (typeof defaultContextIgnoredRoots)[number])
    ? first
    : undefined;
}

function contextFailure(
  failureCode: "context_path_escape" | "graph_contract_gap" | "unresolved_context" | "context_contract_failure",
  message: string,
  details?: Record<string, unknown>
): RuntimeFailureError {
  return new RuntimeFailureError(failureCode, message, details);
}

function resolveContextSubpathWithinRoot(root: string, subpath: string, label: string): string {
  try {
    return resolveSubpathWithinRoot(root, subpath, label);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw contextFailure("context_path_escape", message, { label, subpath });
  }
}

function appendPointerItem(
  accumulator: MaterializationAccumulator,
  item: ContextPacketMaterializedItem
): void {
  accumulator.materials.push(item);
}

function priorityMetadata(options: {
  bucket: ContextPriorityBucket;
  reason: string;
  sourceAuthoredOrder?: number;
  broadReference?: boolean;
}): Pick<ContextPacketMaterializedItem, "priority_bucket" | "priority_reason" | "source_authored_order" | "is_broad_reference"> {
  return {
    priority_bucket: options.bucket,
    priority_reason: options.reason,
    ...(options.sourceAuthoredOrder !== undefined ? { source_authored_order: options.sourceAuthoredOrder } : {}),
    ...(options.broadReference !== undefined ? { is_broad_reference: options.broadReference } : {})
  };
}

function applyPriorityRanks(materials: ContextPacketMaterializedItem[]): ContextPacketMaterializedItem[] {
  const counts = new Map<ContextPriorityBucket, number>();
  return materials.map((item) => {
    const bucket = item.priority_bucket ?? "task_context";
    const rank = counts.get(bucket) ?? 0;
    counts.set(bucket, rank + 1);
    return {
      ...item,
      priority_bucket: bucket,
      priority_rank: item.priority_rank ?? rank
    };
  });
}

function materializedFileCount(item: ContextPacketMaterializedItem): number {
  return item.glob_files?.length ?? 1;
}

function safeContextFileSegment(value: string): string {
  const sanitized = value
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "context";
  if (sanitized.length <= 80) {
    return sanitized;
  }
  const hash = createDigest(Buffer.from(value)).slice(0, 12);
  const prefix = sanitized.slice(0, 64).replace(/_+$/g, "") || "context";
  return `${prefix}_${hash}`;
}

function artifactPriorityBucket(reference: ArtifactContextItem): ContextPriorityBucket {
  const text = `${reference.what} ${reference.why}`;
  return /\b(current|repair|target|selected|immediate)\b/iu.test(text)
    ? "current_work"
    : "task_context";
}

async function materializeRepeatHistoryContext(
  options: ResolveContextOptions,
  accumulator: MaterializationAccumulator
): Promise<void> {
  const history = await buildRepeatHistory({
    compiled_graph: options.compiled_graph,
    node: options.node,
    execution_id: options.execution_id,
    attempts: options.attempts
  });

  if (!history) {
    return;
  }

  if ("reason" in history) {
    accumulator.omitted.push({
      key: history.source.name,
      source: history.source,
      description: history.description,
      reason: history.reason,
      if_available: true
    });
    return;
  }

  const pointer = await writeRuntimeContextFile(
    join(
      options.execution_dir,
      "context",
      "runtime",
      history.source.name,
      "repeat-history.md"
    ),
    history.text
  );

  appendPointerItem(
    accumulator,
    {
      key: history.source.name,
      source: history.source,
      description: history.description,
      ...pointer,
      ...priorityMetadata({
        bucket: "progress_state",
        reason: "Repeat history is runtime progress state for continuation."
      })
    }
  );
}

function renderSupervisorRecoveryEnvelope(envelope: SupervisorRecoveryEnvelope): string {
  const directive = envelope.retry_directive;
  const evidenceToRead = directive.evidence_to_read.filter(isAgentFacingEvidencePath);
  const materialDelta = envelope.runtime_overlay?.material_delta ?? [];
  const whatChanged = materialDelta.length > 0
    ? materialDelta.map((delta) => `- ${delta.summary}`)
    : envelope.resume_decision.evidence.length > 0
      ? envelope.resume_decision.evidence.map((item) => `- ${item}`)
      : ["- Supervisor selected a recovery boundary from the prior failure evidence."];
  const preserve = [...new Set([...envelope.preserve_progress, ...envelope.resume_decision.reuse])];
  const discard = [...new Set([...envelope.resume_decision.discard, ...directive.must_not_do, ...envelope.do_not_redo])];
  const validation = [...new Set([...directive.validation_focus, ...envelope.resume_decision.validation_gate])];
  return [
    "# Supervisor Recovery Case",
    "",
    "This is a retry. The original task contract is unchanged.",
    "The original goal, acceptance criteria, constraints, repo authority, sandbox, and declared artifacts are unchanged.",
    "",
    "## Prior Failure",
    directive.summary,
    "",
    "## What Changed",
    ...whatChanged,
    "",
    "## Required Next Action",
    envelope.required_next_action,
    ...(directive.repair_advice ? ["", "## Investigator advice (optional)", directive.repair_advice] : []),
    "",
    "## Read First",
    ...(evidenceToRead.length > 0
      ? evidenceToRead.map((item) => `- ${item}`)
      : ["- Use the current context pointers, prior declared artifacts, and artifact status."]),
    "",
    "## Preserve Progress",
    ...(preserve.length > 0
      ? preserve.map((item) => `- ${item}`)
      : ["- Preserve in-scope prior progress unless recovery evidence says it is unsafe."]),
    "",
    "## Discard / Do Not Redo",
    ...(discard.length > 0
      ? discard.map((item) => `- ${item}`)
      : ["- Do not repeat the failed tactic without new evidence."]),
    "",
    "## Validation Before Completion",
    ...(validation.length > 0
      ? validation.map((item) => `- ${item}`)
      : ["- Re-run the validation named by the original task when feasible."]),
    "",
    ...renderAttemptEvidenceMarkdown(envelope.prior_attempt_evidence),
    "",
    "## Audit Metadata",
    `- Classification: \`${envelope.classification}\``,
    `- Resume point: \`${envelope.resume_point}\``,
    `- Restart boundary: \`${envelope.resume_decision.restart_boundary}\``,
    `- Workspace decision: \`${envelope.workspace_decision}\``,
    `- Resume reason: \`${envelope.resume_decision.reason_code}\``,
    `- Repeated matching symptom count: \`${envelope.repeated_fingerprint_count}\``
  ].join("\n");
}

function isAgentFacingEvidencePath(value: string): boolean {
  if (value.trim().length === 0) {
    return false;
  }
  return !/(^|[/\\])(human-debug|runtime)([/\\]|$)/u.test(value)
    && !/(^|[/\\])agent[/\\](prompt|context|attempt-memory|supervisor-recovery|response)\.md$/u.test(value)
    && !/(^|[/\\])(case-file|recovery-plan|recovery-envelope)\.json$/u.test(value);
}

async function materializeSupervisorRecoveryEnvelopeContext(
  options: ResolveContextOptions,
  accumulator: MaterializationAccumulator
): Promise<void> {
  const envelope = options.recovery_envelope;

  if (!envelope) {
    return;
  }

  const source: ContextPacketSource = {
    name: "supervisor_recovery_envelope",
    from: "runtime_supervisor_recovery",
    prior_execution_id: envelope.prior_execution_id,
    classification: envelope.classification,
    failure_fingerprint: envelope.failure_fingerprint,
    repeated_fingerprint_count: envelope.repeated_fingerprint_count,
    resume_point: envelope.resume_point,
    restart_boundary: envelope.resume_decision.restart_boundary,
    workspace_decision: envelope.workspace_decision,
    reason_code: envelope.resume_decision.reason_code,
    recovery_plan_path: envelope.recovery_plan_path,
    case_file_path: envelope.case_file_path
  };
  const description = "Supervisor recovery envelope, merged evidence, and retry directive for this retry attempt.";

  const pointer = await writeRuntimeContextFile(
    resolveExecutionAgentRecoveryBriefPath(options.execution_dir),
    renderSupervisorRecoveryEnvelope(envelope)
  );

  appendPointerItem(
    accumulator,
    {
      key: source.name,
      source,
      description,
      ...pointer,
      ...priorityMetadata({
        bucket: "read_first",
        reason: "Supervisor recovery guidance explains why this retry exists and what to do first."
      })
    }
  );
}

async function materializeSupervisorContextRepair(
  options: ResolveContextOptions,
  accumulator: MaterializationAccumulator
): Promise<boolean> {
  const patch = options.recovery_envelope?.runtime_overlay?.context_repair;

  if (!patch) {
    return false;
  }

  for (const [index, material] of patch.materials.entries()) {
    const source: RuntimeSupervisorContextRepairContext = {
      name: "supervisor_context_repair",
      from: "runtime_supervisor_context_repair",
      patch_id: patch.patch_id,
      strategy: patch.strategy,
      reason: patch.reason
    };

    const pointer = await writeRuntimeContextFile(
      join(
        options.execution_dir,
        "context",
        "runtime",
        material.key,
        `${index + 1}-context-repair.md`
      ),
      material.text
    );

    appendPointerItem(
      accumulator,
      {
        key: material.key,
        source,
        description: material.title,
        ...pointer,
        ...priorityMetadata({
          bucket: "read_first",
          reason: "Supervisor context repair replaces missing or misleading authored context for this retry."
        })
      }
    );
  }

  for (const [index, item] of (options.node.context ?? []).entries()) {
    accumulator.omitted.push({
      key: item.name || `context_${index + 1}`,
      source: item,
      reason: "Authored context item was replaced by a supervisor context repair overlay.",
      if_available: true
    });
  }

  for (const omitted of patch.omitted) {
    const source: RuntimeSupervisorContextRepairContext = {
      name: "supervisor_context_repair",
      from: "runtime_supervisor_context_repair",
      patch_id: patch.patch_id,
      strategy: patch.strategy,
      reason: patch.reason
    };
    accumulator.omitted.push({
      key: omitted.key,
      source,
      ...(omitted.source_name ? { description: omitted.source_name } : {}),
      reason: omitted.reason,
      if_available: true
    });
  }

  return true;
}

interface SelectAttemptsContext {
  consumer_node: CompiledExecutableNode;
  consumer_execution_id: string;
}

function resolveConsumerIteration(
  registry: AttemptRegistry,
  context: SelectAttemptsContext
): number | undefined {
  const active = registry.active_by_execution_id.get(context.consumer_execution_id);

  if (active?.iteration_index !== undefined) {
    return active.iteration_index;
  }

  const consumerAttempts = listAttemptsForCompiledNode(registry, context.consumer_node.compiled_id);
  const matched = consumerAttempts.find(
    (attempt) => attempt.execution_id === context.consumer_execution_id
  );

  return matched?.iteration_index;
}

function selectAttemptsForReference(
  registry: AttemptRegistry,
  graph: CompiledGraph,
  compiledIds: string[],
  reference: ArtifactContextItem,
  context: SelectAttemptsContext
): RuntimeNodeAttempt[] {
  const attempts = compiledIds.flatMap((compiledId) => listAttemptsForCompiledNode(registry, compiledId));

  if (attempts.length === 0) {
    return [];
  }

  const iterationSelector = reference.iteration as AttemptSelector | undefined;
  const attemptSelector = (reference.attempt ?? "latest") as AttemptSelector;

  const filteredByIteration =
    iterationSelector === undefined
      ? attempts
      : typeof iterationSelector === "number"
        ? attempts.filter((attempt) => attempt.iteration_index === iterationSelector)
        : iterationSelector === "previous"
          ? (() => {
              const consumerIteration = resolveConsumerIteration(registry, context);

              if (consumerIteration === undefined || consumerIteration <= 1) {
                return [];
              }

              return attempts.filter((attempt) => attempt.iteration_index === consumerIteration - 1);
            })()
          : (() => {
              const repeatScopeId = compiledIds
                .map((compiledId) => graph.nodes.find((node) => node.compiled_id === compiledId)?.repeat_scope_id)
                .find((scopeId): scopeId is string => scopeId !== undefined);
              const repeatScope =
                repeatScopeId === undefined
                  ? undefined
                  : graph.scopes.find(
                      (scope) => scope.kind === "repeat" && scope.scope_id === repeatScopeId
                    );
              const repeatSelectorAttempts =
                repeatScope?.kind === "repeat"
                  ? listAttemptsForCompiledNode(registry, repeatScope.until_compiled_id).filter(
                      (attempt) => attempt.iteration_index !== undefined
                    )
                  : [];
              const selectorAttempts =
                repeatSelectorAttempts.length > 0
                  ? repeatSelectorAttempts
                  : attempts.filter((attempt) => attempt.iteration_index !== undefined);
              const candidate = selectAttempt(selectorAttempts, iterationSelector);

              return candidate ? attempts.filter((attempt) => attempt.iteration_index === candidate.iteration_index) : [];
            })();

  const selected = selectAttempt(filteredByIteration, attemptSelector);
  return selected ? [selected] : [];
}

async function materializeWorkspaceFileContext(
  item: Extract<ContextItem, { from: "workspace_file" }>,
  index: number,
  options: ResolveContextOptions,
  cache: ContextDiscoveryCache,
  accumulator: MaterializationAccumulator,
  contextProvenance: ContextInputProvenance[]
): Promise<void> {
  const descriptor = describeContextItem(item, index);
  const key = item.name;
  const { repo_alias, repo_relative_path } = splitQualifiedPath(item.path, options.node.repo);
  const repoRoot = options.repo_workspaces[repo_alias];

  if (!repoRoot) {
    throw contextFailure("graph_contract_gap", `Unknown repo alias "${repo_alias}" while resolving ${descriptor}.`, {
      repo_alias,
      descriptor
    });
  }

  const normalizedPath = normalizeRelativePath(repo_relative_path);
  const sourcePath = resolveContextSubpathWithinRoot(
    repoRoot,
    repo_relative_path,
    `Context path "${item.path}"`
  );

  let contents: Buffer;

  try {
    contents = await readFile(sourcePath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw contextFailure("unresolved_context", `Requested context workspace file "${item.path}" was not found at execution time.`, {
        key,
        path: item.path
      });
    }

    throw error;
  }

  const pointer = buildFilePointer(sourcePath, contents);
  appendPointerItem(
    accumulator,
    {
      key,
      source: item,
      description: `${item.what} Why: ${item.why}`,
      ...pointer,
      ...priorityMetadata({
        bucket: "task_context",
        reason: "Authored workspace file context for this task.",
        sourceAuthoredOrder: index
      }),
      binding: {
        kind: "live_workspace_input",
        requested_path: normalizedPath,
        resolved_path: sourcePath
      }
    }
  );

  const digest = pointer.digest!;
  cache.file_digests.set(sourcePath, digest);
  contextProvenance.push({
    from: "workspace_file",
    key,
    repo_alias,
    path: normalizedPath,
    resolved_path: sourcePath,
    digest
  } satisfies WorkspaceFileContextProvenance);
}

function renderWorkspaceGlobIndex(options: {
  key: string;
  pattern: string;
  matchCount: number;
  includedCount: number;
  omittedCount: number;
  limit?: number;
  ignoredRootsSkipped: readonly string[];
  ignoredRootOptIn?: string;
  files: Array<{
    path: string;
    resolved_path: string;
    digest: string;
    size_bytes: number;
  }>;
}): string {
  const lines = [
    `# Context Glob: ${options.key}`,
    "",
    `Pattern: \`${options.pattern}\``,
    `Matches found: ${options.matchCount}`,
    `Matches included: ${options.includedCount}`,
    `Limit: ${options.limit ?? "none"}`,
    `Ignored roots skipped: ${options.ignoredRootsSkipped.map((root) => `\`${root}\``).join(", ") || "none"}`,
    `Explicit ignored-root opt-in: ${options.ignoredRootOptIn ? `\`${options.ignoredRootOptIn}\`` : "none"}`,
    "",
    "Use this as a reference set. Search or open files from this list when they are relevant to the task.",
    ""
  ];

  if (options.omittedCount > 0) {
    lines.push(
      `This set was limited from ${options.matchCount} matches to ${options.includedCount} included files. If the needed file is not listed, use targeted workspace search inside the same pattern/scope before broad repository search.`,
      ""
    );
  }

  lines.push("| # | File | Size | Digest |");
  lines.push("| --- | --- | ---: | --- |");
  for (const [index, file] of options.files.entries()) {
    lines.push(`| ${index + 1} | \`${file.path}\` | ${file.size_bytes} | \`${file.digest}\` |`);
  }

  return `${lines.join("\n")}\n`;
}

async function materializeWorkspaceGlobContext(
  item: Extract<ContextItem, { from: "workspace_glob" }>,
  index: number,
  options: ResolveContextOptions,
  cache: ContextDiscoveryCache,
  accumulator: MaterializationAccumulator,
  contextProvenance: ContextInputProvenance[]
): Promise<void> {
  const descriptor = describeContextItem(item, index);
  const key = item.name;
  const { repo_alias, repo_relative_path } = splitQualifiedPath(item.path, options.node.repo);
  const repoRoot = options.repo_workspaces[repo_alias];

  if (!repoRoot) {
    throw contextFailure("graph_contract_gap", `Unknown repo alias "${repo_alias}" while resolving ${descriptor}.`, {
      repo_alias,
      descriptor
    });
  }

  const normalizedPattern = normalizeRelativePath(repo_relative_path);
  const matcher = globPatternToRegExp(normalizedPattern);
  const ignoredRootOptIn = explicitIgnoredRootOptIn(normalizedPattern);
  const repoFiles = await listRepoFiles(repoRoot, cache.repo_files, {
    ...(ignoredRootOptIn ? { include_ignored_root: ignoredRootOptIn } : {})
  });
  const allMatchedPaths = repoFiles.filter((filePath) => matcher.test(filePath));
  const matchedPaths = allMatchedPaths.slice(0, item.max_files ?? Number.MAX_SAFE_INTEGER);

  if (matchedPaths.length === 0) {
    throw contextFailure("unresolved_context", `Requested context workspace glob "${item.path}" matched no files after ignore filtering at execution time.`, {
      key,
      path: item.path
    });
  }

  const files: Array<WorkspaceGlobContextProvenance["files"][number] & { size_bytes: number }> = [];
  const globFiles: ContextPacketGlobFile[] = [];

  for (const relativePath of matchedPaths) {
    const sourcePath = resolveContextSubpathWithinRoot(
      repoRoot,
      relativePath,
      `Glob match "${relativePath}" from "${item.path}"`
    );
    const contents = await readFile(sourcePath);
    const digest = createDigest(contents);
    cache.file_digests.set(sourcePath, digest);
    const sizeBytes = contents.byteLength;
    files.push({
      path: relativePath,
      resolved_path: sourcePath,
      digest,
      size_bytes: sizeBytes
    });
    globFiles.push({
      path: relativePath,
      resolved_path: sourcePath,
      digest,
      size_bytes: sizeBytes
    });
  }

  const safeName = safeContextFileSegment(key);
  const limit = item.max_files;
  const omittedCount = Math.max(0, allMatchedPaths.length - matchedPaths.length);
  const ignoredRootsSkipped = defaultContextIgnoredRoots.filter((root) => root !== ignoredRootOptIn);
  const indexText = renderWorkspaceGlobIndex({
    key,
    pattern: normalizedPattern,
    matchCount: allMatchedPaths.length,
    includedCount: matchedPaths.length,
    omittedCount,
    ...(limit !== undefined ? { limit } : {}),
    ignoredRootsSkipped,
    ...(ignoredRootOptIn ? { ignoredRootOptIn } : {}),
    files
  });
  const pointer = await writeRuntimeContextFile(
    join(
      options.execution_dir,
      "context",
      "runtime",
      "globs",
      `${safeName}.md`
    ),
    indexText
  );

  appendPointerItem(
    accumulator,
    {
      key,
      source: item,
      description: `${item.what} Why: ${item.why}`,
      ...pointer,
      ...priorityMetadata({
        bucket: "reference_set",
        reason: "Authored workspace glob context; use as a selective search/open index.",
        sourceAuthoredOrder: index,
        broadReference: true
      }),
      glob_pattern: normalizedPattern,
      match_count: allMatchedPaths.length,
      included_count: matchedPaths.length,
      omitted_count: omittedCount,
      ...(limit !== undefined ? { glob_limit: limit } : {}),
      ignored_roots_skipped: ignoredRootsSkipped,
      ...(ignoredRootOptIn ? { explicit_ignored_root_opt_in: ignoredRootOptIn } : {}),
      glob_files: globFiles
    }
  );

  contextProvenance.push({
    from: "workspace_glob",
    key,
    repo_alias,
    pattern: normalizedPattern,
    files,
    digest: aggregateDigest(files)
  } satisfies WorkspaceGlobContextProvenance);
}

async function materializePluginFileContext(
  item: Extract<ContextItem, { from: "plugin_file" }>,
  index: number,
  accumulator: MaterializationAccumulator,
  contextProvenance: ContextInputProvenance[]
): Promise<void> {
  const descriptor = describeContextItem(item, index);
  const key = item.name;

  let contents: Buffer;

  try {
    contents = await readFile(item.path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      throw contextFailure("unresolved_context", `Requested ${descriptor} was not found at execution time.`, {
        key,
        path: item.path
      });
    }

    throw error;
  }

  const pointer = buildFilePointer(item.path, contents);
  appendPointerItem(
    accumulator,
    {
      key,
      source: item,
      description: `${item.what} Why: ${item.why}`,
      ...pointer,
      ...priorityMetadata({
        bucket: "task_context",
        reason: "Authored plugin file context for this task.",
        sourceAuthoredOrder: index
      })
    }
  );

  contextProvenance.push({
    from: "plugin_file",
    key,
    path: item.path,
    digest: pointer.digest!
  } satisfies PluginFileContextProvenance);
}

async function materializeContextItem(
  item: ContextItem,
  index: number,
  options: ResolveContextOptions,
  cache: ContextDiscoveryCache,
  accumulator: MaterializationAccumulator,
  contextProvenance: ContextInputProvenance[]
): Promise<void> {
  if (isArtifactContextItem(item)) {
    await materializeArtifactContext(
      item,
      index,
      options,
      accumulator
    );
    return;
  }

  if (item.from === "workspace_file") {
    await materializeWorkspaceFileContext(
      item,
      index,
      options,
      cache,
      accumulator,
      contextProvenance
    );
    return;
  }

  if (item.from === "plugin_file") {
    await materializePluginFileContext(
      item,
      index,
      accumulator,
      contextProvenance
    );
    return;
  }

  await materializeWorkspaceGlobContext(
    item,
    index,
    options,
    cache,
    accumulator,
    contextProvenance
  );
}

async function materializeArtifactContext(
  reference: ArtifactContextItem,
  index: number,
  options: ResolveContextOptions,
  accumulator: MaterializationAccumulator,
  priorityOverride?: {
    bucket: ContextPriorityBucket;
    reason: string;
  }
): Promise<void> {
  const compiledIds = options.compiled_graph.authored_to_compiled[reference.node] ?? [];
  const description = describeArtifactReference(options.compiled_graph, compiledIds, reference);
  const supportDescription = `${reference.what} Why: ${reference.why}${description ? ` Producer artifact: ${description}` : ""}`;
  const attempts = selectAttemptsForReference(
    options.attempts,
    options.compiled_graph,
    compiledIds,
    reference,
    {
      consumer_node: options.node,
      consumer_execution_id: options.execution_id
    }
  );

  if (attempts.length === 0) {
    if (reference.if_available) {
      accumulator.omitted.push({
        key: reference.name,
        source: reference,
        description: supportDescription,
        reason: `No execution matched "${reference.node}".`,
        if_available: true
      });
      return;
    }

    throw contextFailure("unresolved_context", `No execution matched required context reference "${reference.node}".`, {
      node: reference.node,
      artifact: reference.artifact
    });
  }

  const selected = attempts[0];

  if (!selected) {
    throw contextFailure("unresolved_context", `No execution matched required context reference "${reference.node}".`, {
      node: reference.node,
      artifact: reference.artifact
    });
  }

  const sourcePath = selected.artifacts[reference.artifact];

  if (!sourcePath) {
    if (reference.if_available) {
      accumulator.omitted.push({
        key: reference.name,
        source: reference,
        description: supportDescription,
        reason: `Selected execution for "${reference.node}" did not produce the requested artifact.`,
        if_available: true
      });
      return;
    }

    throw contextFailure("unresolved_context", `Required context artifact is missing for "${reference.node}".`, {
      node: reference.node,
      artifact: reference.artifact
    });
  }

  if (selected.status === "passed" && await changedArtifact(selected, reference.artifact)) {
    throw contextFailure("unresolved_context", `Artifact "${reference.ref}" changed or disappeared after its producer passed.`, {
      node: reference.node,
      artifact: reference.artifact,
      execution_id: selected.execution_id
    });
  }
  const contents = await readFile(sourcePath);
  const key = reference.name;
  appendPointerItem(
    accumulator,
    {
      key,
      source: reference,
      description: supportDescription,
      ...buildFilePointer(sourcePath, contents),
      ...priorityMetadata({
        bucket: priorityOverride?.bucket ?? artifactPriorityBucket(reference),
        reason: priorityOverride?.reason ?? "Declared artifact context for this task.",
        ...(index >= 0 ? { sourceAuthoredOrder: index } : {})
      })
    }
  );
}

async function materializeCheckpointReviewContext(
  options: ResolveContextOptions,
  accumulator: MaterializationAccumulator
): Promise<void> {
  if (options.node.kind !== "checkpoint") {
    return;
  }

  const reviewFrom = options.node.review_from;
  const alreadyAuthored = (options.node.context ?? []).some(
    (item) => isArtifactContextItem(item) && artifactReferenceKey(item) === artifactReferenceKey(reviewFrom)
  );

  if (alreadyAuthored) {
    return;
  }

  await materializeArtifactContext(
    {
      ref: `${reviewFrom.node}.${reviewFrom.artifact}`,
      node: reviewFrom.node,
      artifact: reviewFrom.artifact,
      ...(reviewFrom.iteration !== undefined ? { iteration: reviewFrom.iteration } : {}),
      ...(reviewFrom.attempt !== undefined ? { attempt: reviewFrom.attempt } : {}),
      name: `checkpoint_review_${reviewFrom.artifact}`,
      what: "Artifact selected by this checkpoint's review_from reference.",
      why: "It is the required evidence the checkpoint operator reviews before deciding whether the repeat loop may proceed."
    },
    -1,
    options,
    accumulator,
    {
      bucket: "read_first",
      reason: "Checkpoint review artifact is the first evidence the operator must inspect."
    }
  );
}

export async function resolveExecutionContext(
  options: ResolveContextOptions
): Promise<{
  packet: ContextPacket;
  packet_path: string;
  manifest_path: string;
  provenance: ContextProvenance;
  provenance_path: string;
}> {
  const cache = createContextDiscoveryCache();
  const contextProvenance: ContextInputProvenance[] = [];
  const accumulator: MaterializationAccumulator = {
    materials: [],
    omitted: []
  };

  if (options.operator_guidance) {
    const { decision_id, note } = options.operator_guidance;
    appendPointerItem(accumulator, {
      key: "operator_guidance",
      source: { name: "operator_guidance", from: "runtime_operator_resume", decision_id },
      description: "Operator guidance for the resumed attempt within its existing graph contract.",
      ...await writeRuntimeContextFile(join(options.execution_dir, "agent", "operator-guidance.md"), note),
      ...priorityMetadata({ bucket: "read_first", reason: "The operator provided this note when resolving the authority pause." })
    });
  }

  await materializeSupervisorRecoveryEnvelopeContext(
    options,
    accumulator
  );

  const attempt = options.attempts.active_by_execution_id.get(options.execution_id);
  const local = attempt && collectRepairWitnesses(options.attempts, attempt);
  const symptom = options.recovery_envelope?.symptom_compiled_id;
  const downstream = symptom && symptom !== options.node.compiled_id ? options.attempts.repair_witnesses.get(symptom) : undefined;
  const downstreamCases = downstream && downstream.execution_id === options.recovery_envelope?.symptom_execution_id
    ? downstream.witnesses : undefined;
  if (local?.length || downstreamCases?.length) {
    const cases = { ...(local?.length ? { current_node: local } : {}), ...(downstreamCases ? { downstream_symptom: downstreamCases } : {}) };
    appendPointerItem(accumulator, {
      key: "repair_witnesses",
      source: { name: "repair_witnesses", from: "runtime_verification" },
      description: "Original failing examples from independent verification. Repair within this node's contract and authority.",
      ...await writeRuntimeContextFile(join(options.execution_dir, "agent", "repair-witnesses.json"), JSON.stringify(cases, null, 2)),
      ...priorityMetadata({ bucket: "read_first", reason: "Each original case will be checked again at the node where it failed." })
    });
  }

  const authoredContextReplaced = await materializeSupervisorContextRepair(
    options,
    accumulator
  );

  if (options.interrupted_attempt) {
    const handoff = options.interrupted_attempt;
    appendPointerItem(accumulator, {
      key: "interrupted_attempt",
      source: { name: "interrupted_attempt", from: "runtime_interrupted_attempt", execution_id: handoff.execution_id },
      description: "Evidence from the incomplete attempt, scoped to this node.",
      ...await writeRuntimeContextFile(join(options.execution_dir, "agent", "interrupted-attempt.md"), handoff.markdown),
      ...priorityMetadata({ bucket: "read_first", reason: handoff.summary })
    });
  }

  if (!authoredContextReplaced) {
    await materializeCheckpointReviewContext(
      options,
      accumulator
    );

    for (const [index, item] of (options.node.context ?? []).entries()) {
      await materializeContextItem(
        item,
        index,
        options,
        cache,
        accumulator,
        contextProvenance
      );
    }
  }

  await materializeRepeatHistoryContext(
    options,
    accumulator
  );

  const harness_instructions = await computeHarnessInstructionProvenance({
    node: options.node,
    repo_workspaces: options.repo_workspaces,
    cache
  });
  const provenance: ContextProvenance = {
    compiled_id: options.node.compiled_id,
    authored_id: options.node.authored_id,
    repo_alias: options.node.repo,
    workspace_context: contextProvenance,
    ...(harness_instructions ? { harness_instructions } : {})
  };

  const materials = applyPriorityRanks(accumulator.materials);
  const packet: ContextPacket = {
    execution_id: options.execution_id,
    compiled_id: options.node.compiled_id,
    authored_id: options.node.authored_id,
    repo_alias: options.node.repo,
    workspace_path: options.workspace_path,
    materials,
    omitted: accumulator.omitted,
    totals: {
      pointer_count: materials.length,
      file_count: materials.reduce((count, item) => count + materializedFileCount(item), 0)
    }
  };

  const packet_path = resolveExecutionRuntimeContextPath(options.execution_dir);
  const manifest_path = resolveExecutionAgentContextPath(options.execution_dir);
  const provenance_path = join(resolveExecutionHumanDebugDirectory(options.execution_dir), "context-provenance.json");
  await mkdir(dirname(packet_path), { recursive: true });
  await mkdir(dirname(manifest_path), { recursive: true });
  await mkdir(dirname(provenance_path), { recursive: true });
  await writeFile(packet_path, `${JSON.stringify(packet, null, 2)}\n`);
  await writeFile(manifest_path, renderContextManifest(packet));
  await writeFile(provenance_path, `${JSON.stringify(provenance, null, 2)}\n`);

  return {
    packet,
    packet_path,
    manifest_path,
    provenance,
    provenance_path
  };
}
