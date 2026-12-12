import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";

import { createCodexCliHarness } from "../../src/runtime/harness/codex_cli.js";

it("does not launch Codex if canceled during asynchronous setup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agentflow-setup-cancel-"));
  try {
    const controller = new AbortController();
    const harness = createCodexCliHarness({ binary: join(dir, "must-not-launch") });
    const pending = harness.run({
      runId: "run", executionId: "verifier", repoAlias: "main", repoPath: dir,
      promptKind: "outcome_verification", rubric: "Judge the response.", sandbox: "read-only", model: "auto",
      contextPacketPath: join(dir, "context.json"), contextManifestPath: join(dir, "manifest.md"),
      contextManifest: "", outputDir: join(dir, "output"), artifacts: {}, timeoutSec: 600,
      signal: controller.signal
    });
    controller.abort();
    await expect(pending).resolves.toMatchObject({ status: "canceled" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
