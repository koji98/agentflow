import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { resolveMilestoneStatePath } from "../artifacts/paths.js";

export const forceKillGraceMs = 500;
export const useProcessGroup = process.platform !== "win32";

// Detached groups survive a SIGKILL of the CLI. A private pipe closes even
// when the owner cannot run finally blocks. Only the owner can disarm it.
// No worker input, repository code, credentials or shell enter the guard.
const guardProgram = `
  const group = -Number(process.argv[1]);
  let released = false;
  process.stdin.on("data", () => { released = true; });
  process.stdin.on("close", () => {
    if (released) return;
    try { process.kill(group, "SIGTERM"); } catch { return; }
    setTimeout(() => {
      try { process.kill(group, "SIGKILL"); } catch {}
    }, ${forceKillGraceMs});
  });
`;

function guardOwnerLifetime(pid: number, onFailure: () => void) {
  const guard = spawn(process.execPath, ["--eval", guardProgram, String(pid)], {
    env: {}, detached: true, stdio: ["pipe", "ignore", "ignore"]
  });
  guard.once("error", onFailure);
  guard.once("exit", onFailure);
  guard.stdin.on("error", onFailure);
  return () => guard.stdin.end("released");
}

interface ProcessLimits {
  signal: AbortSignal | undefined;
  timeoutSec: number;
  idleTimeoutSec?: number | undefined;
  commandIdleTimeoutSec?: number | undefined;
  runtimeDir?: string;
  executionId?: string;
}

export interface ProcessTerminationState {
  timed_out: boolean;
  canceled: boolean;
  force_killed: boolean;
  error?: string;
}

// All callers spawn a dedicated process group on POSIX. The leader may exit while
// its descendants still own the output pipes or continue editing the workspace.
export function createProcessTerminationController(child: ChildProcess, limits: ProcessLimits) {
  const state: ProcessTerminationState = {
    timed_out: false,
    canceled: false,
    force_killed: false
  };
  let disposed = false;
  let forceKillTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  const commands = new Set<string>();
  let lastProgress = Date.now();

  function signalGroup(signal: NodeJS.Signals): boolean {
    if (useProcessGroup && child.pid) {
      try {
        return process.kill(-child.pid, signal);
      } catch {
        // The group may have gone away between exit and stream closure.
      }
    }
    return child.exitCode === null && child.signalCode === null && child.kill(signal);
  }

  function forceStop() {
    forceKillTimer = undefined;
    state.force_killed = signalGroup("SIGKILL");
    // A separately detached process can also inherit these pipes.
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  }

  function requestStop(error?: string) {
    if (disposed || state.timed_out || state.canceled) return;
    state.timed_out = error !== undefined;
    state.canceled = error === undefined;
    if (error) state.error = error;
    signalGroup("SIGTERM");
    forceKillTimer = setTimeout(forceStop, forceKillGraceMs);
  }

  function requestCancel() {
    requestStop();
  }

  function armIdleTimer() {
    const idleSeconds = commands.size ? limits.commandIdleTimeoutSec ?? limits.idleTimeoutSec : limits.idleTimeoutSec;
    if (!idleSeconds || disposed || state.timed_out || state.canceled) return;
    const remaining = lastProgress + idleSeconds * 1000 - Date.now();
    if (remaining <= 0) {
      const activity = commands.size ? " during a shell command" : "";
      requestStop(`Worker stalled${activity} after ${idleSeconds}s without native progress or a milestone update.`);
      return;
    }
    clearTimeout(idleTimer);
    idleTimer = setTimeout(async () => {
      const statePath = limits.runtimeDir && limits.executionId && resolveMilestoneStatePath(limits.runtimeDir, limits.executionId);
      const updated = statePath && await stat(statePath).catch(() => undefined);
      if (updated) lastProgress = Math.max(lastProgress, Math.min(updated.mtimeMs, Date.now()));
      armIdleTimer();
    }, remaining);
  }

  function progress(command?: { id: string; started: boolean }) {
    if (command) {
      if (command.started) commands.add(command.id);
      else commands.delete(command.id);
    }
    lastProgress = Date.now();
    armIdleTimer();
  }

  const release = useProcessGroup && child.pid
    ? guardOwnerLifetime(child.pid, () => requestStop("Process owner guard exited unexpectedly."))
    : undefined;
  const deadline = limits.timeoutSec > 0
    ? setTimeout(() => requestStop(`Process exceeded its ${limits.timeoutSec}s wall time limit.`), limits.timeoutSec * 1000)
    : undefined;
  armIdleTimer();
  child.once("exit", () => {
    if (disposed) return;
    drainTimer = setTimeout(() => requestStop("Process exited but its output pipes remained open for 5s."), 5000);
  });
  limits.signal?.addEventListener("abort", requestCancel, { once: true });
  if (limits.signal?.aborted) requestCancel();

  return {
    state,
    requestCancel,
    requestStall: (reason: string) => requestStop(reason),
    progress,
    dispose() {
      disposed = true;
      release?.();
      clearTimeout(deadline);
      clearTimeout(idleTimer);
      clearTimeout(drainTimer);
      limits.signal?.removeEventListener("abort", requestCancel);
      // A descendant using its own stdio cannot delay the leader's close event.
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceStop();
      }
    }
  };
}
