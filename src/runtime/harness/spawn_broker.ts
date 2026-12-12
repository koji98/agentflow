import { spawn, type ChildProcess } from "node:child_process";
import { constants, mkdirSync } from "node:fs";
import { open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AgentInvocation } from "./types.js";
import { helperTimeoutSeconds } from "../../graph/profiles.js";
import { createProcessTerminationController, useProcessGroup } from "../process_control.js";
import {
  decideAfCommand,
  normalizeAfCommandPolicy,
  type AfCommandPolicy
} from "../af_command_policy.js";

interface HelperSession {
  agent_id: string;
  status: string;
  started_at?: string;
  parent_metadata_path?: string;
  artifacts?: Record<string, string>;
}

interface AfBrokerRequest {
  id: string;
  argv: string[];
  cwd?: string;
  stdin_path?: string;
}

interface RuntimeMetadataForPolicy {
  af_command_policy?: AfCommandPolicy;
}

function helperArtifactName(session: HelperSession): string {
  return Object.keys(session.artifacts ?? {})[0] ?? "helper-report.md";
}

async function readHelperSession(path: string): Promise<HelperSession | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as HelperSession;
  } catch {
    return undefined;
  }
}

async function readRequestFile(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("The broker expects a regular file.");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function readAfPolicy(metadataPath: string | undefined): Promise<AfCommandPolicy> {
  if (!metadataPath) {
    return "worker";
  }

  try {
    const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as RuntimeMetadataForPolicy;
    return normalizeAfCommandPolicy(metadata.af_command_policy);
  } catch {
    return "worker";
  }
}

export function startSpawnBroker(invocation: AgentInvocation, envOverrides: NodeJS.ProcessEnv = {}): { stop(): Promise<void> } {
  const runtimeDir = invocation.runtimeDir;
  const afRunner = invocation.toolEnv?.AGENTFLOW_AF_RUNNER;
  const afCli = invocation.toolEnv?.AGENTFLOW_AF_CLI;
  const afBrokerDir = invocation.toolEnv?.AGENTFLOW_AF_BROKER_DIR;

  if (!runtimeDir || !afRunner || !afCli) {
    return { async stop() {} };
  }
  const runtimeDirValue = runtimeDir;
  const afRunnerValue = afRunner;
  const afCliValue = afCli;
  const afBrokerDirValue = afBrokerDir;

  if (afBrokerDirValue) {
    // Sandboxed clients write requests; only the host creates responses.
    mkdirSync(join(afBrokerDirValue, "requests"), { recursive: true });
    mkdirSync(join(afBrokerDirValue, "responses"), { recursive: true });
  }

  const launched = new Set<string>();
  const handledAfRequests = new Set<string>();
  const children = new Map<ChildProcess, Promise<void>>();
  const lifetime = new AbortController();
  let stopped = false;

  function ownChild(child: ChildProcess) {
    const termination = createProcessTerminationController(child, {
      signal: lifetime.signal,
      // The helper has its own limit. Allow it to publish the failure record.
      timeoutSec: Math.min(invocation.timeoutSec || helperTimeoutSeconds, helperTimeoutSeconds + 5)
    });
    children.set(child, new Promise(resolve => {
      child.once("close", () => {
        termination.dispose();
        children.delete(child);
        resolve();
      });
    }));
  }

  async function runAfBrokerRequest(request: AfBrokerRequest): Promise<void> {
    if (!afBrokerDirValue || handledAfRequests.has(request.id)) {
      return;
    }

    handledAfRequests.add(request.id);
    const responsePath = join(afBrokerDirValue, "responses", `${request.id}.json`);
    const rejectRequest = (message: string) => writeFile(responsePath, JSON.stringify({
      exit_code: 2,
      stdout: `${JSON.stringify({ command: "af", status: "failed", message }, null, 2)}\n`,
      stderr: ""
    }), "utf8");
    if (!Array.isArray(request.argv) || !request.argv.every((arg) => typeof arg === "string" && !arg.includes("\0"))) {
      await rejectRequest("af broker expects string arguments.");
      return;
    }
    const policy = await readAfPolicy(invocation.toolEnv?.AGENTFLOW_RUNTIME_METADATA);
    const commandDecision = decideAfCommand(request.argv, policy);
    if (!commandDecision.allowed) {
      await rejectRequest(commandDecision.reason ?? "af command is not allowed by this runtime policy.");
      return;
    }

    let stdin: Buffer = Buffer.alloc(0);
    if (request.stdin_path !== undefined) {
      const stdinPath = join(afBrokerDirValue, "requests", `${request.id}.stdin`);
      if (request.stdin_path !== stdinPath) {
        await rejectRequest("af broker stdin_path must identify this request's stdin file.");
        return;
      }
      try {
        stdin = await readRequestFile(stdinPath);
      } catch {
        await rejectRequest("af broker could not read this request's stdin file.");
        return;
      }
    }

    if (stopped) return;
    const result = await new Promise<{
      exit_code: number;
      stdout: string;
      stderr: string;
      error?: string;
    }>((resolveResult) => {
      const child = spawn(
        afRunnerValue,
        [afCliValue, ...request.argv],
        {
          cwd: invocation.repoPath,
          detached: useProcessGroup,
          env: {
            ...process.env,
            ...invocation.toolEnv,
            ...envOverrides,
            AGENTFLOW_AF_BROKER_CHILD: "1"
          },
          stdio: ["pipe", "pipe", "pipe"]
        }
      );
      ownChild(child);
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.on("error", (error) => {
        resolveResult({
          exit_code: 127,
          stdout: "",
          stderr: "",
          error: error instanceof Error ? error.message : String(error)
        });
      });
      child.on("close", (code) => {
        resolveResult({
          exit_code: typeof code === "number" ? code : 1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8")
        });
      });
      child.stdin.on("error", error => stderrChunks.push(Buffer.from(error.message)));
      child.stdin.end(stdin);
    });

    if (!stopped) await writeFile(responsePath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }

  async function pollAfBroker(): Promise<void> {
    if (!afBrokerDirValue || stopped) {
      return;
    }

    const requestsDir = join(afBrokerDirValue, "requests");
    let entries: string[];
    try {
      entries = await readdir(requestsDir);
    } catch {
      return;
    }

    for (const entry of entries.filter((candidate) => candidate.endsWith(".json")).sort()) {
      const requestId = entry.replace(/\.json$/u, "");
      if (handledAfRequests.has(requestId)) {
        continue;
      }
      const request = await readRequestFile(join(requestsDir, entry))
        .then((content) => JSON.parse(content.toString("utf8")) as AfBrokerRequest)
        .catch(() => undefined);
      if (!request || request.id !== requestId || stopped) {
        continue;
      }
      try {
        await runAfBrokerRequest(request);
      } catch (error) {
        if (!stopped) throw error;
      }
    }
  }

  async function poll(): Promise<void> {
    if (stopped) {
      return;
    }

    await pollAfBroker();

    const helpersDir = join(runtimeDirValue, "helpers");
    let entries: string[];
    try {
      entries = await readdir(helpersDir);
    } catch {
      return;
    }

    await Promise.all(entries.map(async (entry) => {
      if (launched.has(entry)) {
        return;
      }

      const sessionPath = join(helpersDir, entry, "session.json");
      const session = await readHelperSession(sessionPath);
      if (stopped || launched.has(entry) || !session || session.status !== "starting" || session.started_at ||
          !session.parent_metadata_path || session.parent_metadata_path !== invocation.toolEnv?.AGENTFLOW_RUNTIME_METADATA) {
        return;
      }

      launched.add(entry);
      const child = spawn(
        afRunnerValue,
        [
          afCliValue,
          "_helper-run",
          "--metadata",
          session.parent_metadata_path,
          "--helper",
          session.agent_id,
          "--artifact",
          helperArtifactName(session)
        ],
        {
          cwd: invocation.repoPath,
          detached: useProcessGroup,
          stdio: "ignore",
          env: {
            ...process.env,
            ...envOverrides,
            AGENTFLOW_RUNTIME_METADATA: session.parent_metadata_path,
            AGENTFLOW_INTERNAL_HELPER_RUN: "1"
          }
        }
      );
      ownChild(child);
      child.on("error", error => invocation.onStderrChunk?.(`Helper ${session.agent_id} launch failed. ${error.message}\n`));
    }));
  }

  const timer = setInterval(() => {
    void poll();
  }, 250);
  void poll();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      lifetime.abort();
      await Promise.all(children.values());
      if (afBrokerDirValue) {
        await rm(afBrokerDirValue, { recursive: true, force: true }).catch(error => {
          invocation.onStderrChunk?.(`Broker directory cleanup failed. ${error.message}\n`);
        });
      }
    }
  };
}
