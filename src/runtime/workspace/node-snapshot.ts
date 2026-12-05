import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

import { fingerprintFile } from "./fingerprint.js";
import type {
  NodeWorkspaceChangeArtifacts,
  NodeWorkspaceChangedFile,
  NodeWorkspaceDiff,
  NodeWorkspaceRestoreResult,
  NodeWorkspaceSnapshot
} from "./types.js";

const execFileAsync = promisify(execFile);
const gitMaxBuffer = 100 * 1024 * 1024;

function readErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function splitNulList(value: string): string[] {
  return value.split("\0").filter((entry) => entry.length > 0);
}

async function git(workspacePath: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd: workspacePath, env,
    maxBuffer: gitMaxBuffer, encoding: "buffer"
  });
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
}

async function tryGit(workspacePath: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const result = await execFileAsync("git", args, {
      cwd: workspacePath,
      maxBuffer: gitMaxBuffer
    });
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "stdout" in error &&
      "stderr" in error &&
      "code" in error
    ) {
      const raw = error as { stdout?: unknown; stderr?: unknown; code?: unknown };
      return {
        stdout: typeof raw.stdout === "string" ? raw.stdout : "",
        stderr: typeof raw.stderr === "string" ? raw.stderr : "",
        code: typeof raw.code === "number" ? raw.code : 1
      };
    }

    throw error;
  }
}

