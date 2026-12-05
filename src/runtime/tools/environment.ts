import { posix, win32 } from "node:path";

const executionBindings = new Set([
  "AGENTFLOW_RUNTIME_METADATA", "AGENTFLOW_RUNTIME_DIR", "AGENTFLOW_RUN_ROOT",
  "AGENTFLOW_RUN_ID", "AGENTFLOW_GRAPH_ID", "AGENTFLOW_AGENT_ID", "AGENTFLOW_PARENT_AGENT_ID",
  "AGENTFLOW_EXECUTION_ID", "AGENTFLOW_NODE_ID", "AGENTFLOW_COMPILED_ID", "AGENTFLOW_REPO_ALIAS",
  "AGENTFLOW_AF_RUNNER", "AGENTFLOW_AF_CLI", "AGENTFLOW_AF_BROKER_DIR", "AGENTFLOW_AF_BROKER_CHILD",
  "AGENTFLOW_SPAWN_MODE", "AGENTFLOW_INTERNAL_HELPER_RUN"
]);

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32" || env[name] !== undefined) return env[name];
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

export function inheritedExecutablePath(env: NodeJS.ProcessEnv, platform = process.platform): string | undefined {
  const path = envValue(env, "PATH", platform);
  const metadata = envValue(env, "AGENTFLOW_RUNTIME_METADATA", platform);
  const paths = platform === "win32" ? win32 : posix;
  // prepareAgentTools places the worker's plugin launchers alongside its metadata and tool state.
  if (!path || !metadata || !paths.isAbsolute(metadata) || paths.basename(metadata) !== "runtime.json" ||
      envValue(env, "AGENTFLOW_TOOL_STATE", platform) !== paths.join(paths.dirname(metadata), "state.json")) {
    return path;
  }
  const parentBin = paths.join(paths.dirname(metadata), "bin");
  return path.split(paths.delimiter).filter(entry => entry !== parentBin).join(paths.delimiter);
}

export function withoutParentExecutionBindings(env: NodeJS.ProcessEnv, platform = process.platform): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) => {
    const name = platform === "win32" ? key.toUpperCase() : key;
    return name !== "PATH" && !executionBindings.has(name) && !name.startsWith("AGENTFLOW_TOOL_") &&
      !name.startsWith("AGENTFLOW_CREDENTIAL_") && !name.startsWith("AGENTFLOW_PLUGIN_ROOT_");
  }));
  const path = inheritedExecutablePath(env, platform);
  if (path !== undefined) inherited.PATH = path;
  return inherited;
}
