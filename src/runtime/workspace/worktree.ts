import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type {
  WorkspaceBackendBinding,
  WorkspaceBackendOptions,
  WorkspaceSetup
} from "./types.js";

const execFileAsync = promisify(execFile);

function readErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function removeWorktreeBinding(binding: WorkspaceBackendBinding): Promise<void> {
  try {
    await execFileAsync("git", ["worktree", "remove", "--force", binding.workspace_path], {
      cwd: binding.source_path
    });
  } catch (error) {
    // Repeated cleanup may find that Git has already removed the worktree.
    const absent = await lstat(binding.workspace_path).then(() => false, (cause: NodeJS.ErrnoException) => cause.code === "ENOENT");
    if (absent && readErrorMessage(error).includes("is not a working tree")) {
      return;
    }
    throw new Error(`Failed to clean worktree "${binding.workspace_path}" for repo "${binding.repo_alias}": ${readErrorMessage(error)}`);
  }
}

export async function cleanupWorktreeBindings(bindings: WorkspaceBackendBinding[]): Promise<void> {
  const cleanupErrors: string[] = [];

  for (const binding of [...bindings].reverse()) {
    try {
      await removeWorktreeBinding(binding);
    } catch (error) {
      cleanupErrors.push(readErrorMessage(error));
    }
  }

  if (cleanupErrors.length > 0) {
    throw new Error(cleanupErrors.join(" | "));
  }
}

export async function initializeWorktreeWorkspace(
  options: WorkspaceBackendOptions
): Promise<WorkspaceSetup> {
  const workspacesRoot = join(options.run_root, "workspaces");
  await mkdir(workspacesRoot, { recursive: true });

  const createdBindings: WorkspaceBackendBinding[] = [];

  try {
    for (const [repo_alias, source_path] of Object.entries(options.repo_sources)) {
      const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree", "--verify", "HEAD^{commit}"], { cwd: source_path });
      const [isWorktree, baseCommit] = stdout.trim().split(/\r?\n/u);
      if (isWorktree !== "true" || !baseCommit) {
        throw new Error(`Repo "${source_path}" must be a git worktree with a commit.`);
      }

      const workspace_path = join(workspacesRoot, repo_alias);
      await execFileAsync("git", ["worktree", "add", "--detach", workspace_path, baseCommit], {
        cwd: source_path
      });
      createdBindings.push({
        repo_alias,
        source_path,
        workspace_path,
        base_commit: baseCommit,
        backend: "worktree"
      });
    }
  } catch (error) {
    try {
      await cleanupWorktreeBindings(createdBindings);
    } catch (cleanupError) {
      throw new Error(
        `${readErrorMessage(error)} | Worktree rollback failed: ${readErrorMessage(cleanupError)}`
      );
    }

    throw error;
  }

  const repo_workspaces = Object.fromEntries(
    createdBindings.map((binding) => [
      binding.repo_alias,
      binding
    ])
  );

  return {
    backend: "worktree",
    repo_workspaces,
    async cleanup() {
      await cleanupWorktreeBindings(createdBindings);
    }
  };
}
