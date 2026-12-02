import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createRunOwnerRecord, isRecordedRunOwnerActive, RunWriteLock } from "../../src/artifacts/owner.js";

describe("run owner records", () => {
  it("releases exclusive ownership when another process is killed", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentflow-owner-"));
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { RunWriteLock } from "./src/artifacts/owner.ts";
      const lock = await RunWriteLock.tryAcquire(process.argv[1]);
      process.send(Boolean(lock));
      setInterval(() => {}, 1000);
    `, root], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const closed = once(child, "exit");
    try {
      const [acquired] = await Promise.race([once(child, "message"), closed]);
      expect(acquired).toBe(true);
      expect(await RunWriteLock.tryAcquire(root)).toBeUndefined();
      child.kill("SIGKILL");
      await closed;
      using recovered = await RunWriteLock.tryAcquire(root);
      expect(recovered).toBeDefined();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects mutation of another run root or use of a released lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentflow-owner-"));
    try {
      const lock = await RunWriteLock.tryAcquire(root);
      expect(lock).toBeDefined();
      try {
        expect(() => lock!.assertHeldFor(root)).not.toThrow();
        expect(() => lock!.assertHeldFor(join(root, "another-run"))).toThrow("A write lock is required");
      } finally {
        lock![Symbol.dispose]();
      }
      expect(() => lock!.assertHeldFor(root)).toThrow("A write lock is required");
      using reacquired = await RunWriteLock.tryAcquire(root);
      expect(reacquired).toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports invalid owner records as indeterminate", async () => {
    await expect(isRecordedRunOwnerActive({})).resolves.toBeUndefined();
    await expect(isRecordedRunOwnerActive({ owner_pid: -1 })).resolves.toBeUndefined();
  });

  it("reports foreign-host owners as inactive without probing the process", async () => {
    await expect(
      isRecordedRunOwnerActive({
        owner_pid: process.pid,
        owner_hostname: `not-${hostname()}`
      })
    ).resolves.toBe(false);
  });

  it("recognizes the current process owner record as active", async () => {
    const owner = await createRunOwnerRecord(process.pid);

    await expect(isRecordedRunOwnerActive(owner)).resolves.toBe(true);
  });

  it("recognizes a reachable process without a start fingerprint as active", async () => {
    await expect(
      isRecordedRunOwnerActive({
        owner_pid: process.pid,
        owner_hostname: hostname()
      })
    ).resolves.toBe(true);
  });

  it("reports an unreachable local process as inactive", async () => {
    await expect(
      isRecordedRunOwnerActive({
        owner_pid: 999_999_999,
        owner_hostname: hostname()
      })
    ).resolves.toBe(false);
  });

  it("treats a live pid with mismatched start time as inactive", async () => {
    const owner = await createRunOwnerRecord(process.pid);

    await expect(
      isRecordedRunOwnerActive({
        ...owner,
        owner_started_at: `${owner.owner_started_at ?? "unknown-start"} mismatch`
      })
    ).resolves.toBe(owner.owner_started_at ? false : undefined);
  });

  it("creates owner records without a start fingerprint for invalid pids", async () => {
    await expect(createRunOwnerRecord(-1)).resolves.toMatchObject({
      owner_pid: -1,
      owner_hostname: hostname()
    });
  });
});
