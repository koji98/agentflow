import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import { getHarnessCapabilities } from "../../graph/harness_capabilities.js";
import { builtInCodexApprovalPolicy } from "../../graph/profiles.js";
import { createProcessTerminationController, useProcessGroup } from "../process_control.js";
import { captureMcpReceipt, maxToolReceipts, type NativeToolReceipts } from "../verification/tool_receipts.js";
import { harnessDiagnostics } from "./diagnostics.js";
import { startSpawnBroker } from "./spawn_broker.js";
import {
  buildCodexPermissionArgs,
  codexNetworkAccessEnv,
  codexNetworkAccessKey,
  resolveCodexNetworkAccess
} from "./codex_permissions.js";
import { writePromptDiagnostics } from "./prompt_diagnostics.js";
import {
  buildHarnessSpawnEnv,
  commandAvailable,
  renderHarnessPrompt,
  deriveHarnessExecutionRoot,
  type AgentInvocation,
  type HarnessAdapter,
  type HarnessResult
} from "./types.js";

export interface CodexCliHarnessOptions {
  binary?: string;
}

export function resolveCodexBinary(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.AGENTFLOW_CODEX_CLI_BIN?.trim() || "codex";
}

function parseJsonRecord(value: string | undefined): Record<string, unknown> | undefined {
  if (!value) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function isTrustCheckPrompt(invocation: AgentInvocation): boolean {
  return (
    invocation.promptKind === "ai_check" ||
    invocation.promptKind === "outcome_verification" ||
    invocation.promptKind === "supervisor_evidence" ||
    invocation.promptKind === "project_diagnosis" ||
    invocation.promptKind === "delivery_curator"
  );
}

function withCodexApprovalDefault(
  config: NonNullable<AgentInvocation["harnessConfig"]>
): NonNullable<AgentInvocation["harnessConfig"]> {
  return {
    ...config,
    codex: {
      ...(config.codex ?? {}),
      config: {
        approval_policy: builtInCodexApprovalPolicy,
        ...(config.codex?.config ?? {})
      }
    }
  };
}

function resolveHarnessConfig(invocation: AgentInvocation): NonNullable<AgentInvocation["harnessConfig"]> {
  if (isTrustCheckPrompt(invocation)) {
    return withCodexApprovalDefault({
      isolation: "isolated",
      codex: {
        config: {
          [codexNetworkAccessKey]: resolveCodexNetworkAccess(invocation.harnessConfig?.codex?.config)
        }
      }
    });
  }

  return withCodexApprovalDefault(invocation.harnessConfig ?? {
    isolation: "inherit_user"
  });
}

function extractNativeSessionId(...records: Array<Record<string, unknown> | undefined>): string | undefined {
  for (const record of records) {
    const candidates = [
      record?.session_id,
      record?.conversation_id,
      record?.thread_id
    ];
    const match = candidates.find((candidate): candidate is string =>
      typeof candidate === "string" && candidate.trim().length > 0
    );
    if (match) {
      return match.trim();
    }
  }

  return undefined;
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function formatTomlValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlValue(item)).join(", ")}]`;
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, itemValue]) => itemValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{ ${entries.map(([key, itemValue]) => `${formatTomlKey(key)} = ${formatTomlValue(itemValue)}`).join(", ")} }`;
  }

  return String(value);
}

function pushCodexConfigArgs(args: string[], config: NonNullable<AgentInvocation["harnessConfig"]>): void {
  const codexConfig = config.codex;
  if (!codexConfig) {
    return;
  }

  Object.entries(codexConfig.config ?? {})
    .filter(([key, value]) => value !== undefined && key !== codexNetworkAccessKey)
    .sort(([left], [right]) => left.localeCompare(right))
    .forEach(([key, value]) => {
      args.push("-c", `${formatTomlKey(key)}=${formatTomlValue(value)}`);
    });

  if (codexConfig.mcp_servers !== undefined) {
    args.push("-c", `mcp_servers=${formatTomlValue(codexConfig.mcp_servers)}`);
  }

  if (codexConfig.plugins !== undefined) {
    args.push("-c", `plugins=${formatTomlValue(codexConfig.plugins)}`);
  }

  if (codexConfig.notify !== undefined) {
    args.push("-c", `notify=${formatTomlValue(codexConfig.notify)}`);
  }
}

