import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, appendFile, copyFile, lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import { resolveSubpathWithinRoot } from "../path_rules.js";
import type { ArtifactDefinition, AuthoredGraphDocument } from "../graph/authored.js";
import type { CompiledExecutableNode, CompiledGraph } from "../graph/compiled.js";
import type { GraphDiagnostic } from "../graph/schema.js";
import {
  type ExecutionDirectoryOptions,
  type NodeArtifactDirectoryOptions,
  resolveExecutionArtifactsDirectory,
  resolveExecutionHumanDebugHarnessDirectory,
  resolveExecutionRecordPath,
  resolveExecutionRuntimeResultPath,
  resolveNodeExecutionDirectory,
  resolveRunArtifactPaths
} from "./paths.js";
import type { RuntimeNodeAttempt } from "../runtime/attempts.js";
import type { RuntimeEventEnvelope } from "../runtime/events.js";
import type {
  ExecutionManifest,
  RuntimeStateSnapshot
} from "../runtime/session.js";
import { replaceJsonFile, serializeJson, writeJson } from "./json.js";
import type { RunRecord } from "./reader.js";
import type { RunOwnerRecord } from "./owner.js";
import type { SupervisorDecision, SupervisorInterventionRecord } from "../supervisor/types.js";

async function writeText(filePath: string, contents: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

async function prepareArtifactParent(root: string, destination: string): Promise<void> {
  let parent = root;
  if (!(await lstat(root)).isDirectory()) throw new Error(`Expected an artifact directory at ${root}.`);
  for (const part of relative(root, dirname(destination)).split(sep).filter(Boolean)) {
    parent = join(parent, part);
    try {
      await mkdir(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await lstat(parent)).isDirectory()) throw new Error(`Expected an artifact directory at ${parent}.`);
    }
  }
}

