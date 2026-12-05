import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { createDigest } from "../../runtime/context/digests.js";
import { readExecutionManifest, readRunState } from "../../artifacts/reader.js";
import {
  createResumeCliInvocation,
  renderCommandUsageError
} from "../command_support.js";

const execFileAsync = promisify(execFile);
const gitMaxBuffer = 100 * 1024 * 1024;

function readErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
    const stdout = "stdout" in error && typeof error.stdout === "string" ? error.stdout.trim() : "";
    const message = error instanceof Error ? error.message : String(error);
    return stderr || stdout || message;
  }

  return String(error);
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    maxBuffer: gitMaxBuffer
  });
  return result.stdout;
}

async function isGitWorktreeRoot(cwd: string): Promise<boolean> {
  try {
    const [inside, prefix] = (await git(cwd, ["rev-parse", "--is-inside-work-tree", "--show-prefix"])).split(/\r?\n/u);
    return inside === "true" && prefix === "";
  } catch {
    return false;
  }
}

function pickRepoAlias(
  requestedRepoAlias: string | undefined,
  availableRepoAliases: string[]
): { repo_alias?: string; error?: string } {
  if (requestedRepoAlias) {
    return availableRepoAliases.includes(requestedRepoAlias)
      ? { repo_alias: requestedRepoAlias }
      : {
          error:
            `Run does not contain workspace changes for repo "${requestedRepoAlias}". ` +
            `Available repos: ${availableRepoAliases.join(", ") || "none"}.`
        };
  }

  if (availableRepoAliases.length === 1) {
    const repoAlias = availableRepoAliases[0];
    return repoAlias
      ? { repo_alias: repoAlias }
      : { error: "Run does not contain captured workspace changes to apply." };
  }

  return {
    error:
      availableRepoAliases.length === 0
        ? "Run does not contain captured workspace changes to apply."
        : `Run contains multiple repos (${availableRepoAliases.join(", ")}). Pass --repo <alias>.`
  };
}

