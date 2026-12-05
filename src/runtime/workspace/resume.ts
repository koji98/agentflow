import { access, realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, relative } from "node:path";
import { promisify } from "node:util";

import type { ExecutionManifest } from "../session.js";
import type {
  WorkspaceBackendBinding,
  WorkspaceSetup
} from "./types.js";
import { cleanupWorktreeBindings } from "./worktree.js";

const execFileAsync = promisify(execFile);

async function verifyRetainedWorktree(binding: WorkspaceBackendBinding, runRoot: string): Promise<void> {
  try {
    const [runPath, workspacePath, sourceWorktrees, sourceGitDir, workspaceRootAndGitDir] = await Promise.all([
      realpath(runRoot),
      realpath(binding.workspace_path),
      execFileAsync("git", ["worktree", "list", "--porcelain", "-z"], { cwd: binding.source_path }),
      execFileAsync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: binding.source_path }),
      execFileAsync("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], { cwd: binding.workspace_path })
    ]);
    const expectedPath = join(runPath, "workspaces", binding.repo_alias);
    const registered = sourceWorktrees.stdout.split("\0").some(field =>
      field.startsWith("worktree ") && relative(expectedPath, field.slice("worktree ".length)) === "");
    const [toplevel, gitDir] = workspaceRootAndGitDir.stdout.trimEnd().split(/\r?\n/u);
    if (workspacePath === expectedPath && registered && toplevel && gitDir &&
        await realpath(toplevel) === expectedPath && await realpath(sourceGitDir.stdout.trim()) === await realpath(gitDir)) {
      return;
    }
  } catch {
    // Report the recovery action for a missing or invalid binding below.
  }
  throw new Error(`Resume requires the retained worktree for "${binding.repo_alias}" at ${binding.workspace_path}. Restore the worktree or launch a new run.`);
}

export async function resumeWorkspaceFromManifest(
  manifest: ExecutionManifest,
  runRoot: string
): Promise<WorkspaceSetup> {
  const bindings = Object.values(manifest.repo_workspaces);

  if (manifest.workspace_backend === "inplace") {
    await Promise.all(
      bindings.map(async (binding) => {
        await access(binding.source_path);
        await access(binding.workspace_path);
      })
    );

    return {
      backend: "inplace",
      repo_workspaces: manifest.repo_workspaces,
      async cleanup() {
        return;
      }
    };
  }

  await Promise.all(bindings.map(binding => verifyRetainedWorktree(binding, runRoot)));

  return {
    backend: "worktree",
    repo_workspaces: manifest.repo_workspaces,
    async cleanup() {
      await cleanupWorktreeBindings(bindings);
    }
  };
}
