import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

import { createMacOSKeychainAdapter } from "../../auth/keychain.js";
import { createCredentialStore } from "../../auth/store.js";
import type { CredentialSpecMap } from "../../auth/types.js";
import type { ResolvedTool } from "../../graph/compiled.js";
import { recordInvocationInput, redactArgv, secretLooking } from "./invocation_log.js";
import { claimOperation, openOperationJournal, readObservation, recordObservation, type OperationStatus } from "./operations.js";

interface LauncherConfig {
  run_id: string;
  graph_id: string;
  agent_id: string;
  execution_id: string;
  node_id: string;
  compiled_id: string;
  operation_scope: string;
  workspace_path: string;
  runtime_dir: string;
  tool_invocations_path: string;
  tools: ResolvedTool[];
  credential_index_path: string;
  keychain_account?: string;
  credential_specs: CredentialSpecMap;
}

function envSegment(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, "");
}
interface Result {
  exit_code: number;
  stdout: string;
  stderr: string;
  signal?: NodeJS.Signals;
  interrupted?: true;
  credential_resolution_failed?: true;
  operation_id?: string;
  operation_status?: OperationStatus;
}
function execute(path: string, args: string[], env: NodeJS.ProcessEnv): Result {
  const result = spawnSync(path, args, { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  return {
    exit_code: result.status ?? (result.error ? 127 : 1),
    stdout: result.stdout ?? "", stderr: (result.stderr ?? "") + (result.error ? result.error.message + "\n" : ""),
    ...(result.signal ? { signal: result.signal } : {}),
    ...(result.pid && (result.error || result.signal) ? { interrupted: true } : {})
  };
}

async function launch(config: LauncherConfig, tool: ResolvedTool, args: string[]): Promise<Result> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("AGENTFLOW_CREDENTIAL_") && (!key.startsWith("AGENTFLOW_TOOL_") || key === "AGENTFLOW_TOOL_STATE")
  ));
  for (const [key, value] of Object.entries(tool.config)) env[`AGENTFLOW_TOOL_${envSegment(tool.callable_name)}_${envSegment(key)}`] = value;
  const help = args.length === 1 && (args[0] === "--help" || args[0] === "-h");
  const { run_id, graph_id, agent_id, execution_id, node_id, compiled_id } = config;
  const input = { kind: "plugin_tool", tool: tool.callable_name, argv: redactArgv(args), cwd: process.cwd(), help };
  const started = Date.now();
  let prefix = "";
  const begin = (operationId?: string) => {
    prefix = recordInvocationInput(config.tool_invocations_path, { ...input, run_id, execution_id, ...(operationId ? { operation_id: operationId } : {}) });
  };
  const finish = (result: Result) => {
    const input_path = prefix + "-input.json", output_path = prefix + "-output.json";
    writeFileSync(output_path, JSON.stringify(result) + "\n", { mode: 0o600 });
    appendFileSync(config.tool_invocations_path, JSON.stringify({
      ...input, run_id, graph_id, agent_id, execution_id, node_id, compiled_id, source: tool.source,
      ts: new Date().toISOString(), duration_ms: Date.now() - started, input_path, output_path,
      exit_code: result.exit_code, ...(result.operation_id ? { operation_id: result.operation_id, operation_status: result.operation_status } : {}),
      redaction: "secret-looking argv values redacted; credential env omitted"
    }) + "\n");
    return result;
  };
  if (help) {
    begin();
    const result = execute(tool.executable_path, args, env);
    const defaults = Object.entries(tool.config).map(([key, value]) => `  ${key}: ${secretLooking(key) ? "<redacted>" : value}`);
    result.stdout += "\nRuntime configured defaults:\n" + (defaults.join("\n") || "  (none)") + "\n";
    return finish(result);
  }
  try {
    const store = createCredentialStore({
      index_path: config.credential_index_path,
      keychain: createMacOSKeychainAdapter(config.keychain_account ? { account: config.keychain_account } : {})
    });
    for (const scope of tool.credentials ?? []) {
      const spec = config.credential_specs[scope];
      if (!spec) throw new Error(`Tool ${tool.callable_name} requires unavailable credential scope "${scope}".`);
      const fields = await store.resolveScope(spec, scope);
      for (const [key, value] of Object.entries(fields)) env[`AGENTFLOW_CREDENTIAL_${envSegment(scope)}_${envSegment(key)}`] = value;
    }
  } catch (error) {
    begin();
    return finish({ exit_code: 1, stdout: "", stderr: (error as Error).message + "\n", credential_resolution_failed: true });
  }

  const db = await openOperationJournal(config.runtime_dir);
  try {
    let claim: ReturnType<typeof claimOperation>;
    try {
      claim = claimOperation(db, config.operation_scope, tool, args, config.workspace_path);
    } catch (error) {
      begin();
      return finish({ exit_code: 1, stdout: "", stderr: (error as Error).message + "\n" });
    }
    const { operation, dispatch, differentRequest } = claim;
    begin(operation.id);
    const deliver = (receipt: Result, status: OperationStatus) => {
      const deferred = differentRequest || status === "running" || status === "unknown";
      const next = tool.operation_status_path || operation.receipt
        ? `Inspect the recorded result with ${tool.callable_name} --agentflow-observe ${operation.id}.`
        : "Use authorized external evidence to reconcile this call.";
      const result = finish({
        ...receipt, operation_id: operation.id, operation_status: status,
        exit_code: differentRequest ? 75 : receipt.exit_code,
        stdout: differentRequest ? "" : receipt.stdout,
        stderr: receipt.stderr + (deferred ? `Operation ${operation.id} is ${status}. ${differentRequest ? "The requested action was not started. " : ""}${next}\n` : "")
      });
      if (!differentRequest && (status === "completed" || status === "failed")) {
        db.prepare("UPDATE operations SET delivered=1 WHERE id=?").run(operation.id);
      }
      return result;
    };
    if (operation.receipt) return deliver(JSON.parse(operation.receipt) as Result, operation.status);
    env.AGENTFLOW_TOOL_OPERATION_ID = operation.id;
    if (operation.handle) env.AGENTFLOW_TOOL_OPERATION_HANDLE = operation.handle;
    if (!tool.operation_status_path) {
      if (!dispatch) {
        return deliver({ exit_code: 75, stdout: "", stderr: "" }, operation.status);
      }
      const result = execute(tool.executable_path, args, env);
      const status = result.interrupted ? "unknown" : result.exit_code === 0 ? "completed" : "failed";
      recordObservation(db, operation, status, undefined, result);
      return deliver(result, status);
    }
    const result = dispatch ? execute(tool.executable_path, args, env) : execute(tool.operation_status_path, [], env);
    const observation = result.exit_code === 0 ? readObservation(result.stdout, operation) : undefined;
    if (!observation) {
      return finish({
        exit_code: 75, operation_id: operation.id, operation_status: "unknown", stdout: "",
        stderr: result.stderr + `Missing a valid observation for operation ${operation.id} and its handle. The external result is unknown.\n`
      });
    }
    const { status, handle } = observation;
    const exitCodes = { completed: 0, failed: 1, running: 75, unknown: 75 };
    const receipt = { ...result, exit_code: exitCodes[status] };
    const recorded = recordObservation(db, operation, status, handle, receipt);
    if (recorded.receipt) return deliver(JSON.parse(recorded.receipt) as Result, recorded.status);
    if (recorded.status !== status || recorded.handle !== (handle ?? operation.handle)) {
      return finish({
        exit_code: 75, operation_id: operation.id, operation_status: "unknown", stdout: "",
        stderr: `Conflicting observations for operation ${operation.id}. Reconcile the recorded operation.\n`
      });
    }
    return deliver(receipt, status);
  } finally {
    db.close();
  }
}

try {
  const [configPath, toolName, ...args] = process.argv.slice(2);
  const config = JSON.parse(readFileSync(configPath!, "utf8")) as LauncherConfig;
  const tool = config.tools.find(candidate => candidate.callable_name === toolName);
  if (!tool) throw new Error(`Unknown managed tool: ${toolName}`);
  const result = await launch(config, tool, args);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.signal) process.kill(process.pid, result.signal);
  process.exitCode = result.exit_code;
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