export async function snapshotWorkspaceForNode(workspacePath: string, runRoot?: string, baseline?: NodeWorkspaceSnapshot): Promise<NodeWorkspaceSnapshot> {
  const temp = await mkdtemp(join(tmpdir(), "agentflow-index-"));
  try {
    const [head, index, untracked, status, sparse] = await Promise.all([
      git(workspacePath, ["rev-parse", "HEAD"]),
      git(workspacePath, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
      git(workspacePath, ["ls-files", "--others", "--exclude-standard", "-z"]),
      git(workspacePath, ["status", "--porcelain=v1", "--untracked-files=all"]),
      tryGit(workspacePath, ["config", "--bool", "core.sparseCheckout"])
    ]);
    if (sparse.code === 0 && sparse.stdout.trim() === "true") {
      throw new Error("Sparse checkouts cannot supply a complete working tree for capture.");
    }
    // Stage only in a private index. Git retains a tree with the baseline bytes and modes, including untracked files.
    const scratchIndex = join(temp, "staged-index");
    await copyFile(index.trim(), scratchIndex);
    const opts = { cwd: workspacePath, maxBuffer: gitMaxBuffer, env: { ...process.env, GIT_INDEX_FILE: scratchIndex } };
    const indexTree = (await execFileAsync("git", ["write-tree"], opts)).stdout.trim();
    const nestedRun = runRoot && resolve(runRoot).startsWith(resolve(workspacePath) + sep) ? resolve(runRoot) : undefined;
    const excluded = nestedRun ? [`:(exclude,literal)${nestedRun.slice(resolve(workspacePath).length + 1)}`] : [];
    // A fresh index has neither stat-cache entries nor flags such as assume-unchanged or skip-worktree.
    const captureOpts = { ...opts, env: { ...opts.env, GIT_INDEX_FILE: join(temp, "worktree-index") } };
    const config = ["-c", "core.filemode=true", "-c", "core.sparseCheckout=false", "-c", "core.fsmonitor=false"];
    await execFileAsync("git", [...config, "read-tree", indexTree], captureOpts);
    // Capture raw bytes and modes before freezing the tree. Git clean filters can map distinct inputs to one blob.
    const worktree_entries: Record<string, string> = Object.create(null);
    if (baseline && !baseline.capture_error) {
      const names = async (args: string[]) => splitNulList(await git(workspacePath, [
        ...config, "--no-optional-locks", "diff", "--no-renames", "--name-only", "-z", ...args, "--", ".", ...excluded
      ], captureOpts.env));
      const [work, staged] = await Promise.all([names([baseline.tree_sha]), names(["--cached", baseline.index_sha])]);
      for (const path of new Set([...work, ...staged, ...splitNulList(untracked)])) {
        if (nestedRun && resolve(workspacePath, path).startsWith(nestedRun + sep)) continue;
        const entry = await worktreeEntry(workspacePath, path);
        if (entry !== undefined) worktree_entries[path] = entry;
      }
    }
    await execFileAsync("git", [...config, "add", "-A", "--", ".", ...excluded], captureOpts);
    const tree = await execFileAsync("git", ["write-tree"], captureOpts);
    return { head_sha: head.trim(), tree_sha: tree.stdout.trim(), index_sha: indexTree, ...(baseline ? { worktree_entries } : {}), untracked_files: splitNulList(untracked), status_text: status };
  } catch (error) {
    return { head_sha: "", tree_sha: "", index_sha: "", untracked_files: [], status_text: "", capture_error: readErrorMessage(error) };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function isSafeWorkspacePath(workspacePath: string, path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    return false;
  }
  const absolute = resolve(workspacePath, path);
  const root = resolve(workspacePath);
  return absolute === root || absolute.startsWith(`${root}${sep}`);
}

async function worktreeEntry(workspacePath: string, path: string): Promise<string | undefined> {
  if (!isSafeWorkspacePath(workspacePath, path)) return undefined;
  let parent = workspacePath;
  try {
    // The final component may itself be a symlink; ancestor symlinks would redirect cleanup.
    for (const part of path.split("/").slice(0, -1)) {
      parent = join(parent, part);
      if (!(await lstat(parent)).isDirectory()) return undefined;
    }
    return await fingerprintFile(join(workspacePath, path));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined;
  }
}

export async function diffNodeSnapshots(
  workspacePath: string,
  before: NodeWorkspaceSnapshot,
  after: NodeWorkspaceSnapshot
): Promise<NodeWorkspaceDiff> {
  const upstreamCaptureError = before.capture_error ?? after.capture_error;
  if (upstreamCaptureError) {
    return {
      status_text_after: after.status_text,
      diff_patch: "",
      changed_files: [],
      deleted_untracked: [],
      capture_error: upstreamCaptureError
    };
  }

  try {
    const args = ["--no-renames", before.tree_sha, after.tree_sha, "--"];
    const [diffPatch, status, indexNames] = await Promise.all([
      before.tree_sha === after.tree_sha ? "" : git(workspacePath, ["diff", "--binary", "--no-ext-diff", ...args]),
      before.tree_sha === after.tree_sha ? "" : git(workspacePath, ["diff", "--name-status", "-z", ...args]),
      before.index_sha === after.index_sha ? "" : git(workspacePath, ["diff", "--name-only", "--no-renames", "-z", before.index_sha, after.index_sha, "--"])
    ]);
    const beforeUntracked = new Set(before.untracked_files);
    const afterUntracked = new Set(after.untracked_files);
    const entries = splitNulList(status);
    const changes = new Map<string, NodeWorkspaceChangedFile["change_kind"]>();
    for (let index = 0; index < entries.length; index += 2) {
      const state = entries[index];
      const path = entries[index + 1]!;
      let kind: NodeWorkspaceChangedFile["change_kind"] = "tracked";
      if (state === "A" && afterUntracked.has(path)) kind = "untracked_added";
      else if (beforeUntracked.has(path)) kind = state === "D" ? "untracked_deleted" : "untracked_modified";
      changes.set(path, kind);
    }
    for (const path of splitNulList(indexNames)) if (!changes.has(path)) changes.set(path, "tracked");
    const changed = [...changes].map(([path, change_kind]) => ({ path, change_kind }));
    const deletedUntracked = changed.filter(file => file.change_kind === "untracked_deleted").map(file => file.path);
    return {
      status_text_after: after.status_text,
      diff_patch: diffPatch,
      changed_files: changed,
      deleted_untracked: deletedUntracked
    };
  } catch (error) {
    return {
      status_text_after: after.status_text,
      diff_patch: "",
      changed_files: [],
      deleted_untracked: [],
      capture_error: readErrorMessage(error)
    };
  }
}

export const nodeWorkspaceChangesDirName = "workspace-changes";

function nodeWorkspaceChangesDir(attemptDir: string): string {
  return join(attemptDir, nodeWorkspaceChangesDirName);
}

export function resolveNodeWorkspaceChangePaths(attemptDir: string): {
  dir: string;
  baseline_path: string;
  after_path: string;
  status_path: string;
  diff_patch_path: string;
  changed_files_path: string;
  capture_error_path: string;
} {
  const dir = nodeWorkspaceChangesDir(attemptDir);
  return {
    dir,
    baseline_path: join(dir, "baseline.json"),
    after_path: join(dir, "after.json"),
    status_path: join(dir, "status.txt"),
    diff_patch_path: join(dir, "diff.patch"),
    changed_files_path: join(dir, "changed-files.json"),
    capture_error_path: join(dir, "capture-error.txt")
  };
}

export async function persistNodeBaselineSnapshot(
  attemptDir: string,
  snapshot: NodeWorkspaceSnapshot
): Promise<string> {
  const paths = resolveNodeWorkspaceChangePaths(attemptDir);
  await mkdir(paths.dir, { recursive: true });
  await writeFile(paths.baseline_path, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  return paths.baseline_path;
}

export async function persistNodeWorkspaceChanges(
  attemptDir: string,
  before: NodeWorkspaceSnapshot,
  after: NodeWorkspaceSnapshot,
  diff: NodeWorkspaceDiff
): Promise<NodeWorkspaceChangeArtifacts> {
  const paths = resolveNodeWorkspaceChangePaths(attemptDir);
  await mkdir(paths.dir, { recursive: true });

  await Promise.all([
    writeFile(paths.baseline_path, `${JSON.stringify(before, null, 2)}\n`, "utf8"),
    writeFile(paths.after_path, `${JSON.stringify({ ...after, worktree_entries: Object.fromEntries(diff.changed_files.flatMap(
      ({ path }) => after.worktree_entries?.[path] !== undefined ? [[path, after.worktree_entries[path]]] : [])) }, null, 2)}\n`, "utf8"),
    writeFile(paths.status_path, diff.status_text_after, "utf8"),
    writeFile(paths.diff_patch_path, diff.diff_patch, "utf8"),
    writeFile(paths.changed_files_path, `${JSON.stringify(diff.changed_files, null, 2)}\n`, "utf8")
  ]);

  const captureError = before.capture_error ?? after.capture_error ?? diff.capture_error;
  let captureErrorPath: string | undefined;
  if (captureError) {
    captureErrorPath = paths.capture_error_path;
    await writeFile(captureErrorPath, `${captureError}\n`, "utf8");
  }

  return {
    baseline_path: paths.baseline_path,
    after_path: paths.after_path,
    status_path: paths.status_path,
    diff_patch_path: paths.diff_patch_path,
    changed_files_path: paths.changed_files_path,
    ...(captureErrorPath ? { capture_error_path: captureErrorPath } : {}),
    ...(!captureError ? { baseline_tree: before.tree_sha, after_tree: after.tree_sha } : {}),
    changed_file_count: diff.changed_files.length,
    status: captureError ? "degraded" : "captured"
  };
}

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export async function restoreNodeWorkspaceChangesFromSnapshot(options: {
  workspacePath: string;
  runRoot?: string;
  attemptDir: string;
  resultPath?: string;
}): Promise<NodeWorkspaceRestoreResult> {
  const paths = resolveNodeWorkspaceChangePaths(options.attemptDir);
  const before = parseJson<NodeWorkspaceSnapshot | undefined>(await readFile(paths.baseline_path, "utf8").catch(() => ""), undefined);
  const after = parseJson<NodeWorkspaceSnapshot | undefined>(
    await readFile(paths.after_path, "utf8").catch(() => ""), undefined);
  const changedFiles = parseJson<NodeWorkspaceChangedFile[]>(await readFile(paths.changed_files_path, "utf8").catch(() => ""), []);
  const treeId = (value: unknown): value is string => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
  const valid = before && after && [before.tree_sha, before.index_sha, after.tree_sha, after.index_sha].every(treeId);
  const ref = before?.tree_sha;
  const indexChanges = valid ? await git(options.workspacePath, [
    "diff", "--name-only", "--no-renames", "-z", before.index_sha, after.index_sha, "--"
  ]).catch(() => undefined) : undefined;
  const indexChanged = new Set(splitNulList(indexChanges ?? ""));
  const current = valid ? await snapshotWorkspaceForNode(options.workspacePath, options.runRoot) : undefined;
  const changedSinceCapture = current && after && !current.capture_error
    ? await git(options.workspacePath, ["diff", "--name-only", "--no-renames", "-z", after.tree_sha, current.tree_sha, "--"])
        .then(names => new Set(splitNulList(names)), () => undefined) : undefined;
  const cleanedFiles: string[] = [];
  const skippedFiles: NodeWorkspaceRestoreResult["skipped_files"] = [];
  const errors: string[] = [];

  for (const changed of changedFiles) {
    const saved = after?.worktree_entries?.[changed.path];
    const matchesWorkspace = changedSinceCapture && !changedSinceCapture.has(changed.path) && typeof saved === "string" && await worktreeEntry(options.workspacePath, changed.path) === saved;
    const currentIndex = matchesWorkspace && valid && indexChanges !== undefined ? await tryGit(options.workspacePath, [
      "--literal-pathspecs", "diff", "--quiet", "--cached", after.index_sha, "--", changed.path
    ]) : undefined;
    if (!before || !ref || currentIndex?.code !== 0) {
      skippedFiles.push({ path: changed.path, reason: "Current worktree or index differs from the captured after-state, or its identity is unavailable." });
      continue;
    }

    // Restore the caller's staged version separately from their working bytes.
    // Restore the worktree first, while a newly staged path is still known to Git.
    if (indexChanged.has(changed.path)) {
      const work = await tryGit(options.workspacePath, ["--literal-pathspecs", "restore", `--source=${ref}`, "--worktree", "--", changed.path]);
      const index = await tryGit(options.workspacePath, ["--literal-pathspecs", "restore", `--source=${before.index_sha}`, "--staged", "--", changed.path]);
      if (work.code || index.code) errors.push(`${changed.path}: ${work.stderr || index.stderr}`);
      else cleanedFiles.push(changed.path);
      continue;
    }
    if (changed.change_kind === "untracked_added") {
      try {
        await rm(join(options.workspacePath, changed.path), { force: true });
        cleanedFiles.push(changed.path);
      } catch (error) {
        errors.push(`${changed.path}: ${readErrorMessage(error)}`);
      }
      continue;
    }

    const result = await tryGit(options.workspacePath, ["--literal-pathspecs", "restore", `--source=${ref}`, "--worktree", "--", changed.path]);
    if (result.code === 0) {
      cleanedFiles.push(changed.path);
    } else {
      errors.push(`${changed.path}: ${result.stderr || result.stdout || `git checkout exited ${result.code}`}`);
    }
  }

  const restoreResult: NodeWorkspaceRestoreResult = {
    status: errors.length > 0
      ? "failed"
      : skippedFiles.length > 0
        ? "partial"
        : "passed",
    strategy: "restore_failed_attempt_changes",
    cleaned_files: [...new Set(cleanedFiles)].sort(),
    skipped_files: skippedFiles,
    errors
  };

  if (options.resultPath) {
    await writeFile(options.resultPath, `${JSON.stringify(restoreResult, null, 2)}\n`, "utf8");
  }

  return restoreResult;
}