// Publish a regular file atomically. Replacing the directory entry leaves an
// existing link's target alone, including links back into a temporary checkout.
async function publishArtifactFile(
  root: string,
  destination: string,
  writeTemporary: (path: string) => Promise<void>
): Promise<void> {
  if (!relative(root, destination)) throw new Error("An artifact must name a file.");
  await prepareArtifactParent(root, destination);
  const temporary = join(dirname(destination), `.${randomUUID()}.tmp`);
  try {
    await writeTemporary(temporary);
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function copyArtifactFile(source: string, root: string, path: string): Promise<string> {
  const destination = resolveSubpathWithinRoot(root, path, "Artifact destination");
  await publishArtifactFile(root, destination, temporary => copyFile(source, temporary, constants.COPYFILE_EXCL));
  return destination;
}

export function writeAutomaticArtifact(destination: string, contents: string): Promise<void> {
  return publishArtifactFile(dirname(destination), destination, temporary => writeFile(temporary, contents, { flag: "wx" }));
}

function executionRuntimePaths(executionDir: string): {
  execution_json_path: string;
  stdout_log_path: string;
  stderr_log_path: string;
  result_path: string;
} {
  return {
    execution_json_path: resolveExecutionRecordPath(executionDir),
    stdout_log_path: join(resolveExecutionHumanDebugHarnessDirectory(executionDir), "stdout.log"),
    stderr_log_path: join(resolveExecutionHumanDebugHarnessDirectory(executionDir), "stderr.log"),
    result_path: resolveExecutionRuntimeResultPath(executionDir)
  };
}

export class ArtifactWriter {
  readonly run_root: string;
  readonly paths: ReturnType<typeof resolveRunArtifactPaths>;
  private pendingEvent = Promise.resolve();
  private readonly node_directory_options: Map<string, NodeArtifactDirectoryOptions>;

  constructor(runRoot: string, graph?: Pick<CompiledGraph, "nodes">) {
    this.run_root = runRoot;
    this.paths = resolveRunArtifactPaths(runRoot);
    this.node_directory_options = new Map(
      graph?.nodes.map((node, nodeIndex) => [
        node.compiled_id,
        {
          nodeIndex,
          nodeCount: graph.nodes.length,
          label: node.label ?? node.authored_id
        } satisfies NodeArtifactDirectoryOptions
      ]) ?? []
    );
  }

  async initializeRunArtifacts(options: {
    run_id: string;
    graph_path?: string;
    graph: CompiledGraph;
    authored_graph?: AuthoredGraphDocument;
    manifest: ExecutionManifest;
    compile_diagnostics: GraphDiagnostic[];
    state: RuntimeStateSnapshot;
  } & RunOwnerRecord): Promise<void> {
    await mkdir(this.run_root, { recursive: true });
    await mkdir(this.paths.workspaces_dir, { recursive: true });
    await mkdir(this.paths.workspace_changes_dir, { recursive: true });
    await mkdir(this.paths.nodes_dir, { recursive: true });

    await writeJson(this.paths.run_file, {
      run_id: options.run_id,
      graph_id: options.graph.graph_id,
      launch_profile: options.graph.launch.launch_profile,
      workspace_backend: options.graph.launch.workspace_backend,
      status: options.state.status,
      started_at: options.state.started_at,
      ...(options.state.ended_at ? { ended_at: options.state.ended_at } : {}),
      ...(options.graph_path ? { graph_path: options.graph_path } : {}),
      ...(options.owner_pid !== undefined ? { owner_pid: options.owner_pid } : {}),
      ...(options.owner_started_at ? { owner_started_at: options.owner_started_at } : {}),
      ...(options.owner_hostname ? { owner_hostname: options.owner_hostname } : {})
    });

    if (options.authored_graph) {
      await writeJson(this.paths.authored_graph_file, options.authored_graph);
    }

    await writeJson(this.paths.compiled_graph_file, options.graph);
    await writeJson(this.paths.execution_manifest_file, options.manifest);
    await writeJson(this.paths.compile_diagnostics_file, options.compile_diagnostics);
    await writeJson(this.paths.state_file, options.state);

    try {
      await access(this.paths.events_file);
    } catch {
      await writeText(this.paths.events_file, "");
    }

    await this.initializeSupervisorLedger();
  }

  persistEvent(event: RuntimeEventEnvelope, state: RuntimeStateSnapshot, record: RunRecord): Promise<void> {
    const eventLine = JSON.stringify(event) + "\n";
    const stateJson = serializeJson(state);
    const recordJson = serializeJson(record);
    this.pendingEvent = this.pendingEvent.then(async () => {
      await appendFile(this.paths.events_file, eventLine);
      await Promise.all([
        replaceJsonFile(this.paths.state_file, stateJson),
        replaceJsonFile(this.paths.run_file, recordJson)
      ]);
    });
    return this.pendingEvent;
  }

  // Commit the authority boundary before publishing any decision/intervention
  // that announces it. Keep it ordered with already queued event snapshots.
  persistAuthorityPause(state: RuntimeStateSnapshot): Promise<void> {
    const contents = serializeJson(state);
    this.pendingEvent = this.pendingEvent.then(() => replaceJsonFile(this.paths.state_file, contents));
    return this.pendingEvent;
  }

  async initializeSupervisorLedger(): Promise<void> {
    try {
      await access(this.paths.interventions_file);
    } catch {
      await writeText(this.paths.interventions_file, "");
    }
    try {
      await access(this.paths.runtime_log_file);
    } catch {
      await writeText(this.paths.runtime_log_file, "");
    }
    try {
      await access(this.paths.supervisor_timeline_file);
    } catch {
      await writeText(this.paths.supervisor_timeline_file, "");
    }
  }

  async appendSupervisorDecision(record: SupervisorDecision): Promise<void> {
    await mkdir(dirname(this.paths.supervisor_timeline_file), { recursive: true });
    await appendFile(this.paths.supervisor_timeline_file, `${JSON.stringify(record)}\n`);
  }

  async appendSupervisorIntervention(record: SupervisorInterventionRecord): Promise<void> {
    await mkdir(dirname(this.paths.interventions_file), { recursive: true });
    await appendFile(this.paths.interventions_file, `${JSON.stringify(record)}\n`);
  }

  async writeRunSummary(summary: string): Promise<void> {
    await writeText(this.paths.summary_file, summary);
  }

  getExecutionDirectory(
    compiledId: string,
    executionId: string,
    options: Pick<ExecutionDirectoryOptions, "attemptIndex" | "iterationIndex" | "iterationAttemptIndex"> = {}
  ): string {
    return resolveNodeExecutionDirectory(
      this.run_root,
      compiledId,
      executionId,
      {
        ...this.node_directory_options.get(compiledId),
        ...options
      }
    );
  }

  async writeExecutionStart(
    attempt: RuntimeNodeAttempt,
    context?: {
      packet_path: string;
      manifest_path: string;
      provenance_path?: string;
    }
  ): Promise<{
    execution_json_path: string;
    stdout_log_path: string;
    stderr_log_path: string;
    result_path: string;
  }> {
    const executionDir = attempt.execution_dir;
    const paths = executionRuntimePaths(executionDir);
    await writeJson(paths.execution_json_path, {
      ...attempt,
      ...(context?.packet_path ? { context_packet_path: context.packet_path } : {}),
      ...(context?.manifest_path ? { context_manifest_path: context.manifest_path } : {}),
      ...(context?.provenance_path ? { context_provenance_path: context.provenance_path } : {})
    });
    await writeText(paths.stdout_log_path, "");
    await writeText(paths.stderr_log_path, "");
    await mkdir(resolveExecutionArtifactsDirectory(executionDir), { recursive: true });

    return paths;
  }

  async writeExecutionCompletion(
    attempt: RuntimeNodeAttempt,
    payload: {
      result: unknown;
      stdout?: string;
      stderr?: string;
    }
  ): Promise<void> {
    const paths = executionRuntimePaths(attempt.execution_dir);

    await writeJson(paths.result_path, payload.result);

    if (payload.stdout !== undefined) {
      await writeText(paths.stdout_log_path, payload.stdout);
    }

    if (payload.stderr !== undefined) {
      await writeText(paths.stderr_log_path, payload.stderr);
    }
    // A terminal execution record is the durable completion marker used by resume.
    await writeJson(paths.execution_json_path, attempt);
  }

  async appendExecutionLogChunk(logPath: string, chunk: string): Promise<void> {
    if (chunk.length === 0) {
      return;
    }

    await appendFile(logPath, chunk);
  }

  async materializeDeclaredArtifacts(
    node: CompiledExecutableNode,
    attempt: RuntimeNodeAttempt,
    workspacePath: string,
    automaticArtifacts: Record<string, string>,
    mode: "required" | "available" = "required"
  ): Promise<Record<string, string>> {
    const artifacts: Record<string, string> = { ...automaticArtifacts };

    for (const [name, definition] of Object.entries(node.declared_artifacts)) {
      try {
        artifacts[name] = await this.materializeArtifactDefinition(name, definition, attempt.execution_dir, workspacePath);
      } catch (error) {
        // Preserve usable partial outputs when the original attempt already failed.
        if (mode === "required") throw error;
      }
    }

    return artifacts;
  }

  private async materializeArtifactDefinition(
    name: string,
    definition: ArtifactDefinition,
    executionDir: string,
    workspacePath: string
  ): Promise<string> {
    const artifactsRoot = resolveExecutionArtifactsDirectory(executionDir);
    const fromOutput = definition.from === "output_dir";
    const sourcePath = resolveSubpathWithinRoot(fromOutput ? artifactsRoot : workspacePath, definition.path, `Artifact "${name}" path`);
    try {
      const source = await realpath(sourcePath);
      const file = await lstat(source);
      if (!file.isFile()) throw new Error(`Artifact "${name}" must be a regular file.`);
      const workspace = await realpath(workspacePath);
      const output = await realpath(artifactsRoot);
      if (!source.startsWith(workspace + sep) && !(fromOutput && source.startsWith(output + sep))) {
        throw new Error(`Artifact "${name}" resolves outside its workspace and output directory.`);
      }
      if (fromOutput && file.nlink === 1 && !(await lstat(sourcePath)).isSymbolicLink()) {
        await prepareArtifactParent(artifactsRoot, sourcePath);
        return sourcePath;
      }
      return await copyArtifactFile(source, artifactsRoot, definition.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error(`Required ${definition.from} artifact "${name}" is missing at ${definition.path}.`);
    }
  }
}
