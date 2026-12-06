import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { fingerprintWorkspace } from "../../src/runtime/workspace/fingerprint.js";
import {
  diffNodeSnapshots,
  persistNodeWorkspaceChanges,
  restoreNodeWorkspaceChangesFromSnapshot,
  snapshotWorkspaceForNode
} from "../../src/runtime/workspace/node-snapshot.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

describe("node workspace snapshots", () => {
  it.each(["working copy", "index only", "directory replacement", "symlink ancestor", "missing capture"])(
    "preserves intervening %s changes during cleanup", async drift => {
      const root = await mkdtemp(join(tmpdir(), "agentflow-restore-drift-"));
      try {
        const repo = join(root, "repo"), attemptDir = join(root, "attempt");
        const parent = join(repo, "outputs"), file = join(parent, "report");
        await mkdir(parent, { recursive: true });
        await git(repo, ["init"]);
        await git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "base"]);
        if (drift === "working copy") await writeFile(file, "local baseline");
        if (drift === "index only") {
          await writeFile(file, "tracked baseline");
          await git(repo, ["add", "outputs/report"]);
        }
        const before = await snapshotWorkspaceForNode(repo);
        await writeFile(file, "worker output");
        const after = await snapshotWorkspaceForNode(repo, undefined, before);
        await persistNodeWorkspaceChanges(attemptDir, before, after, await diffNodeSnapshots(repo, before, after));
        if (drift === "working copy") await writeFile(file, "operator edit");
        if (drift === "index only") await git(repo, ["add", "outputs/report"]);
        if (drift === "directory replacement") {
          await rm(file);
          await mkdir(file);
          await writeFile(join(file, "new"), "operator file");
        }
        if (drift === "symlink ancestor") {
          await rm(parent, { recursive: true });
          await symlink(root, parent);
          // The replacement target has identical bytes. Checking only the leaf would delete it.
          await writeFile(join(root, "report"), "worker output");
        }
        if (drift === "missing capture") await rm(join(attemptDir, "workspace-changes", "after.json"));
        const restored = await restoreNodeWorkspaceChangesFromSnapshot({ workspacePath: repo, attemptDir });
        expect(restored.status).toBe("partial");
        expect(restored.skipped_files).toMatchObject([{ path: "outputs/report" }]);
        if (drift === "directory replacement") expect(await readFile(join(file, "new"), "utf8")).toBe("operator file");
        else expect(await readFile(file, "utf8")).toBe(drift === "working copy" ? "operator edit" : "worker output");
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  );
  it.each(["content drift", "Git-normalized line endings", "mode only"])(
    "leaves a %s edit made between the after-snapshot and diff persistence intact", async drift => {
      const root = await mkdtemp(join(tmpdir(), "agentflow-snapshot-race-"));
      try {
        const repo = join(root, "repo"), attempt = join(root, "attempt");
        await mkdir(repo);
        await git(repo, ["init"]);
        await writeFile(join(repo, ".gitattributes"), "report text eol=lf\n");
        const file = join(repo, "report");
        await writeFile(file, "baseline\n");
        await git(repo, ["add", "."]);
        await git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "base"]);
        const before = await snapshotWorkspaceForNode(repo);
        await writeFile(file, "worker\n");
        const after = await snapshotWorkspaceForNode(repo, undefined, before);
        const content = drift === "content drift" ? "operator\n" : drift === "Git-normalized line endings" ? "worker\r\n" : "worker\n";
        if (drift === "mode only") await chmod(file, 0o600);
        else await writeFile(file, content);
        const diff = await diffNodeSnapshots(repo, before, after);
        expect(diff.diff_patch).toContain("+worker");
        await persistNodeWorkspaceChanges(attempt, before, after, diff);
        const result = await restoreNodeWorkspaceChangesFromSnapshot({ workspacePath: repo, attemptDir: attempt });
        expect(result.status).toBe("partial");
        expect(result.skipped_files).toMatchObject([{ path: "report" }]);
        expect(await readFile(file, "utf8")).toBe(content);
        if (drift === "mode only") expect((await lstat(file)).mode & 0o777).toBe(0o600);
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  );

  it("restores failed-attempt tracked and untracked changes from a baseline snapshot", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-workspace-restore-"));
    const repoDir = join(tempRoot, "repo");
    const attemptDir = join(tempRoot, "attempt");
    await mkdir(repoDir, { recursive: true });
    await git(repoDir, ["init"]);
    await git(repoDir, ["config", "user.email", "agentflow@example.com"]);
    await git(repoDir, ["config", "user.name", "Agentflow Test"]);
    await writeFile(join(repoDir, "kept.txt"), "baseline\n", "utf8");
    await git(repoDir, ["add", "kept.txt"]);
    await git(repoDir, ["commit", "-m", "initial"]);

    // An unchanged filename forces the binding to distinguish raw bytes, Git mode and BOM-prefixed names.
    const bom = join(repoDir, "\uFEFFinput");
    await writeFile(bom, "abc");
    const fingerprint = await fingerprintWorkspace(repoDir, attemptDir);
    await writeFile(bom, "def");
    expect(await fingerprintWorkspace(repoDir, attemptDir)).not.toBe(fingerprint);
    await rm(bom);
    await writeFile(join(repoDir, "kept.txt"), "original staged\n");
    await git(repoDir, ["add", "kept.txt"]);
    await writeFile(join(repoDir, "kept.txt"), "original working\n");
    await writeFile(join(repoDir, "local.bin"), Buffer.from([0, 17]));
    await chmod(join(repoDir, "local.bin"), 0o755);
    await symlink("kept.txt", join(repoDir, "link"));

    const before = await snapshotWorkspaceForNode(repoDir);
    await writeFile(join(repoDir, "local.bin"), Buffer.from([0, 19]));
    await chmod(join(repoDir, "local.bin"), 0o644);
    await rm(join(repoDir, "link"));
    await writeFile(join(repoDir, "kept.txt"), "polluted\n", "utf8");
    await writeFile(join(repoDir, "noise.txt"), "failed attempt output\n", "utf8");
    await git(repoDir, ["add", "kept.txt"]);
    const after = await snapshotWorkspaceForNode(repoDir, undefined, before);
    const diff = await diffNodeSnapshots(repoDir, before, after);
    expect(diff.diff_patch).toContain("old mode 100755");
    expect(diff.changed_files).toContainEqual({ path: "local.bin", change_kind: "untracked_modified" });
    await persistNodeWorkspaceChanges(attemptDir, before, after, diff);

    const restored = await restoreNodeWorkspaceChangesFromSnapshot({
      workspacePath: repoDir,
      attemptDir
    });

    expect(restored.status).toBe("passed");
    expect(restored.cleaned_files).toEqual(["kept.txt", "link", "local.bin", "noise.txt"]);
    expect(await readFile(join(repoDir, "kept.txt"), "utf8")).toBe("original working\n");
    expect((await execFileAsync("git", ["show", ":kept.txt"], { cwd: repoDir })).stdout).toBe("original staged\n");
    expect(await readlink(join(repoDir, "link"))).toBe("kept.txt");
    expect(await readFile(join(repoDir, "local.bin"))).toEqual(Buffer.from([0, 17]));
    expect((await lstat(join(repoDir, "local.bin"))).mode & 0o111).toBe(0o111);
    await expect(readFile(join(repoDir, "noise.txt"), "utf8")).rejects.toThrow();

    await git(repoDir, ["config", "core.filemode", "false"]);
    await git(repoDir, ["update-index", "--assume-unchanged", "kept.txt"]);
    const baseline = await snapshotWorkspaceForNode(repoDir);
    await writeFile(join(repoDir, "kept.txt"), "hidden from git status");
    await chmod(join(repoDir, "kept.txt"), 0o755);
    const current = await snapshotWorkspaceForNode(repoDir);
    const hidden = await diffNodeSnapshots(repoDir, baseline, current);
    expect(hidden.diff_patch).toContain("hidden from git status");
    expect(hidden.diff_patch).toContain("new mode 100755");
    await rm(tempRoot, { recursive: true, force: true });
  });
});
