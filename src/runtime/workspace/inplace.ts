import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access } from "node:fs/promises";

import type { WorkspaceBackendOptions, WorkspaceSetup } from "./types.js";

const execFileAsync = promisify(execFile);

export async function initializeInplaceWorkspace(
  options: WorkspaceBackendOptions
): Promise<WorkspaceSetup> {
  const repo_workspaces = Object.fromEntries(
    await Promise.all(
      Object.entries(options.repo_sources).map(async ([repo_alias, source_path]) => {
        await access(source_path);
        const baseCommit = await execFileAsync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: source_path })
          .then(({ stdout }) => stdout.trim(), () => undefined);

        return [
          repo_alias,
          {
            repo_alias,
            source_path,
            workspace_path: source_path,
            ...(baseCommit ? { base_commit: baseCommit } : {}),
            backend: "inplace" as const
          }
        ];
      })
    )
  );

  return {
    backend: "inplace",
    repo_workspaces,
    async cleanup() {
      return;
    }
  };
}
