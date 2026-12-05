import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AuthoredGraphDocument } from "../../src/graph/authored.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import { captureWorkspaceChanges } from "../../src/runtime/workspace/changes.js";
import { initializeWorktreeWorkspace } from "../../src/runtime/workspace/worktree.js";
import { runCompiledGraph } from "../../src/runtime/core/engine.js";
import { createPassingDeliveryHarness } from "../helpers/delivery-curation.js";
import { withNodeIntentDefaults } from "../helpers/graph.js";
const execFileAsync = promisify(execFile);
const TEST_INTENT = {
    goal: "Exercise workspace preparation and cleanup for supervised execution.",
    acceptance_criteria: ["Workspace backends create and clean up the expected repository state."]
};
async function initGitRepo(repoDir: string): Promise<void> {
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "agentflow@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Agentflow Tests"], { cwd: repoDir });
    await writeFile(join(repoDir, "README.md"), "seed\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
}
function compileGraph(document: AuthoredGraphDocument) {
    const normalized = normalizeAuthoredGraphDocument(withNodeIntentDefaults({
        intent: TEST_INTENT,
        ...document
    }));
    expect(normalized.diagnostics).toEqual([]);
    const launch = resolveLaunchConfig(normalized.document!);
    const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes);
    expect(compilation.diagnostics).toEqual([]);
    expect(compilation.compiled_graph).toBeDefined();
    return compilation.compiled_graph!;
}
async function listGitWorktrees(repoDir: string): Promise<string[]> {
    const result = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
        cwd: repoDir
    });
    return result.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length).trim());
}
async function expectWorktreeCleaned(repoDir: string, workspacePath: string): Promise<void> {
    await expect(access(workspacePath)).rejects.toThrow();
    expect(await listGitWorktrees(repoDir)).not.toContain(workspacePath);
}
function createWorkspaceDocument(workspaceBackend: "inplace" | "worktree", repos: AuthoredGraphDocument["repos"] = {
    main: {
        path: "."
    }
}): AuthoredGraphDocument {
    return {
        version: "1",
        graph_id: "workspace-backends",
        intent: TEST_INTENT,
        repos,
        defaults: {
            launch_profile: "default",
            workspace_backend: workspaceBackend
        },
        profiles: {
            default: {
                harness: "codex-cli"
            }
        },
        graph: {
            type: "sequence",
            id: "root",
            steps: [
                {
                    type: "exec",
                    id: "write_marker",
                    command: process.execPath,
                    args: [
                        "-e",
                        "require('node:fs').writeFileSync('marker.txt', 'workspace\\n')"
                    ],
                    runtime: {
                        repo: "main"
                    }
                }
            ]
        }
    };
}
describe("workspace backends", () => {
    it("delivers the executable mode and file bytes even when Git normally hides the edit", async () => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-hidden-edit-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const runRoot = join(root, "run");
            const setup = await initializeWorktreeWorkspace({ repo_sources: { main: repo }, run_root: runRoot });
            const binding = setup.repo_workspaces.main!;
            const cwd = binding.workspace_path;
            await execFileAsync("git", ["config", "core.filemode", "false"], { cwd });
            await execFileAsync("git", ["update-index", "--assume-unchanged", "README.md"], { cwd });
            await writeFile(join(cwd, "README.md"), "submitted bytes\n");
            await chmod(join(cwd, "README.md"), 0o755);
            expect((await execFileAsync("git", ["diff", "HEAD"], { cwd })).stdout).toBe("");
            const capture = (await captureWorkspaceChanges(runRoot, [binding])).main!;
            expect(capture.changed_files).toEqual(["README.md"]);
            const patch = await readFile(capture.diff_file, "utf8");
            expect(patch).toContain("new mode 100755");
            expect(patch).toContain("+submitted bytes");
        } finally { await rm(root, { recursive: true, force: true }); }
    });
    it("records a capture error for nested Git repositories before worktree cleanup", async () => {
        const root = await mkdtemp(join(tmpdir(), "agentflow-nested-git-"));
        try {
            const repo = join(root, "repo");
            await mkdir(repo);
            await initGitRepo(repo);
            const runRoot = join(root, "run");
            const setup = await initializeWorktreeWorkspace({ repo_sources: { main: repo }, run_root: runRoot });
            const binding = setup.repo_workspaces.main!;
            const nested = join(binding.workspace_path, "nested");
            await mkdir(nested);
            await initGitRepo(nested);
            const capture = async () => (await captureWorkspaceChanges(runRoot, [binding])).main!;
            const untracked = await capture();
            expect(await readFile(untracked.capture_error_file!, "utf8")).toContain("nested/");
            await execFileAsync("git", ["add", "nested"], { cwd: binding.workspace_path });
            const gitlink = await capture();
            expect(await readFile(gitlink.capture_error_file!, "utf8")).toContain('submodule "nested"');
            expect(await readFile(join(nested, "README.md"), "utf8")).toBe("seed\n");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    it("preserves a locked worktree when Git refuses cleanup", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-worktree-lock-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir);
        await initGitRepo(repoDir);
        const setup = await initializeWorktreeWorkspace({ repo_sources: { main: repoDir }, run_root: join(tempRoot, "run") });
        const workspace = setup.repo_workspaces.main!.workspace_path;
        try {
            await execFileAsync("git", ["worktree", "lock", workspace], { cwd: repoDir });
            await writeFile(join(workspace, "review.txt"), "unfinished review");
            await expect(setup.cleanup()).rejects.toThrow("Failed to clean worktree");
            expect(await readFile(join(workspace, "review.txt"), "utf8")).toBe("unfinished review");
            await execFileAsync("git", ["worktree", "unlock", workspace], { cwd: repoDir });
            await setup.cleanup();
        } finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("uses inplace workspaces directly and removes worktree registrations after a passed run", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-workspace-"));
        const repoDir = join(tempRoot, "repo");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        try {
            const inplaceRun = await runCompiledGraph({
                run_root: join(tempRoot, "run-inplace"),
                compiled_graph: compileGraph(createWorkspaceDocument("inplace")),
                repo_sources: {
                    main: repoDir
                },
                harnesses: {
                    "codex-cli": createPassingDeliveryHarness()
                }
            });
            expect(inplaceRun.outcome).toBe("passed");
            expect(await readFile(join(repoDir, "marker.txt"), "utf8")).toContain("workspace");
            await execFileAsync("git", ["checkout", "--", "marker.txt"], { cwd: repoDir }).catch(() => undefined);
            await rm(join(repoDir, "marker.txt"), { force: true });
            const worktreeRun = await runCompiledGraph({
                run_root: join(tempRoot, "run-worktree"),
                compiled_graph: compileGraph(createWorkspaceDocument("worktree")),
                repo_sources: {
                    main: repoDir
                },
                harnesses: {
                    "codex-cli": createPassingDeliveryHarness()
                }
            });
            expect(worktreeRun.outcome).toBe("passed");
            await expect(access(join(repoDir, "marker.txt"))).rejects.toThrow();
            await expectWorktreeCleaned(repoDir, worktreeRun.state.repo_workspaces.main.workspace_path);
        }
        finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("retains the failed run worktree for resume", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-workspace-failed-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run-failed");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        try {
            const run = await runCompiledGraph({
                run_root: runRoot,
                compiled_graph: compileGraph(createWorkspaceDocument("worktree")),
                repo_sources: {
                    main: repoDir
                },
                harnesses: {
                    "codex-cli": createPassingDeliveryHarness()
                },
                executors: {
                    exec: async () => ({
                        status: "failed",
                        outcome: "failed",
                        result: {
                            failed: true
                        },
                        stdout: "",
                        stderr: "boom"
                    })
                }
            });
            expect(run.outcome).toBe("failed");
            await expect(access(run.state.repo_workspaces.main.workspace_path)).resolves.toBeUndefined();
        }
        finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("retains the canceled run worktree for resume", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-workspace-canceled-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run-canceled");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        try {
            const controller = new AbortController();
            const run = await runCompiledGraph({
                run_root: runRoot,
                compiled_graph: compileGraph(createWorkspaceDocument("worktree")),
                repo_sources: {
                    main: repoDir
                },
                harnesses: {
                    "codex-cli": createPassingDeliveryHarness()
                },
                signal: controller.signal,
                executors: {
                    exec: async ({ signal }) => {
                        setTimeout(() => controller.abort(), 10);
                        if (!signal?.aborted) {
                            await new Promise<void>((resolveAbort) => {
                                signal?.addEventListener("abort", () => resolveAbort(), { once: true });
                            });
                        }
                        return {
                            status: "canceled",
                            result: {
                                canceled: true
                            },
                            stdout: "",
                            stderr: ""
                        };
                    }
                }
            });
            expect(run.outcome).toBe("canceled");
            await expect(access(run.state.repo_workspaces.main.workspace_path)).resolves.toBeUndefined();
        }
        finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("retains the worktree and reports failure when a passed run cannot capture its changes", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-workspace-cleanup-failed-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run-cleanup-failed");
        await mkdir(repoDir, { recursive: true });
        await initGitRepo(repoDir);
        try {
            const run = await runCompiledGraph({
                run_root: runRoot,
                compiled_graph: compileGraph(createWorkspaceDocument("worktree")),
                repo_sources: {
                    main: repoDir
                },
                harnesses: {
                    "codex-cli": createPassingDeliveryHarness()
                },
                executors: {
                    exec: async () => {
                        await rm(join(repoDir, ".git"), { recursive: true, force: true });
                        return {
                            status: "passed",
                            outcome: "passed",
                            result: {
                                sabotaged_cleanup: true
                            },
                            stdout: "",
                            stderr: ""
                        };
                    }
                }
            });
            const runRecord = JSON.parse(await readFile(join(runRoot, "run.json"), "utf8")) as {
                status: string;
            };
            const summary = await readFile(join(runRoot, "summary.md"), "utf8");
            expect(run.outcome).toBe("failed");
            expect(run.state.status).toBe("failed");
            expect(run.state.node_statuses.root__write_marker).toBe("passed");
            expect(runRecord.status).toBe("failed");
            const completedEvent = run.events.find((event) => event.type === "run.completed");
            expect(completedEvent).toEqual(expect.objectContaining({
                type: "run.completed",
                payload: expect.objectContaining({
                    outcome: "failed",
                    reason: expect.stringContaining("Workspace capture failed.")
                })
            }));
            expect(run.events.at(-1)?.type).toBe("delivery.package.completed");
            expect(summary).toContain("Workspace capture failed.");
            await expect(access(run.state.repo_workspaces.main.workspace_path)).resolves.toBeUndefined();
        }
        finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("ignores unused broken repo aliases during worktree initialization", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-workspace-rollback-"));
        const repoDir = join(tempRoot, "repo");
        const brokenDir = join(tempRoot, "broken");
        const runRoot = join(tempRoot, "run-rollback");
        await mkdir(repoDir, { recursive: true });
        await mkdir(brokenDir, { recursive: true });
        await initGitRepo(repoDir);
        try {
            const run = await runCompiledGraph({
                run_root: runRoot,
                compiled_graph: compileGraph(createWorkspaceDocument("worktree", {
                    main: {
                        path: "."
                    },
                    broken: {
                        path: "./broken"
                    }
                })),
                repo_sources: {
                    main: repoDir,
                    broken: brokenDir
                },
                harnesses: {
                    "codex-cli": createPassingDeliveryHarness()
                }
            });
            expect(run.outcome).toBe("passed");
            await expectWorktreeCleaned(repoDir, join(runRoot, "workspaces", "main"));
            await expect(access(join(runRoot, "workspaces", "broken"))).rejects.toThrow();
        }
        finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    }, 120000);
});
