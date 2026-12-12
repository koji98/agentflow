import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { getHarnessCapabilities } from "../../graph/harness_capabilities.js";
import { createAuthorityRequest } from "../authority.js";
import { createProcessTerminationController, useProcessGroup } from "../process_control.js";
import { harnessDiagnostics } from "./diagnostics.js";
import { startSpawnBroker } from "./spawn_broker.js";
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

export interface CursorCliHarnessOptions {
  binary?: string;
  sandboxUnavailableMaxRetries?: number;
  sandboxUnavailableRetryDelayMs?: number;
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

function resolveHarnessConfig(invocation: AgentInvocation): NonNullable<AgentInvocation["harnessConfig"]> {
  if (isTrustCheckPrompt(invocation)) {
    return {
      isolation: "isolated"
    };
  }

  return invocation.harnessConfig ?? {
    isolation: "inherit_user"
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeConfigRecords(
  base: Record<string, unknown>,
  overlay: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!overlay) {
    return base;
  }

  const merged: Record<string, unknown> = { ...base };
  Object.entries(overlay).forEach(([key, value]) => {
    const baseValue = merged[key];
    merged[key] =
      isPlainRecord(baseValue) && isPlainRecord(value)
        ? mergeConfigRecords(baseValue, value)
        : value;
  });
  return merged;
}

function createCursorOutputFailure(message: string): Error {
  return new Error(`Cursor CLI structured output failed: ${message}`);
}

function isCursorSandboxUnavailable(message: string | undefined): boolean {
  return /sandbox mode is enabled but not available on this system/iu.test(message ?? "");
}

function normalizeRetryCount(value: number | undefined): number {
  return value === undefined ? 1 : Math.max(0, Math.floor(value));
}

function normalizeRetryDelayMs(value: number | undefined): number {
  return value === undefined ? 7 * 60 * 1000 : Math.max(0, Math.floor(value));
}

async function waitForRetryDelay(options: {
  delayMs: number;
  executionId: string;
  signal: AbortSignal | undefined;
  activeProcesses: Map<string, () => void>;
}): Promise<"ready" | "canceled"> {
  if (options.signal?.aborted) {
    return "canceled";
  }

  if (options.delayMs === 0) {
    return "ready";
  }

  return new Promise<"ready" | "canceled">((resolve) => {
    let settled = false;
    const finish = (result: "ready" | "canceled") => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      options.activeProcesses.delete(options.executionId);
      resolve(result);
    };
    const cancel = () => finish("canceled");
    const timer = setTimeout(() => finish("ready"), options.delayMs);

    options.activeProcesses.set(options.executionId, cancel);
    options.signal?.addEventListener("abort", cancel, { once: true });
  });
}

function normalizeCursorOutput(stdout: string, exitCode: number): {
  output_json?: Record<string, unknown>;
  last_message?: string;
  error?: string;
} {
  const output_json = parseJsonRecord(stdout);

  if (!output_json) {
    return {
      error: "stdout was not a JSON object."
    };
  }

  const subtype = typeof output_json.subtype === "string" ? output_json.subtype : undefined;
  const is_error = output_json.is_error === true;
  const result = typeof output_json.result === "string" ? output_json.result : undefined;

  if (exitCode !== 0) {
    return {
      output_json,
      ...(result ? { last_message: result } : {}),
      error: `process exited with code ${exitCode}.`
    };
  }

  if (is_error) {
    return {
      output_json,
      ...(result ? { last_message: result } : {}),
      error: "JSON envelope reported is_error=true."
    };
  }

  if (subtype && subtype !== "success") {
    return {
      output_json,
      ...(result ? { last_message: result } : {}),
      error: `JSON envelope subtype was "${subtype}", expected "success".`
    };
  }

  if (!result) {
    return {
      output_json,
      error: "JSON envelope did not include a string result field."
    };
  }

  return {
    output_json,
    last_message: result
  };
}

function mapCursorSandbox(
  sandbox: AgentInvocation["sandbox"]
): "enabled" | "disabled" {
  return sandbox === "danger-full-access" ? "disabled" : "enabled";
}

function buildCursorArgs(
  invocation: AgentInvocation,
  harnessConfig: NonNullable<AgentInvocation["harnessConfig"]>,
  prompt: string
): string[] {
  const cursorHarness = harnessConfig.cursor;
  const args = [
    "-p",
    "--output-format",
    invocation.promptKind === "agent" ? "stream-json" : "json",
    "--workspace",
    invocation.repoPath,
    "--sandbox",
    cursorHarness?.sandbox_mode ?? mapCursorSandbox(invocation.sandbox)
  ];

  if (invocation.sandbox !== "read-only") {
    args.push("--force");
  }

  if (invocation.model && invocation.model !== "auto") {
    args.push("--model", invocation.model);
  }

  if (cursorHarness?.approve_mcps === true) {
    args.push("--approve-mcps");
  }

  if (cursorHarness?.trust_workspace === true) {
    args.push("--trust");
  }

  args.push(prompt);
  return args;
}

function redactPromptArg(args: string[]): string[] {
  return args.map((arg, index) => index === args.length - 1 ? "<prompt:redacted>" : arg);
}

function cursorPermissionEntry(kind: "Read" | "Write", path: string): string {
  return `${kind}(${path})`;
}

function extractNativeSessionId(outputJson: Record<string, unknown> | undefined): string | undefined {
  const candidates = [
    outputJson?.session_id,
    outputJson?.chat_id,
    outputJson?.conversation_id
  ];
  const match = candidates.find((candidate): candidate is string =>
    typeof candidate === "string" && candidate.trim().length > 0
  );
  return match?.trim();
}

function formatNativeHarnessMetadata(options: {
  harnessConfig: NonNullable<AgentInvocation["harnessConfig"]>;
  sessionId: string | undefined;
}): Record<string, unknown> {
  return {
    harness: "cursor-cli",
    config_isolation: options.harnessConfig.isolation,
    ...(options.sessionId ? { session_id: options.sessionId } : {})
  };
}

async function createCursorConfig(
  invocation: AgentInvocation,
  harnessConfig: NonNullable<AgentInvocation["harnessConfig"]>
): Promise<{
  config_dir: string;
  cli_config_path: string;
}> {
  const executionRoot = deriveHarnessExecutionRoot(invocation.outputDir);
  const config_dir = join(invocation.outputDir, ".cursor-config");
  const cli_config_path = join(config_dir, "cli.json");
  const allow = [
    cursorPermissionEntry("Read", `${invocation.repoPath}/**`),
    cursorPermissionEntry("Read", invocation.contextPacketPath),
    cursorPermissionEntry("Read", invocation.contextManifestPath),
    cursorPermissionEntry("Read", `${executionRoot}/**`),
    ...(invocation.runtimeDir ? [cursorPermissionEntry("Read", `${invocation.runtimeDir}/**`)] : [])
  ];
  const deny =
    invocation.promptKind === "ai_check"
    || invocation.promptKind === "outcome_verification"
    || invocation.sandbox === "read-only"
      ? [
          "Write(*)",
          "Shell(*)",
          "WebFetch(*)",
          "Mcp(*:*)"
        ]
      : [];
  const writeAllow = invocation.sandbox === "read-only"
    ? []
    : [
        cursorPermissionEntry("Write", `${invocation.repoPath}/**`),
        cursorPermissionEntry("Write", `${executionRoot}/**`),
        ...(invocation.runtimeDir ? [cursorPermissionEntry("Write", `${invocation.runtimeDir}/**`)] : [])
      ];
  const declaredPermissions = harnessConfig.cursor?.permissions;
  const config = mergeConfigRecords(
    {
      version: 1,
      editor: {
        vimMode: false
      }
    },
    harnessConfig.cursor?.config
  );

  await mkdir(config_dir, { recursive: true });
  await writeFile(
    cli_config_path,
    `${JSON.stringify({
      ...config,
      permissions: {
        allow: [...allow, ...writeAllow, ...(declaredPermissions?.allow ?? [])],
        deny: [...deny, ...(declaredPermissions?.deny ?? [])]
      }
    }, null, 2)}\n`,
    "utf8"
  );

  return { config_dir, cli_config_path };
}

export function createCursorCliHarness(
  options: CursorCliHarnessOptions = {}
): HarnessAdapter {
  const active_processes = new Map<string, () => void>();
  const binary = resolveCliBinary(options.binary, "AGENTFLOW_CURSOR_CLI_BIN", "agent");

  return {
    kind: "cursor-cli",
    capabilities: getHarnessCapabilities("cursor-cli")!,
    checkReadiness() {
      return collectMissingHarnessBinaryDiagnostics(
        "cursor-cli",
        binary,
        "AGENTFLOW_CURSOR_CLI_BIN"
      );
    },
    async run(invocation: AgentInvocation): Promise<HarnessResult> {
      await mkdir(invocation.outputDir, { recursive: true });
      const harnessConfig = resolveHarnessConfig(invocation);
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
            harness: "cursor-cli"
          }
        });
      }
      const cursorConfig = harnessConfig.isolation === "isolated"
        ? await createCursorConfig(invocation, harnessConfig)
        : undefined;
      const args = buildCursorArgs(invocation, harnessConfig, prompt);
      const metadataArgs = redactPromptArg(args);
      const sandboxUnavailableMaxRetries = normalizeRetryCount(options.sandboxUnavailableMaxRetries);
      const sandboxUnavailableRetryDelayMs = normalizeRetryDelayMs(options.sandboxUnavailableRetryDelayMs);
      const deadline = invocation.timeoutSec > 0 ? Date.now() + invocation.timeoutSec * 1000 : Infinity;

      const runOnce = () => new Promise<HarnessResult>((resolve, reject) => {
        const spawnBroker = startSpawnBroker(invocation);
        const child = spawn(binary, args, {
          cwd: invocation.repoPath,
          detached: useProcessGroup,
          env: {
            ...buildHarnessSpawnEnv(invocation),
            ...(cursorConfig ? { CURSOR_CONFIG_DIR: cursorConfig.config_dir } : {})
          },
          stdio: ["ignore", "pipe", "pipe"]
        });
        const stdoutChunks: Buffer[] = [];
        const diagnostics = harnessDiagnostics(invocation);
        const termination = createProcessTerminationController(child, {
          ...invocation, timeoutSec: Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) / 1000 : 0
        });
        active_processes.set(invocation.executionId, termination.requestCancel);
        const writeStdout = (chunk: Buffer) => {
          stdoutChunks.push(chunk);
          invocation.onStdoutChunk?.(chunk.toString("utf8"));
        };
        let sessionId: string | undefined;
        if (invocation.promptKind === "agent") {
          createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => {
            const event = parseJsonRecord(line);
            if (!event) {
              diagnostics.write(Buffer.from("[cursor-cli invalid JSON event]\n"));
              return;
            }
            sessionId ??= extractNativeSessionId(event);
            if (event.type === "result") {
              writeStdout(Buffer.from(line));
              return;
            }
            // Observe the lifecycle without recording reasoning, tool arguments or results.
            if (event.type === "tool_call" || event.type === "assistant" || event.type === "thinking") {
              const command = event.type === "tool_call" && typeof event.call_id === "string" &&
                isPlainRecord(event.tool_call) && "shellToolCall" in event.tool_call
                ? { id: event.call_id, started: event.subtype !== "completed" }
                : undefined;
              termination.progress(command);
            }
            if (event.type !== "thinking") {
              const detail = { type: event.type, subtype: event.subtype, session_id: sessionId };
              diagnostics.write(Buffer.from(JSON.stringify(detail) + "\n"));
            }
          });
        } else {
          child.stdout.on("data", writeStdout);
        }
        child.stderr.on("data", diagnostics.write);
        child.on("error", async (error) => {
          termination.dispose();
          await spawnBroker.stop();
          active_processes.delete(invocation.executionId);
          reject(
            normalizeHarnessLaunchError(
              error,
              "cursor-cli",
              binary,
              "AGENTFLOW_CURSOR_CLI_BIN"
            )
          );
        });
        child.on("close", async (code) => {
          termination.dispose();
          await spawnBroker.stop();
          active_processes.delete(invocation.executionId);
          const stdout = Buffer.concat(stdoutChunks).toString("utf8");
          const stderr = diagnostics.text();
          const exitCode = typeof code === "number" ? code : 1;
          const cursorOutput = normalizeCursorOutput(stdout, exitCode);
          const nativeSessionId = sessionId ?? extractNativeSessionId(cursorOutput.output_json);
          const structuredOutputError =
            !termination.state.canceled && !termination.state.timed_out
              ? cursorOutput.error
              : undefined;
          const stderrTail = stderr.trim().split(/\r?\n/u).slice(-20).join("\n");
          const structuredOutputMessage =
            structuredOutputError && stderrTail
              ? `${structuredOutputError}\nCursor CLI stderr:\n${stderrTail}`
              : structuredOutputError;
          const authorityRequests =
            structuredOutputMessage && /authentication required|cursor agent login|cursor_api_key/iu.test(structuredOutputMessage)
              ? [
                  createAuthorityRequest({
                    kind: "missing_harness_auth",
                    source: "harness",
                    request_id: `${invocation.executionId}__missing_harness_auth`,
                    summary: "Cursor CLI requires login or CURSOR_API_KEY before this harness can run.",
                    evidence: {
                      harness: "cursor-cli"
                    }
                  })
                ]
              : [];
          const sandboxUnavailable = isCursorSandboxUnavailable(structuredOutputMessage);
          resolve({
            status:
              termination.state.canceled
                ? "canceled"
                : exitCode === 0 && !termination.state.timed_out && !structuredOutputError
                  ? "passed"
                  : "failed",
            exitCode,
            ...(stdout ? { stdout } : {}),
            ...(stderr ? { stderr } : {}),
            metadata: {
              binary,
              args: metadataArgs,
              native_harness: formatNativeHarnessMetadata({
                harnessConfig,
                sessionId: nativeSessionId
              }),
              ...(cursorConfig
                ? {
                    cursor_config_dir: cursorConfig.config_dir,
                    cursor_cli_config_path: cursorConfig.cli_config_path
                  }
                : {}),
              ...termination.state,
              ...(authorityRequests.length > 0 ? { authority_requests: authorityRequests } : {}),
              ...(sandboxUnavailable
                ? {
                    failure_code: "harness_configuration_unsupported",
                    failure_details: {
                      harness: "cursor-cli",
                      reason: "sandbox_mode_unavailable",
                      requested_sandbox: harnessConfig.cursor?.sandbox_mode ?? mapCursorSandbox(invocation.sandbox)
                    }
                  }
                : {}),
              ...(structuredOutputMessage ? { error: createCursorOutputFailure(structuredOutputMessage).message } : {})
            },
            ...(cursorOutput.last_message
              ? {
                  transcript: {
                    last_message: cursorOutput.last_message
                  }
                }
              : {}),
            ...(cursorOutput.output_json ? { outputJson: cursorOutput.output_json } : {})
          });
        });
      });

      let sandboxUnavailableRetries = 0;
      while (true) {
        if (invocation.signal?.aborted) return { status: "canceled", exitCode: 1 };
        const result = await runOnce();
        const sandboxUnavailable =
          result.metadata?.failure_code === "harness_configuration_unsupported" &&
          isPlainRecord(result.metadata.failure_details) &&
          result.metadata.failure_details.reason === "sandbox_mode_unavailable";

        if (
          sandboxUnavailable &&
          result.status !== "canceled" &&
          Date.now() + sandboxUnavailableRetryDelayMs < deadline &&
          sandboxUnavailableRetries < sandboxUnavailableMaxRetries
        ) {
          sandboxUnavailableRetries += 1;
          const waitResult = await waitForRetryDelay({
            delayMs: sandboxUnavailableRetryDelayMs,
            executionId: invocation.executionId,
            signal: invocation.signal,
            activeProcesses: active_processes
          });

          if (waitResult === "canceled") {
            return {
              status: "canceled",
              exitCode: 1,
              metadata: {
                binary,
                args: metadataArgs,
                cursor_sandbox_unavailable_retry: {
                  attempts: sandboxUnavailableRetries,
                  delay_ms: sandboxUnavailableRetryDelayMs,
                  canceled: true
                }
              }
            };
          }

          if (Date.now() >= deadline) return result;
          continue;
        }

        if (sandboxUnavailableRetries === 0) {
          return result;
        }

        return {
          ...result,
          metadata: {
            ...(result.metadata ?? {}),
            cursor_sandbox_unavailable_retry: {
              attempts: sandboxUnavailableRetries,
              delay_ms: sandboxUnavailableRetryDelayMs,
              exhausted: sandboxUnavailable
            }
          }
        };
      }
    },
    async cancel(executionId: string): Promise<void> {
      active_processes.get(executionId)?.();
    }
  };
}
