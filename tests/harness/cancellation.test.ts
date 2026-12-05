import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";

import { createCodexCliHarness } from "../../src/runtime/harness/codex_cli.js";
import { createCursorCliHarness } from "../../src/runtime/harness/cursor_cli.js";

it.each([
  ["Codex", createCodexCliHarness],
  ["Cursor", createCursorCliHarness]
] as const)("does not launch %s if canceled during asynchronous setup", async (_, createHarness) => {
  const dir = await mkdtemp(join(tmpdir(), "agentflow-setup-cancel-"));
  try {
    const controller = new AbortController();
    const harness = createHarness({ binary: join(dir, "must-not-launch") });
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
