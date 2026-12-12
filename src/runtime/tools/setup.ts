import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MissingCredentialError } from "../../auth/errors.js";
import { createCredentialStore, defaultCredentialIndexPath } from "../../auth/store.js";
import type { CredentialSpecMap } from "../../auth/types.js";
import type { HarnessName } from "../../graph/schema.js";
import type { ArtifactDefinition } from "../../graph/authored.js";
import type { CompiledAgentNode, ResolvedTool } from "../../graph/compiled.js";
import type { SupervisorRecoveryEnvelope } from "../../supervisor/types.js";
import {
  resolveExecutionHumanDebugToolDirectory,
  resolveExecutionRuntimeToolDirectory
} from "../../artifacts/paths.js";
import { createAuthorityRequest, type AuthorityRequest } from "../authority.js";
import { operationScope } from "./operations.js";
import type { AfCommandPolicy } from "../af_command_policy.js";

export interface AgentToolSetupResult {
  bin_dir: string;
  tool_state_path: string;
  env: Record<string, string>;
  resolved_tools: ResolvedTool[];
}

interface PrepareAgentToolsOptions {
  node: CompiledAgentNode;
  execution_dir: string;
  workspace_path: string;
  artifacts_root: string;
  run_root?: string;
  runtime_dir?: string;
  writable_runtime_dir?: string;
  run_id?: string;
  graph_id?: string;
  execution_id?: string;
  iteration_index?: number | undefined;
  operation_scope?: string;
  parent_agent_id?: string;
  repo_alias?: string;
  harness?: HarnessName;
  model?: string;
  reasoning_effort?: string;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  timeout_sec?: number;
  af_command_policy?: AfCommandPolicy;
  context_packet_path?: string;
  context_manifest_path?: string;
  supervisor_recovery_envelope?: SupervisorRecoveryEnvelope;
  attempt_memory_path?: string;
  attempt_memory_markdown_path?: string;
  credential_specs?: CredentialSpecMap;
  credential_index_path?: string;
  keychain_account?: string;
}

function toEnvSegment(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildToolWrapper(configPath: string, callableName: string): string {
  const launcher = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "launcher.ts" : "launcher.js", import.meta.url));
  const loader = launcher.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [];
  const command = [process.execPath, ...loader, launcher, configPath, callableName].map(shellSingleQuote).join(" ");
  return `#!/usr/bin/env bash
# Managed plugin tool wrapper. Generated per execution; do not edit.
set -eu
exec ${command} "$@"
`;
}

function currentPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

function currentAfCliPath(): string {
  const modulePath = fileURLToPath(import.meta.url);
  const root = currentPackageRoot();
  return modulePath.endsWith(".ts")
    ? resolve(root, "src/af/index.ts")
    : resolve(root, "dist/af/index.js");
}

function buildAfWrapper(): string {
  const afCliPath = currentAfCliPath();
  const quotedNode = shellSingleQuote(process.execPath);
  const quotedAfCli = shellSingleQuote(afCliPath);
  const tsxPath = resolve(currentPackageRoot(), "node_modules/.bin/tsx");
  const quotedTsx = shellSingleQuote(tsxPath);
  const execLine = afCliPath.endsWith(".ts") && existsSync(tsxPath)
    ? ["exec", quotedTsx, quotedAfCli, '"$@"'].join(" ")
    : ["exec", quotedNode, quotedAfCli, '"$@"'].join(" ");

  return [
    "#!/usr/bin/env bash",
    "# Task runtime CLI wrapper. Generated per execution; do not edit.",
    "set -eu",
    execLine,
    ""
  ].join("\n");
}

function currentAfRunnerPath(): string {
  const afCliPath = currentAfCliPath();
  const tsxPath = resolve(currentPackageRoot(), "node_modules/.bin/tsx");
  return afCliPath.endsWith(".ts") && existsSync(tsxPath)
    ? tsxPath
    : process.execPath;
}

