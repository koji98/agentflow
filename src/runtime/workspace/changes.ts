import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { resolveRunArtifactPaths } from "../../artifacts/paths.js";
import type { RuntimeNodeAttempt } from "../attempts.js";
import { snapshotWorkspaceForNode } from "./node-snapshot.js";
import { fingerprintFile } from "./fingerprint.js";
import { createDigest } from "../context/digests.js";
import type { RuntimeSession, WorkspaceChangeArtifacts } from "../session.js";
import type { WorkspaceBackendBinding } from "./types.js";

const execFileAsync = promisify(execFile);
const gitMaxBuffer = 100 * 1024 * 1024;

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "_") || "repo";
}

function splitNulList(value: Buffer): string[] {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value).split("\0").filter((entry) => entry.length > 0);
}

function readErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function git(
  cwd: string,
  args: string[]
): Promise<Buffer> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "buffer",
    maxBuffer: gitMaxBuffer
  });
  return result.stdout;
}

// Produce the patch and path list from one immutable tree. Git writes patch text as
// bytes: even a file it classifies as text need not contain valid UTF-8.
async function readWorkspacePatch(binding: WorkspaceBackendBinding, runRoot: string) {
  const snapshot = await snapshotWorkspaceForNode(binding.workspace_path, runRoot);
  if (snapshot.capture_error) throw new Error(snapshot.capture_error);
  const base = binding.base_commit ?? (binding.backend === "inplace" ? snapshot.head_sha : undefined);
  if (!base) throw new Error("Worktree binding is missing its launch commit.");
  const range = [base, snapshot.tree_sha, "--"];
  const [diff, raw, status] = await Promise.all([
    git(binding.workspace_path, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
      "--src-prefix=a/", "--dst-prefix=b/", "--no-renames", ...range]),
    git(binding.workspace_path, ["diff", "--raw", "-z", "--no-renames", ...range]),
    git(binding.workspace_path, ["status", "--porcelain=v2", "--ignore-submodules=none", "--untracked-files=no", "-z"])
  ]);
  const entries = splitNulList(raw);
  const changedFiles: string[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const path = entries[i + 1]!;
    if (entries[i]!.slice(1).split(" ", 2).includes("160000")) {
      const entry = snapshot.untracked_files.includes(path + "/") ? path + "/" : path;
      throw new Error(`Cannot capture Git submodule "${entry}" as a file patch.`);
    }
    changedFiles.push(path);
  }
  if (splitNulList(status).some(line => /^[12] \S+ S(?!\.\.\.)/u.test(line))) {
    throw new Error("Cannot capture changes inside a Git submodule as a file patch.");
  }
  return { diff, changedFiles, tree: snapshot.tree_sha, status: snapshot.status_text };
}

async function checkVerifiedDelivery(attempts: RuntimeNodeAttempt[], finalIds: Set<string>, tree: string) {
  const drift = new Map<string, string>();
  const ordered = [...attempts].sort((a, b) => (a.ended_at ?? "").localeCompare(b.ended_at ?? ""));
  const verified = ordered.filter(attempt => finalIds.has(attempt.execution_id) && typeof attempt.metadata.verified_tree === "string").at(-1);
  if (verified) {
    let lastTree = verified.metadata.verified_tree as string;
    const reachable = new Set([lastTree]);
    for (const later of ordered.slice(ordered.indexOf(verified) + 1)) {
      if (later.metadata.ephemeral_investigation_workspace) continue;
      const changes = later.metadata.node_workspace_changes;
      if (changes && typeof changes === "object" && "baseline_tree" in changes && "after_tree" in changes &&
          typeof changes.baseline_tree === "string" && typeof changes.after_tree === "string" &&
          changes.baseline_tree !== changes.after_tree) {
        lastTree = changes.after_tree;
        if (reachable.has(changes.baseline_tree)) reachable.add(lastTree);
      }
    }
    if (lastTree !== tree || !reachable.has(tree)) drift.set(verified.compiled_id, "workspace differs from the verified submission and subsequent node changes");
  }
  for (const attempt of attempts) {
    if (!finalIds.has(attempt.execution_id)) continue;
    const expected = attempt.metadata.verified_artifact_fingerprints;
    if (!expected || typeof expected !== "object") continue;
    for (const [name, digest] of Object.entries(expected)) {
      const path = attempt.artifacts[name];
      if (!path || await fingerprintFile(path, true).catch(() => undefined) !== digest) {
        drift.set(attempt.compiled_id, `submitted artifact "${name}" changed`);
        break;
      }
    }
  }
  return drift;
}