export const applyCommand = {
  name: "apply",
  summary: "Apply captured workspace changes from a run back to a git repo.",
  usage:
    "agentflow apply --run-root <path/to/run-root> [--repo <alias>] [--target <path>] [--allow-dirty] [--commit-message <message>]",
  examples: [
    "agentflow apply --run-root .task-runtime/runs/<run-id>",
    "agentflow apply --run-root .task-runtime/runs/<run-id> --repo main",
    "agentflow apply --run-root .task-runtime/runs/<run-id> --commit-message 'Apply Agentflow run changes'"
  ] as const,
  optionNames: ["run-root", "repo", "target", "allow-dirty", "commit-message", "help"] as const,
  helpNotes: [
    "Applies workspace-changes/<repo>/diff.patch from the selected run.",
    "Defaults --target to the original source repo path recorded in execution_manifest.json.",
    "Refuses to apply onto a dirty target unless --allow-dirty is passed.",
    "Passing --commit-message stages the captured changed files and creates a git commit after applying."
  ] as const,
  async run(
    options: Record<string, string | boolean | string[] | undefined>,
    currentWorkingDirectory: string
  ) {
    const runRootInput = typeof options["run-root"] === "string" ? options["run-root"] : undefined;

    if (!runRootInput) {
      return {
        exitCode: 2,
        stdout: renderCommandUsageError({
          message: "Missing required option: --run-root",
          commandName: this.name,
          usage: this.usage
        })
      };
    }

    const run_root = resolve(currentWorkingDirectory, runRootInput);
    const [manifest, state] = await Promise.all([
      readExecutionManifest(run_root),
      readRunState(run_root)
    ]);
    const requestedRepoAlias = typeof options.repo === "string" ? options.repo : undefined;
    const availableRepoAliases = Object.keys(state.workspace_change_artifacts).sort();
    const picked = pickRepoAlias(requestedRepoAlias, availableRepoAliases);

    if (!picked.repo_alias) {
      return {
        exitCode: 1,
        output: {
          command: "apply",
          status: "failed",
          message: picked.error,
          run_root,
          available_repos: availableRepoAliases,
          next_steps: {
            resume: createResumeCliInvocation(run_root)
          }
        }
      };
    }

    const repo_alias = picked.repo_alias;
    const binding = manifest.repo_workspaces[repo_alias];
    const changeArtifact = state.workspace_change_artifacts[repo_alias];
    if (changeArtifact?.capture_error_file) {
      return {
        exitCode: 1,
        output: {
          command: "apply",
          status: "failed",
          message: "Workspace change capture failed. Inspect the capture error before applying changes.",
          run_root,
          repo_alias,
          capture_error_file: changeArtifact.capture_error_file
        }
      };
    }
    const target_path =
      typeof options.target === "string"
        ? resolve(currentWorkingDirectory, options.target)
        : binding?.source_path;

    if (!changeArtifact || !binding || !target_path) {
      return {
        exitCode: 1,
        output: {
          command: "apply",
          status: "failed",
          message: `Run does not record a source repo binding for repo "${repo_alias}".`,
          run_root,
          repo_alias
        }
      };
    }

    if (!await isGitWorktreeRoot(target_path)) {
      return {
        exitCode: 1,
        output: {
          command: "apply",
          status: "failed",
          message: `Target path must be the root of a Git worktree: ${target_path}`,
          run_root,
          repo_alias,
          target_path
        }
      };
    }

    const { diff_file, changed_files } = changeArtifact;

    let diff: Buffer;
    try {
      diff = await readFile(diff_file);
      if (createDigest(diff) !== changeArtifact.patch_sha256) {
        throw new Error("The patch digest does not match the runtime's captured delivery.");
      }
    } catch (error) {
      return {
        exitCode: 1,
        output: {
          command: "apply", status: "failed", message: readErrorMessage(error),
          run_root, repo_alias, target_path, diff_file
        }
      };
    }
    if (diff.length === 0) {
      return {
        exitCode: 0,
        output: {
          command: "apply",
          status: "skipped",
          message: "Captured workspace patch is empty; nothing was applied.",
          run_root,
          repo_alias,
          target_path,
          diff_file,
          changed_files
        }
      };
    }

    const commitMessage =
      typeof options["commit-message"] === "string" ? options["commit-message"].trim() : undefined;
    const allowDirty = options["allow-dirty"] === true;
    const targetStatus = await git(target_path, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all"
    ]);

    if (!allowDirty && targetStatus.trim().length > 0) {
      return {
        exitCode: 1,
        output: {
          command: "apply",
          status: "failed",
          message: "Target repo has existing changes. Commit, stash, or pass --allow-dirty before applying.",
          run_root,
          repo_alias,
          target_path,
          diff_file,
          target_status: targetStatus
        }
      };
    }

    const targetChangesToCommit = commitMessage && targetStatus && changed_files.length > 0
      ? await git(target_path, ["--literal-pathspecs", "status", "--porcelain=v1", "--untracked-files=all", "--", ...changed_files])
      : "";
    if (commitMessage && (!changed_files.length || targetChangesToCommit.trim())) {
      return {
        exitCode: 1,
        output: {
          command: "apply",
          status: "failed",
          message: "Committing the patch requires a captured file list and clean target files.",
          run_root, repo_alias, target_path
        }
      };
    }

    try {
      const apply = execFileAsync("git", ["apply", "--binary", "--whitespace=nowarn", "-"], {
        cwd: target_path, maxBuffer: gitMaxBuffer
      });
      // Git's exit status reports validation errors even when it closes stdin early.
      apply.child.stdin!.on("error", () => {}).end(diff);
      await apply;
    } catch (error) {
      return {
        exitCode: 1,
        output: {
          command: "apply",
          status: "failed",
          message: `Captured patch did not apply cleanly: ${readErrorMessage(error)}`,
          run_root,
          repo_alias,
          target_path,
          diff_file,
          changed_files
        }
      };
    }

    let commit: { sha: string; message: string } | undefined;

    if (commitMessage) {
      try {
        await git(target_path, ["--literal-pathspecs", "add", "--", ...changed_files]);
        const commitPaths = await Promise.all(changed_files.map(async (path) => {
          try {
            // A tracked file replaced by a directory needs a trailing slash for a path-limited commit.
            return (await lstat(resolve(target_path, path))).isDirectory() ? path + "/" : path;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT" || code === "ENOTDIR") return path;
            throw error;
          }
        }));
        await git(target_path, ["--literal-pathspecs", "commit", "--only", "-m", commitMessage, "--", ...commitPaths]);
        commit = { sha: (await git(target_path, ["rev-parse", "HEAD"])).trim(), message: commitMessage };
      } catch (error) {
        return {
          exitCode: 1,
          output: {
            command: "apply", status: "failed", patch_applied: true,
            message: `Patch applied, but the commit step failed: ${readErrorMessage(error)}`,
            run_root, repo_alias, target_path, diff_file, changed_files
          }
        };
      }
    }

    return {
      exitCode: 0,
      output: {
        command: "apply",
        status: "passed",
        message: commit
          ? "Captured workspace patch was applied and committed."
          : "Captured workspace patch was applied.",
        run_root,
        repo_alias,
        target_path,
        diff_file,
        changed_files,
        ...(commit ? { commit } : {})
      }
    };
  }
};