export async function collectMissingToolCredentialAuthorityRequests(options: {
  tools: ResolvedTool[];
  credential_specs?: CredentialSpecMap;
  execution_id: string;
  credential_index_path?: string;
}): Promise<AuthorityRequest[]> {
  const specs = options.credential_specs ?? {};
  const store = createCredentialStore(options.credential_index_path
    ? { index_path: options.credential_index_path }
    : {});
  const requests: AuthorityRequest[] = [];
  const checked = new Set<string>();

  for (const tool of options.tools) {
    for (const scope of tool.credentials ?? []) {
      const checkedKey = `${tool.callable_name}:${scope}`;
      if (checked.has(checkedKey)) {
        continue;
      }
      checked.add(checkedKey);

      const spec = specs[scope];
      if (!spec) {
        continue;
      }

      try {
        await store.resolveScope(spec, scope);
      } catch (error) {
        if (!(error instanceof MissingCredentialError)) {
          throw error;
        }
        const credential = `${error.scope}.${error.key}`;
        const safeCredential = credential.replace(/[^a-zA-Z0-9_.-]/g, "_");
        requests.push(createAuthorityRequest({
          request_id: `${options.execution_id}__${tool.callable_name}__missing_credential__${safeCredential}`,
          kind: "missing_credential",
          source: "plugin_tool",
          summary: `Plugin tool ${tool.callable_name} requires credential ${credential}.`,
          evidence: {
            tool: tool.callable_name,
            credential,
            ...(tool.source.kind === "plugin" ? { plugin: tool.source.alias } : {})
          }
        }));
      }
    }
  }

  return [...new Map(requests.map((request) => [request.request_id, request])).values()];
}

function serializeDeclaredArtifacts(
  artifacts: Record<string, ArtifactDefinition>
): Record<string, { from: string; path: string; description: string }> {
  const result: Record<string, { from: string; path: string; description: string }> = {};
  for (const [name, definition] of Object.entries(artifacts)) {
    result[name] = {
      from: definition.from,
      path: definition.path,
      description: definition.description
    };
  }
  return result;
}