async function captureOneWorkspaceChange(
  runRoot: string,
  binding: WorkspaceBackendBinding,
  attempts: RuntimeNodeAttempt[],
  finalIds: Set<string>
): Promise<WorkspaceChangeArtifacts> {
  const paths = resolveRunArtifactPaths(runRoot);
  const outputDir = join(paths.workspace_changes_dir, safeSegment(binding.repo_alias));
  await mkdir(outputDir, { recursive: true });

  const status_file = join(outputDir, "status.txt");
  const diff_file = join(outputDir, "diff.patch");
  const changed_files_file = join(outputDir, "changed-files.json");

  const artifact: WorkspaceChangeArtifacts = {
    repo_alias: binding.repo_alias,
    workspace_path: binding.workspace_path,
    status_file,
    diff_file,
    changed_files_file,
    changed_files: []
  };

  try {
    const { diff, changedFiles, tree, status } = await readWorkspacePatch(binding, runRoot);
    const drift = await checkVerifiedDelivery(attempts, finalIds, tree);
    if (drift.size) {
      artifact.revalidate_nodes = [...drift.keys()];
      throw new Error("Verified delivery changed. " + [...drift].map(([node, reason]) => `${node}: ${reason}.`).join(" "));
    }

    artifact.changed_files = changedFiles;
    await Promise.all([
      writeFile(status_file, status),
      writeFile(diff_file, diff),
      writeFile(changed_files_file, `${JSON.stringify(changedFiles, null, 2)}\n`, "utf8")
    ]);
    artifact.patch_sha256 = createDigest(diff);
  } catch (error) {
    const capture_error_file = join(outputDir, "capture-error.txt");
    artifact.capture_error_file = capture_error_file;
    if (!artifact.revalidate_nodes) {
      const bound = attempts.filter(attempt => finalIds.has(attempt.execution_id) &&
        (attempt.metadata.verified_tree || attempt.metadata.verified_artifact_fingerprints));
      if (bound.length) artifact.revalidate_nodes = bound.map(attempt => attempt.compiled_id);
    }
    artifact.changed_files = [];
    await Promise.all([
      writeFile(status_file, "", "utf8"),
      writeFile(diff_file, "", "utf8"),
      writeFile(changed_files_file, "[]\n", "utf8"),
      writeFile(capture_error_file, `${readErrorMessage(error)}\n`, "utf8")
    ]);
  }

  return artifact;
}

export async function captureWorkspaceChanges(
  runRoot: string,
  bindings: WorkspaceBackendBinding[],
  session?: Pick<RuntimeSession, "attempts" | "latest_execution_by_compiled_id">
): Promise<Record<string, WorkspaceChangeArtifacts>> {
  const history = session ? [...session.attempts.by_compiled_id.values()].flat() : [];
  const finalIds = new Set(Array.from(session?.latest_execution_by_compiled_id.values() ?? [], attempt => attempt.execution_id));
  const captured = await Promise.all(bindings.map(binding =>
    captureOneWorkspaceChange(runRoot, binding, history.filter(attempt => attempt.repo_alias === binding.repo_alias), finalIds)
  ));

  return Object.fromEntries(captured.map((artifact) => [artifact.repo_alias, artifact]));
}