function buildCodexSpawnEnv(invocation: AgentInvocation, networkAccess: boolean, codexHomePath?: string): NodeJS.ProcessEnv {
  const env = buildHarnessSpawnEnv(invocation);
  env[codexNetworkAccessEnv] = String(networkAccess);

  for (const key of Object.keys(env)) {
    if (key.startsWith("CODEX_") && key !== "CODEX_HOME") {
      delete env[key];
    }
  }

  if (codexHomePath) {
    env.CODEX_HOME = codexHomePath;
  }

  return env;
}

async function prepareIsolatedCodexHome(invocation: AgentInvocation): Promise<{
  path: string;
  cleanup(): Promise<void>;
}> {
  const codexHome = await mkdtemp(join(tmpdir(), "agentflow-codex-home-"));
  const sourceCodexHome = invocation.baseEnv?.CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");

  try {
    await symlink(join(sourceCodexHome, "auth.json"), join(codexHome, "auth.json"));
  } catch {
    // Missing auth is reported by codex itself; the harness should not invent a second readiness path.
  }

  return {
    path: codexHome,
    cleanup() {
      return rm(codexHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  };
}

export async function cleanupIsolatedCodexHome(
  codexHome: Awaited<ReturnType<typeof prepareIsolatedCodexHome>> | undefined
): Promise<string | undefined> {
  if (!codexHome) {
    return undefined;
  }

  try {
    await codexHome.cleanup();
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `[codex-cli cleanup warning] Could not remove isolated CODEX_HOME ${codexHome.path}: ${message}`;
  }
}

function buildCodexArgs(
  invocation: AgentInvocation,
  harnessConfig: NonNullable<AgentInvocation["harnessConfig"]>
): {
  args: string[];
  last_message_path: string;
  jsonEvents: boolean;
} {
  const last_message_path = join(invocation.outputDir, "last_message.txt");
  const executionRoot = deriveHarnessExecutionRoot(invocation.outputDir);
  const addedDirs = new Set<string>();
  const pushAddDir = (args: string[], path: string | undefined) => {
    if (!path || addedDirs.has(path)) {
      return;
    }
    addedDirs.add(path);
    args.push("--add-dir", path);
  };
  const globalArgs = [
    "--cd",
    invocation.repoPath
  ];
  if (invocation.sandbox === "workspace-write") {
    pushAddDir(globalArgs, executionRoot);
    pushAddDir(globalArgs, invocation.outputDir);
    pushAddDir(globalArgs, invocation.runtimeDir);
  }
  const commandArgs = ["exec", "--output-last-message", last_message_path];
  const jsonEvents = invocation.promptKind === "agent";
  if (jsonEvents) commandArgs.push("--json");
  if (harnessConfig.isolation === "isolated") {
    commandArgs.push("--ignore-user-config", "--ignore-rules");
  }
  pushCodexConfigArgs(commandArgs, harnessConfig);
  commandArgs.push(...buildCodexPermissionArgs(
    invocation.sandbox,
    resolveCodexNetworkAccess(harnessConfig.codex?.config),
    isTrustCheckPrompt(invocation) ? undefined : invocation.toolEnv?.AGENTFLOW_AF_BROKER_DIR
  ));

  if (invocation.skipGitRepoCheck) {
    commandArgs.push("--skip-git-repo-check");
  }

  if (invocation.model && invocation.model !== "auto") {
    commandArgs.push("-m", invocation.model);
  }

  if (invocation.reasoningEffort) {
    commandArgs.push("-c", `model_reasoning_effort="${invocation.reasoningEffort}"`);
  }

  commandArgs.push("-");
  return {
    args: [...globalArgs, ...commandArgs],
    jsonEvents,
    last_message_path
  };
}

function formatNativeHarnessMetadata(options: {
  harnessConfig: NonNullable<AgentInvocation["harnessConfig"]>;
  sessionId: string | undefined;
}): Record<string, unknown> {
  return {
    harness: "codex-cli",
    config_isolation: options.harnessConfig.isolation,
    ...(options.sessionId ? { session_id: options.sessionId } : {})
  };
}

interface CodexTurn {
  threadId?: string;
  completed: boolean;
  inaccessibleModel?: boolean;
  error?: string;
  lastAssistantMessage?: string;
  pendingItems: Set<string>;
  repeatedFailure?: { digest: string; first: number; count: number };
  incompleteStream: boolean;
}

function observeEvent(
  line: string,
  turn: CodexTurn,
  receipts: NativeToolReceipts,
  termination: ReturnType<typeof createProcessTerminationController>,
  idleTimeoutSec?: number
): string | undefined {
  const event = parseJsonRecord(line);
  if (!event || typeof event.type !== "string") {
    turn.incompleteStream = true;
    return "[codex-cli invalid JSON event]";
  }
  if (event.type === "thread.started" && typeof event.thread_id === "string") {
    if (turn.threadId) turn.incompleteStream = true;
    turn.threadId = event.thread_id;
  }
  if (event.type === "turn.completed") turn.completed = true;
  if (event.type === "turn.failed") {
    const message = (event.error as { message?: unknown } | undefined)?.message;
    turn.error = typeof message === "string" && message ? message.slice(0, 1000) : "Codex turn failed.";
    const response = typeof message === "string" ? parseJsonRecord(message) : undefined;
    const error = response?.error as Record<string, unknown> | undefined;
    turn.inaccessibleModel = response?.status === 400 && response.type === "error" &&
      error?.type === "invalid_request_error" && error.code === "model_not_found" &&
      error.subreason === "model_not_in_accessible_catalog";
  }
  const item = event.item as Record<string, unknown> | undefined;
  if (event.type === "item.started" || event.type === "item.completed" || event.type === "item.updated") {
    if (!item || typeof item.id !== "string") {
      turn.incompleteStream = true;
    } else {
      const started = event.type !== "item.completed";
      if (started) turn.pendingItems.add(item.id);
      else turn.pendingItems.delete(item.id);
      termination.progress(item.type === "command_execution" ? { id: item.id, started } : undefined);
    }
  }
  if (event.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") {
    turn.lastAssistantMessage = item.text;
  }
  if (event.type === "item.completed" && item && !["command_execution", "agent_message", "reasoning"].includes(String(item.type))) {
    delete turn.repeatedFailure;
  }
  if (item?.type === "mcp_tool_call") {
    const receipt = event.type === "item.completed" && captureMcpReceipt(item);
    if (!receipt) return;
    if (receipts.calls.length < maxToolReceipts) receipts.calls.push(receipt);
    else receipts.omitted++;
    return JSON.stringify({ type: item.type, server: receipt.server, tool: receipt.tool, status: receipt.status });
  }
  if (item?.type === "command_execution") {
    const command = typeof item.command === "string" ? item.command : "";
    const output = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
    // Lively event streams can still be stuck. Only count consecutive, identical
    // failures with no intervening successful command, tool or file edit.
    if (event.type === "item.completed" && idleTimeoutSec) {
      if (command && typeof item.exit_code === "number" && item.exit_code !== 0) {
        const digest = createHash("sha256").update(JSON.stringify([command, item.exit_code, output])).digest("hex");
        if (turn.repeatedFailure?.digest !== digest) {
          turn.repeatedFailure = { digest, first: Date.now(), count: 1 };
        } else {
          const failure = turn.repeatedFailure;
          failure.count++;
          if (failure.count >= 12 && Date.now() - failure.first >= idleTimeoutSec * 1000) {
            termination.requestStall(`Worker stalled after ${failure.count} identical command failures over at least ${idleTimeoutSec}s.`);
          }
        }
      } else {
        delete turn.repeatedFailure;
      }
    }
    return JSON.stringify({
      type: event.type,
      item: {
        type: item.type, id: item.id, status: item.status, exit_code: item.exit_code,
        command: command.length > 2048 ? command.slice(0, 2048) + " [truncated]" : command,
        aggregated_output: output.length > 4096 ? "[truncated]\n" + output.slice(-4096) : output
      }
    });
  }
  if (item && !["agent_message", "error"].includes(String(item.type))) {
    return JSON.stringify({ type: event.type, item_type: item.type, status: item.status });
  }
  return line.length > 8192 ? line.slice(0, 8192) + " [truncated]" : line;
}

const continuationDelaysMs = [500, 2_000];
const continuationPrompt = [
  "Continue this same Agentflow attempt after a stream disconnect. Keep the original contract and permissions.",
  "Reconcile progress against the workspace, published artifacts, af orient and milestone evidence before acting.",
  "Preserve completed work. Never repeat an external action that succeeded or whose outcome is uncertain.",
  "If the outcome is uncertain, inspect it without mutation and report any remaining uncertainty."
].join("\n");

function resumableThread(turn: CodexTurn): string | undefined {
  if (turn.completed || turn.incompleteStream || turn.pendingItems.size || !turn.error) return;
  if (!/^stream disconnected before completion(?:[:.]|$)/iu.test(turn.error)) return;
  // Only a native thread.started UUID is a resume target. A response, diagnostic,
  // tool result, or user-supplied thread name cannot select a session.
  if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(turn.threadId ?? "")) return turn.threadId;
}

export function createCodexCliHarness(
  options: CodexCliHarnessOptions = {}
): HarnessAdapter {
  const activeProcesses = new Map<string, AbortController>();
  const binary = options.binary?.trim() || resolveCodexBinary();
  const missingBinary = `codex-cli harness binary "${binary}" is unavailable. Install it on PATH or set AGENTFLOW_CODEX_CLI_BIN.`;

  return {
    kind: "codex-cli",
    capabilities: getHarnessCapabilities("codex-cli")!,
    checkReadiness() {
      return commandAvailable(binary) ? [] : [missingBinary];
    },
    async run(invocation: AgentInvocation): Promise<HarnessResult> {
      await mkdir(invocation.outputDir, { recursive: true });
      const harnessConfig = resolveHarnessConfig(invocation);
      const { args, last_message_path, jsonEvents } = buildCodexArgs(invocation, harnessConfig);
      const prompt = renderHarnessPrompt(invocation);
      if (invocation.promptPath) {
        await mkdir(dirname(invocation.promptPath), { recursive: true });
        await writeFile(invocation.promptPath, `${prompt}\n`, "utf8");
        await writePromptDiagnostics({
          invocation,
          prompt: `${prompt}\n`,
          renderer: "renderHarnessPrompt",
          promptPath: invocation.promptPath,
          metadata: {
            harness: "codex-cli"
          }
        });
      }
      const networkAccess = resolveCodexNetworkAccess(harnessConfig.codex?.config);
      const codexHome = harnessConfig.isolation === "isolated"
        ? await prepareIsolatedCodexHome(invocation)
        : undefined;
      if (invocation.signal?.aborted) {
        const warning = await cleanupIsolatedCodexHome(codexHome);
        return { status: "canceled", exitCode: 1, ...(warning ? { stderr: warning } : {}) };
      }
      const spawnBroker = startSpawnBroker(invocation, { [codexNetworkAccessEnv]: String(networkAccess) });
      const controller = new AbortController();
      const signal = invocation.signal ? AbortSignal.any([controller.signal, invocation.signal]) : controller.signal;
      activeProcesses.set(invocation.executionId, controller);
      const deadline = invocation.timeoutSec > 0 ? Date.now() + invocation.timeoutSec * 1000 : Infinity;
      const env = buildCodexSpawnEnv(invocation, networkAccess, codexHome?.path);
      const stdoutChunks: Buffer[] = [];
      const diagnostics = harnessDiagnostics(invocation);
      const writeStdout = (chunk: Buffer) => {
        stdoutChunks.push(chunk);
        invocation.onStdoutChunk?.(chunk.toString("utf8"));
      };
      const receipts: NativeToolReceipts = {
        runId: invocation.runId, executionId: invocation.executionId, calls: [], omitted: 0
      };
      const runTurn = async (threadId?: string) => {
        const turn: CodexTurn = { completed: false, pendingItems: new Set(), incompleteStream: false };
        const launchArgs = threadId ? [...args.slice(0, -1), "resume", threadId, "-"] : args;
        const child = spawn(binary, launchArgs, {
          cwd: invocation.repoPath,
          detached: useProcessGroup,
          env,
          stdio: ["pipe", "pipe", "pipe"]
        });
        const termination = createProcessTerminationController(child, {
          ...invocation, signal, timeoutSec: Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) / 1000 : 0
        });
        if (jsonEvents) {
          // Strip raw MCP payloads before any event reaches observers or logs.
          createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => {
            const diagnostic = observeEvent(line, turn, receipts, termination, invocation.idleTimeoutSec);
            if (threadId && turn.threadId && turn.threadId !== threadId) {
              turn.error = "Codex resumed a different thread.";
              termination.requestCancel();
            }
            if (diagnostic) diagnostics.write(Buffer.from(diagnostic + "\n"));
          });
        } else {
          child.stdout.on("data", writeStdout);
        }
        child.stderr.on("data", diagnostics.write);
        child.stdin.on("error", error => diagnostics.write(Buffer.from(`\n[codex-cli stdin error] ${error.message}\n`)));
        try {
          const code = await new Promise<number | null>((resolve, reject) => {
            child.once("error", (error: NodeJS.ErrnoException) => reject(error.code === "ENOENT" ? new Error(missingBinary) : error));
            child.once("close", resolve);
            child.stdin.end(threadId ? continuationPrompt : prompt);
          });
          if (threadId && turn.threadId !== threadId) turn.error = "Codex could not confirm the original thread.";
          if (code === 0 && turn.threadId && !turn.completed && !turn.error) {
            turn.error = "Codex closed the worker stream before confirming turn completion.";
          }
          const answer = await readFile(last_message_path, "utf8").catch(() => undefined);
          return { turn, code, answer, state: termination.state };
        } finally {
          termination.dispose();
        }
      };

      let result;
      let continuations = 0;
      try {
        result = await runTurn();
        for (const delayMs of continuationDelaysMs) {
          const threadId = resumableThread(result.turn);
          if (!threadId || signal.aborted || result.state.timed_out || result.state.canceled ||
              result.answer || Date.now() + delayMs >= deadline) break;
          diagnostics.write(Buffer.from(`[codex-cli] Resuming interrupted worker thread ${threadId} in ${delayMs}ms.\n`));
          await delay(delayMs, undefined, { signal }).catch(error => {
            if (!signal.aborted) throw error;
          });
          if (signal.aborted || Date.now() >= deadline) break;
          continuations++;
          result = await runTurn(threadId);
        }
      } finally {
        activeProcesses.delete(invocation.executionId);
        await spawnBroker.stop();
        const warning = await cleanupIsolatedCodexHome(codexHome);
        if (warning) diagnostics.write(Buffer.from("\n" + warning));
      }
      const { turn, code, answer, state } = result;
      const last_message = answer || (turn.completed ? turn.lastAssistantMessage : undefined);
      if (jsonEvents && last_message) writeStdout(Buffer.from(last_message));
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = diagnostics.text();
      const outputJson = parseJsonRecord(last_message) ?? parseJsonRecord(stdout);
      const nativeSessionId = turn.threadId ?? extractNativeSessionId(outputJson, parseJsonRecord(stdout));
      const passed = code === 0 && !turn.error && !state.timed_out && !state.canceled;
      return {
        ...(receipts.calls.length ? { toolReceipts: receipts } : {}),
        status: signal.aborted ? "canceled" : passed ? "passed" : "failed",
        exitCode: code ?? 1,
        ...(stdout ? { stdout } : {}),
        ...(stderr ? { stderr } : {}),
        metadata: {
          ...(turn.error ? { error: turn.error } : {}),
          ...(turn.inaccessibleModel ? {
            failure_code: "harness_configuration_unsupported",
            failure_details: { harness: "codex-cli", model: invocation.model, reason: "model_not_in_accessible_catalog" },
            error: `Codex cannot access model "${invocation.model ?? "auto"}". Select an available model in the graph profile before resuming.`
          } : {}),
          binary,
          args,
          native_harness: {
            ...formatNativeHarnessMetadata({ harnessConfig, sessionId: nativeSessionId }),
            ...(continuations ? { continuations } : {})
          },
          ...state
        },
        transcript: { last_message_path, ...(last_message ? { last_message } : {}) },
        ...(outputJson ? { outputJson } : {})
      };
    },
    async cancel(executionId: string): Promise<void> {
      activeProcesses.get(executionId)?.abort();
    }
  };
}
