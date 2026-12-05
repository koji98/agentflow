import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { getHarnessCapabilities } from "../../graph/harness_capabilities.js";
import { builtInCodexApprovalPolicy } from "../../graph/profiles.js";
import { createProcessTerminationController } from "../process_control.js";
import { captureMcpReceipt, maxToolReceipts, type NativeToolReceipts } from "../verification/tool_receipts.js";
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
  collectMissingHarnessBinaryDiagnostics,
  normalizeHarnessLaunchError,
  renderHarnessPrompt,
  deriveHarnessExecutionRoot,
  resolveCliBinary,
  type AgentInvocation,
  type HarnessAdapter,
  type HarnessResult
} from "./types.js";

export interface CodexCliHarnessOptions {
  binary?: string;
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
  const jsonEvents = invocation.promptKind === "agent" && Object.keys(harnessConfig.codex?.mcp_servers ?? {}).length > 0;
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

export function createCodexCliHarness(
  options: CodexCliHarnessOptions = {}
): HarnessAdapter {
  const active_processes = new Map<string, () => void>();
  const binary = resolveCliBinary(options.binary, "AGENTFLOW_CODEX_CLI_BIN", "codex");

  return {
    kind: "codex-cli",
    capabilities: getHarnessCapabilities("codex-cli")!,
    checkReadiness() {
      return collectMissingHarnessBinaryDiagnostics(
        "codex-cli",
        binary,
        "AGENTFLOW_CODEX_CLI_BIN"
      );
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

      return new Promise<HarnessResult>((resolve, reject) => {
        const child = spawn(binary, args, {
          cwd: invocation.repoPath,
          env: buildCodexSpawnEnv(invocation, networkAccess, codexHome?.path),
          stdio: ["pipe", "pipe", "pipe"]
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        const termination = createProcessTerminationController(child);
        active_processes.set(invocation.executionId, () => termination.requestCancel());
        const timeout =
          invocation.timeoutSec > 0
            ? setTimeout(() => {
                termination.requestTimeout();
              }, invocation.timeoutSec * 1000)
            : undefined;
        const onAbort = () => {
          termination.requestCancel();
        };

        invocation.signal?.addEventListener("abort", onAbort, { once: true });
        const writeStdout = (chunk: Buffer) => {
          stdoutChunks.push(chunk);
          invocation.onStdoutChunk?.(chunk.toString("utf8"));
        };
        const writeStderr = (chunk: Buffer) => {
          stderrChunks.push(chunk);
          invocation.onStderrChunk?.(chunk.toString("utf8"));
        };
        const receipts: NativeToolReceipts = {
          runId: invocation.runId, executionId: invocation.executionId, calls: [], omitted: 0
        };
        let threadId: string | undefined;
        let lastAssistantMessage: string | undefined;
        let turnCompleted = false;
        let turnError: string | undefined;
        if (jsonEvents) {
          // Keep diagnostics separate from the final answer. Strip raw MCP payloads
          // before any chunk reaches live observers or the persisted transcript.
          createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
            const event = parseJsonRecord(line);
            if (!event) {
              writeStderr(Buffer.from("[codex-cli invalid JSON event]\n"));
              return;
            }
            if (event.type === "thread.started" && typeof event.thread_id === "string") threadId = event.thread_id;
            if (event.type === "turn.completed") turnCompleted = true;
            if (event.type === "turn.failed") {
              const message = (event.error as { message?: unknown } | undefined)?.message;
              if (typeof message === "string") turnError = message.slice(0, 1000);
            }
            const item = event.item as Record<string, unknown> | undefined;
            if (event.type === "item.completed") {
              lastAssistantMessage = item?.type === "agent_message" && typeof item.text === "string" ? item.text : undefined;
            }
            if (item?.type === "mcp_tool_call") {
              const receipt = event.type === "item.completed" && captureMcpReceipt(item);
              if (!receipt) return;
              if (receipts.calls.length < maxToolReceipts) receipts.calls.push(receipt);
              else receipts.omitted++;
              line = JSON.stringify({ type: item.type, server: receipt.server, tool: receipt.tool, status: receipt.status });
            } else if (item && !["agent_message", "command_execution", "error"].includes(String(item.type))) {
              line = JSON.stringify({ type: event.type, item_type: item.type, status: item.status });
            }
            writeStderr(Buffer.from((line.length > 8192 ? line.slice(0, 8192) + " [truncated]" : line) + "\n"));
          });
        } else {
          child.stdout.on("data", writeStdout);
        }
        child.stderr.on("data", writeStderr);
        child.stdin.on("error", (error: NodeJS.ErrnoException) => {
          stderrChunks.push(Buffer.from(`\n[codex-cli stdin error] ${error.message}\n`));
        });
        child.on("error", (error) => {
          if (timeout) {
            clearTimeout(timeout);
          }

          termination.dispose();
          spawnBroker.stop();
          void cleanupIsolatedCodexHome(codexHome);
          invocation.signal?.removeEventListener("abort", onAbort);
          active_processes.delete(invocation.executionId);
          reject(
            normalizeHarnessLaunchError(
              error,
              "codex-cli",
              binary,
              "AGENTFLOW_CODEX_CLI_BIN"
            )
          );
        });
        child.on("close", async (code) => {
          if (timeout) {
            clearTimeout(timeout);
          }

          termination.dispose();
          spawnBroker.stop();
          const cleanupWarning = await cleanupIsolatedCodexHome(codexHome);
          invocation.signal?.removeEventListener("abort", onAbort);
          active_processes.delete(invocation.executionId);
          const stderr = [
            Buffer.concat(stderrChunks).toString("utf8"),
            cleanupWarning
          ].filter(Boolean).join("\n");
          let last_message: string | undefined;

          try {
            last_message = await readFile(last_message_path, "utf8");
          } catch {
            last_message = undefined;
          }

          if (!last_message && turnCompleted) last_message = lastAssistantMessage;
          if (jsonEvents && last_message) writeStdout(Buffer.from(last_message));
          const stdout = Buffer.concat(stdoutChunks).toString("utf8");
          const output_json = parseJsonRecord(last_message) ?? parseJsonRecord(stdout);
          const stdout_json = parseJsonRecord(stdout);
          const nativeSessionId = threadId ?? extractNativeSessionId(output_json, stdout_json);

          resolve({
            ...(receipts.calls.length ? { toolReceipts: receipts } : {}),
            status:
              termination.state.canceled
                ? "canceled"
                : code === 0 && !termination.state.timed_out
                  ? "passed"
                  : "failed",
            exitCode: typeof code === "number" ? code : 1,
            ...(stdout ? { stdout } : {}),
            ...(stderr ? { stderr } : {}),
            metadata: {
              ...(turnError ? { error: turnError } : {}),
              binary,
              args,
              native_harness: formatNativeHarnessMetadata({
                harnessConfig,
                sessionId: nativeSessionId
              }),
              timed_out: termination.state.timed_out,
              force_killed: termination.state.force_killed
            },
            transcript: {
              last_message_path,
              ...(last_message ? { last_message } : {})
            },
            ...(output_json ? { outputJson: output_json } : {})
          });
        });

        child.stdin.end(prompt);
      });
    },
    async cancel(executionId: string): Promise<void> {
      active_processes.get(executionId)?.();
    }
  };
}