export async function prepareAgentTools(
  options: PrepareAgentToolsOptions
): Promise<AgentToolSetupResult> {
  const tools_dir = resolveExecutionRuntimeToolDirectory(options.execution_dir);
  const bin_dir = join(tools_dir, "bin");
  const tool_state_path = join(tools_dir, "state.json");
  const credential_config_path = join(tools_dir, "credential-config.json");
  const runtime_metadata_path = join(tools_dir, "runtime.json");
  const toolInvocationDir = options.writable_runtime_dir
    ? join(options.writable_runtime_dir, "tools")
    : resolveExecutionHumanDebugToolDirectory(options.execution_dir);
  const tool_invocations_path = join(toolInvocationDir, "index.jsonl");

  await rm(tools_dir, { recursive: true, force: true });
  const runRoot = options.run_root ?? options.execution_dir;
  const runtimeDir = options.runtime_dir ?? join(runRoot, "runtime");
  await mkdir(runtimeDir, { recursive: true });
  await mkdir(bin_dir, { recursive: true });
  await writeFile(join(bin_dir, "af"), buildAfWrapper(), "utf8");
  await chmod(join(bin_dir, "af"), 0o755);

  for (const tool of options.node.tools) {
    if (tool.callable_name === "af") {
      throw new Error('Plugin tool callable name "af" is reserved for the task runtime CLI.');
    }
    const wrapperPath = join(bin_dir, tool.callable_name);
    await writeFile(wrapperPath, buildToolWrapper(credential_config_path, tool.callable_name), "utf8");
    await chmod(wrapperPath, 0o755);
  }

  const state = {
    version: "1" as const,
    node_id: options.node.authored_id,
    compiled_id: options.node.compiled_id,
    workspace_path: options.workspace_path,
    artifacts_root: options.artifacts_root,
    declared_artifacts: serializeDeclaredArtifacts(options.node.declared_artifacts)
  };

  await writeFile(tool_state_path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  const runId = options.run_id ?? "unknown-run";
  const graphId = options.graph_id ?? "unknown-graph";
  const executionId = options.execution_id ?? options.node.compiled_id;
  const repoAlias = options.repo_alias ?? options.node.repo;
  const sandbox = options.sandbox ?? options.node.effective_policy?.sandbox ?? "workspace-write";
  const timeoutSec = options.timeout_sec ?? options.node.effective_policy?.timeout_sec ?? 0;
  const scope = options.operation_scope ?? operationScope(runId, options.node.compiled_id, options.iteration_index);
  const runtimeMetadata = {
    operation_scope: scope,
    version: "1",
    run_root: runRoot,
    run_id: runId,
    graph_id: graphId,
    agent_id: executionId,
    ...(options.parent_agent_id ? { parent_agent_id: options.parent_agent_id } : {}),
    execution_id: executionId,
    node_id: options.node.authored_id,
    compiled_id: options.node.compiled_id,
    repo_alias: repoAlias,
    workspace_path: options.workspace_path,
    output_dir: options.artifacts_root,
    runtime_dir: runtimeDir,
    context_packet_path: options.context_packet_path ?? "",
    context_manifest_path: options.context_manifest_path ?? "",
    ...(options.supervisor_recovery_envelope ? { supervisor_recovery_envelope: options.supervisor_recovery_envelope } : {}),
    ...(options.attempt_memory_path ? { attempt_memory_path: options.attempt_memory_path } : {}),
    ...(options.attempt_memory_markdown_path ? { attempt_memory_markdown_path: options.attempt_memory_markdown_path } : {}),
    tool_state_path,
    tool_bin_dir: bin_dir,
    tool_invocations_path,
    credential_index_path: options.credential_index_path ?? defaultCredentialIndexPath,
    ...(options.keychain_account ? { keychain_account: options.keychain_account } : {}),
    credential_specs: options.credential_specs ?? {},
    declared_artifacts: options.node.declared_artifacts,
    tools: options.node.tools,
    ...(options.harness ? { harness: options.harness } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.reasoning_effort ? { reasoning_effort: options.reasoning_effort } : {}),
    sandbox,
    timeout_sec: timeoutSec,
    af_command_policy: options.af_command_policy ?? "worker"
  };
  await writeFile(runtime_metadata_path, `${JSON.stringify(runtimeMetadata, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  await chmod(runtime_metadata_path, 0o600);
  await writeFile(
    credential_config_path,
    `${JSON.stringify({
      version: "1",
      credential_index_path: options.credential_index_path ?? defaultCredentialIndexPath,
      ...(options.keychain_account ? { keychain_account: options.keychain_account } : {}),
      credential_specs: options.credential_specs ?? {},
      tools: options.node.tools,
      operation_scope: scope,
      workspace_path: options.workspace_path,
      runtime_dir: runtimeDir,
      run_id: runId,
      graph_id: graphId,
      agent_id: executionId,
      execution_id: executionId,
      node_id: options.node.authored_id,
      compiled_id: options.node.compiled_id,
      tool_invocations_path
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
  await chmod(credential_config_path, 0o600);

  const env: Record<string, string> = {
    AGENTFLOW_TOOL_STATE: tool_state_path,
    AGENTFLOW_TOOL_INVOCATIONS: tool_invocations_path,
    AGENTFLOW_RUNTIME_METADATA: runtime_metadata_path,
    AGENTFLOW_AF_CLI: currentAfCliPath(),
    AGENTFLOW_AF_RUNNER: currentAfRunnerPath(),
    AGENTFLOW_AF_BROKER_DIR: await mkdtemp(join(tmpdir(), "agentflow-af-broker-")),
    AGENTFLOW_SPAWN_MODE: "broker",
    AGENTFLOW_RUN_ROOT: runRoot,
    AGENTFLOW_RUNTIME_DIR: runtimeDir,
    AGENTFLOW_RUN_ID: runId,
    AGENTFLOW_GRAPH_ID: graphId,
    AGENTFLOW_AGENT_ID: executionId,
    AGENTFLOW_EXECUTION_ID: executionId,
    AGENTFLOW_NODE_ID: options.node.authored_id,
    AGENTFLOW_COMPILED_ID: options.node.compiled_id,
    AGENTFLOW_REPO_ALIAS: repoAlias
  };
  if (options.parent_agent_id) {
    env.AGENTFLOW_PARENT_AGENT_ID = options.parent_agent_id;
  }

  const pluginRoots = new Map<string, string>();
  for (const tool of options.node.tools) {
    if (tool.source.kind === "plugin") {
      const aliasSegment = toEnvSegment(tool.source.alias);
      if (!pluginRoots.has(aliasSegment)) {
        pluginRoots.set(aliasSegment, tool.source.plugin_root);
      }
    }
  }

  for (const [aliasSegment, pluginRoot] of pluginRoots.entries()) {
    env[`AGENTFLOW_PLUGIN_ROOT_${aliasSegment}`] = pluginRoot;
  }

  return {
    bin_dir,
    tool_state_path,
    env,
    resolved_tools: options.node.tools
  };
}
