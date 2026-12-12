import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthoredGraphDocument } from "../../src/graph/authored.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import type { CompiledAgentNode, ResolvedTool } from "../../src/graph/compiled.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import { validateAuthoredGraphDocument } from "../../src/graph/validate.js";
import type { ResolvedPlugin } from "../../src/plugins/workflows.js";
import { runCompiledGraph } from "../../src/runtime/core/engine.js";
import { getHarnessCapabilities } from "../../src/graph/harness_capabilities.js";
import { buildHarnessSpawnEnv, formatToolContract, renderHarnessPrompt } from "../../src/runtime/harness/types.js";
import { withoutParentExecutionBindings } from "../../src/runtime/tools/environment.js";
import type { AgentInvocation, HarnessAdapter } from "../../src/runtime/harness/types.js";
import { collectMissingToolCredentialAuthorityRequests, prepareAgentTools } from "../../src/runtime/tools/setup.js";
import { markInvocationRuntimeReady, projectCoverage } from "../helpers/agentflow-runtime.js";
import { createPassingDeliveryHarness } from "../helpers/delivery-curation.js";
import { withNodeIntentDefaults } from "../helpers/graph.js";
const execFileAsync = promisify(execFile);
async function initGitRepo(repoDir: string): Promise<void> {
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "agentflow@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Agentflow Tests"], { cwd: repoDir });
    await writeFile(join(repoDir, "README.md"), "seed\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
}
async function writeExecutable(path: string, body: string): Promise<void> {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, body, "utf8");
    await chmod(path, 0o755);
}
function passingVerifierResponse(invocation: AgentInvocation): Awaited<ReturnType<HarnessAdapter["run"]>> {
    return {
        status: "passed",
        exitCode: 0,
        transcript: {
            last_message: [
                "```json",
                JSON.stringify({
                    passed: true,
                    summary: "Test verifier accepts all agent outputs.",
                    ...projectCoverage(invocation),
                    findings: [],
                    blockers: []
                }, null, 2),
                "```"
            ].join("\n")
        }
    };
}
function findAgentNode(compiledNodes: {
    authored_id: string;
}[], authoredId: string): CompiledAgentNode {
    const node = compiledNodes.find((candidate) => candidate.authored_id === authoredId);
    if (!node) {
        throw new Error(`compiled agent node "${authoredId}" not found`);
    }
    return node as unknown as CompiledAgentNode;
}
function buildPluginFixture(pluginRoot: string, pluginToolPath: string, toolOverrides: Partial<ResolvedPlugin["manifest"]["tools"][string]> = {}, manifestOverrides: Partial<ResolvedPlugin["manifest"]> = {}): ResolvedPlugin {
    return {
        alias: "babysit",
        kind: "git",
        source: ".",
        ref: "HEAD",
        commit: "deadbeef",
        manifest_digest: "digest",
        root: pluginRoot,
        manifest: {
            schema: "agentflow.plugin/1",
            id: "babysit",
            version: "1.0.0",
            workflows: {},
            ...manifestOverrides,
            tools: {
                poll: {
                    executable: pluginToolPath,
                    description: "Poll a PR.",
                    config_schema: {},
                    ...toolOverrides
                }
            }
        }
    };
}
describe("plugin tool compilation", () => {
    let tempRoot: string;
    let pluginRoot: string;
    let pluginToolPath: string;
    let pluginAbsoluteToolPath: string;
    let resolvedPlugins: ResolvedPlugin[];
    beforeEach(async () => {
        tempRoot = await mkdtemp(join(tmpdir(), "agentflow-tools-compile-"));
        pluginRoot = join(tempRoot, "plugins/babysit");
        pluginToolPath = "scripts/poll.sh";
        pluginAbsoluteToolPath = join(pluginRoot, pluginToolPath);
        await writeExecutable(pluginAbsoluteToolPath, "#!/usr/bin/env bash\necho poll\n");
        resolvedPlugins = [buildPluginFixture(pluginRoot, pluginToolPath)];
    });
    afterEach(async () => {
        await rm(tempRoot, { recursive: true, force: true });
    });
    function compileWith(document: AuthoredGraphDocument) {
        const normalized = normalizeAuthoredGraphDocument({
            intent: {
                goal: `Compile tools for ${document.graph_id}.`,
                acceptance_criteria: ["Plugin tools obey their config and credential policy."]
            },
            ...withNodeIntentDefaults(document)
        });
        expect(normalized.diagnostics).toEqual([]);
        const launch = resolveLaunchConfig(normalized.document!);
        return compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes, { graph_dir: tempRoot, resolved_plugins: resolvedPlugins });
    }
    it("attaches no tools when an agent declares none and the graph has no tool references", () => {
        const compilation = compileWith({
            version: "1",
            graph_id: "tools-no-tools",
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "agent",
                        id: "draft",
                        intent: {
                            goal: "Draft something.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        }
                    }
                ]
            }
        });
        expect(compilation.diagnostics).toEqual([]);
        const draft = findAgentNode(compilation.compiled_graph!.nodes, "draft");
        expect(draft.tools).toEqual([]);
    });
    it("namespaces plugin tools and exposes the granted executable and its observer", () => {
        resolvedPlugins = [buildPluginFixture(pluginRoot, pluginToolPath, { operation_status: "scripts/observe.sh" })];
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-plugin-graph-scope",
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                pr_poll: {
                    ref: "babysit/poll"
                }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "agent",
                        id: "watch",
                        intent: {
                            goal: "Watch the PR.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        },
                        support: {
                            tools: [{ ref: "pr_poll" }]
                        }
                    }
                ]
            }
        };
        const compilation = compileWith(document);
        expect(compilation.diagnostics).toEqual([]);
        const watch = findAgentNode(compilation.compiled_graph!.nodes, "watch");
        const pollTool = watch.tools.find((tool: ResolvedTool) => tool.source.kind === "plugin");
        expect(pollTool?.callable_name).toBe("babysit-poll");
        expect(pollTool?.executable_path).toBe(pluginAbsoluteToolPath);
        expect(pollTool?.operation_status_path).toBe(join(pluginRoot, "scripts/observe.sh"));
        if (pollTool?.source.kind !== "plugin") {
            throw new Error("expected plugin source");
        }
        expect(pollTool.source.alias).toBe("babysit");
        expect(pollTool.source.tool).toBe("poll");
        expect(pollTool.source.plugin_root).toBe(pluginRoot);
        expect(pollTool.source.declared_at).toBe("registry");
    });
    it("supports inline graph and agent-scoped plugin tool configuration", () => {
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-plugin-agent-scope",
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                graph_poll: {
                    ref: "babysit/poll",
                    config: { mode: "graph" }
                },
                refine_poll: {
                    ref: "babysit/poll",
                    alias: "babysit-poll-refine",
                    config: { mode: "agent", verbosity: "high" }
                }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "agent",
                        id: "draft",
                        intent: {
                            goal: "Draft.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        },
                        support: {
                            tools: [{ ref: "graph_poll" }]
                        }
                    },
                    {
                        type: "agent",
                        id: "refine",
                        intent: {
                            goal: "Refine.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        },
                        support: {
                            tools: [{ ref: "refine_poll" }]
                        }
                    }
                ]
            }
        };
        const compilation = compileWith(document);
        expect(compilation.diagnostics).toEqual([]);
        const draft = findAgentNode(compilation.compiled_graph!.nodes, "draft");
        const refine = findAgentNode(compilation.compiled_graph!.nodes, "refine");
        const draftPoll = draft.tools.find((tool) => tool.callable_name === "babysit-poll");
        const refinePoll = refine.tools.find((tool) => tool.callable_name === "babysit-poll-refine");
        expect(draftPoll?.config).toEqual({ mode: "graph" });
        expect(refinePoll?.config).toEqual({ mode: "agent", verbosity: "high" });
    });
    it("validates inline plugin tool config schemas and rejects secret-looking config keys", async () => {
        resolvedPlugins = [buildPluginFixture(pluginRoot, pluginToolPath, {
                config_schema: {
                    type: "object",
                    required: ["mode"],
                    additionalProperties: false,
                    properties: {
                        mode: { type: "string" }
                    }
                }
            })];
        const baseDocument: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-config-schema-policy",
            intent: {
                goal: "Validate plugin tool configuration policy."
            },
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                tool_1: { ref: "babysit/poll" }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [{ type: "agent", id: "use_tool", intent: {
                            goal: "Use tool.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        }, support: { tools: [{ ref: "tool_1" }] } }]
            }
        };
        await expect(validateAuthoredGraphDocument(withNodeIntentDefaults({
            ...baseDocument,
            tools: { tool_1: { ref: "babysit/poll", config: { token: "ghp_should_not_be_here" } } }
        }), { resolved_plugins: resolvedPlugins })).resolves.toEqual(expect.arrayContaining([
            expect.objectContaining({
                path: "$.tools.tool_1.config.token",
                message: expect.stringContaining("looks secret-bearing")
            }),
            expect.objectContaining({
                path: "$.tools.tool_1.config.mode",
                message: expect.stringContaining("missing required")
            }),
            expect.objectContaining({
                path: "$.tools.tool_1.config.token",
                message: expect.stringContaining("does not allow")
            })
        ]));
        const diagnostics = await validateAuthoredGraphDocument(withNodeIntentDefaults({
            ...baseDocument,
            tools: { tool_1: { ref: "babysit/poll", config: { mode: "watch" } } }
        }), { resolved_plugins: resolvedPlugins });
        expect(diagnostics).toEqual([]);
    });
    it("compiles plugin credential requirements into an explicit graph credential contract", () => {
        resolvedPlugins = [
            buildPluginFixture(pluginRoot, pluginToolPath, { credentials: ["github"] }, {
                credentials: {
                    github: {
                        description: "GitHub API access for PR status.",
                        fields: {
                            token: {
                                secret: true,
                                required: true,
                                description: "GitHub token with read access."
                            },
                            host: {
                                secret: false,
                                required: false,
                                default: "api.github.com"
                            }
                        }
                    }
                }
            })
        ];
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-credentials-contract",
            repos: { main: { path: "." } },
            intent: {
                goal: "Use a secret-backed PR polling tool.",
                acceptance_criteria: ["The credential contract is compiled without exposing values."]
            },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                pr_poll: { ref: "babysit/poll" }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [{ type: "agent", id: "watch", intent: {
                            goal: "Watch the PR.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        }, support: { tools: [{ ref: "pr_poll" }] } }]
            }
        };
        const compilation = compileWith(document);
        expect(compilation.diagnostics).toEqual([]);
        const watch = findAgentNode(compilation.compiled_graph!.nodes, "watch");
        expect(watch.tools[0]?.credentials).toEqual(["github"]);
        expect(compilation.compiled_graph!.credential_specs).toEqual({
            github: {
                description: "GitHub API access for PR status.",
                fields: {
                    token: {
                        secret: true,
                        required: true,
                        description: "GitHub token with read access."
                    },
                    host: {
                        secret: false,
                        required: false,
                        default: "api.github.com"
                    }
                }
            }
        });
    });
    it("allows read-only agents to receive declared tools and relies on description for operator-facing risk", async () => {
        resolvedPlugins = [buildPluginFixture(pluginRoot, pluginToolPath)];
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-read-only-policy",
            repos: { main: { path: "." } },
            intent: {
                goal: "Inspect without mutating.",
                acceptance_criteria: ["No write-capable tool is exposed."]
            },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli", sandbox: "read-only" } },
            tools: {
                pr_poll: { ref: "babysit/poll" }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [{ type: "agent", id: "inspect", intent: {
                            goal: "Inspect only.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        }, support: { tools: [{ ref: "pr_poll" }] } }]
            }
        };
        await expect(validateAuthoredGraphDocument(withNodeIntentDefaults(document), { resolved_plugins: resolvedPlugins }))
            .resolves.toEqual([]);
        const compilation = compileWith(document);
        const inspect = findAgentNode(compilation.compiled_graph!.nodes, "inspect");
        expect(inspect.tools.map((tool) => tool.callable_name)).toEqual(["babysit-poll"]);
    });
    it("rejects managed tool grants on AI check nodes", async () => {
        resolvedPlugins = [buildPluginFixture(pluginRoot, pluginToolPath)];
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-ai-check-policy",
            repos: { main: { path: "." } },
            intent: {
                goal: "Validate managed tool prompt surfaces.",
                acceptance_criteria: ["Managed tools are only exposed to agent nodes."]
            },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                pr_poll: { ref: "babysit/poll" }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [{ type: "check", check_kind: "ai", id: "semantic_review", rubric: "Return JSON only.", intent: {
                            goal: "Review the result.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        }, support: { tools: [{ ref: "pr_poll" }] } }]
            }
        };
        await expect(validateAuthoredGraphDocument(withNodeIntentDefaults(document), { resolved_plugins: resolvedPlugins }))
            .resolves.toEqual(expect.arrayContaining([
            expect.objectContaining({
                path: "$.graph.steps[0].support.tools[0]",
                message: "Managed plugin tools can only be granted to agent nodes."
            })
        ]));
    });
    it("rejects plugin tools that try to use the reserved af command name", async () => {
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-af-reserved-name",
            repos: { main: { path: "." } },
            intent: {
                goal: "Validate reserved runtime command names."
            },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                af: { ref: "babysit/poll", alias: "af" }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [{ type: "agent", id: "use_tool", intent: {
                            goal: "Use tool.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        }, support: { tools: [{ ref: "af" }] } }]
            }
        };
        await expect(validateAuthoredGraphDocument(withNodeIntentDefaults(document), { resolved_plugins: resolvedPlugins }))
            .resolves.toEqual(expect.arrayContaining([
            expect.objectContaining({
                path: "$.tools.af",
                message: expect.stringContaining("reserved for task runtime commands")
            })
        ]));
    });
    it("hard-errors when different registry entries produce the same callable name", () => {
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-plugin-collision",
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                pr_poll: {
                    ref: "babysit/poll"
                },
                duplicate_poll: {
                    ref: "babysit/poll",
                    alias: "babysit-poll"
                }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    {
                        type: "agent",
                        id: "draft",
                        intent: {
                            goal: "Draft.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        },
                        support: {
                            tools: [{ ref: "pr_poll" }, { ref: "duplicate_poll" }]
                        }
                    }
                ]
            }
        };
        const compilation = compileWith(document);
        expect(compilation.diagnostics).toEqual(expect.arrayContaining([
            expect.objectContaining({
                path: "$.tools.duplicate_poll",
                message: expect.stringContaining("already declared")
            })
        ]));
    });
    it("reports a diagnostic when a plugin reference targets an unknown plugin alias", () => {
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-plugin-missing",
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                tool_1: {
                    ref: "ghost/poll"
                }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    { type: "agent", id: "draft", intent: {
                            goal: "Draft.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        } }
                ]
            }
        };
        const compilation = compileWith(document);
        expect(compilation.diagnostics).toEqual(expect.arrayContaining([
            expect.objectContaining({
                path: "$.tools.tool_1.ref",
                message: expect.stringContaining("not declared")
            })
        ]));
    });
    it("reports a diagnostic when a plugin reference targets an unknown tool key", () => {
        const document: AuthoredGraphDocument = {
            version: "1",
            graph_id: "tools-plugin-missing-tool",
            repos: { main: { path: "." } },
            defaults: { launch_profile: "default", workspace_backend: "inplace" },
            profiles: { default: { harness: "codex-cli" } },
            tools: {
                tool_1: {
                    ref: "babysit/ghost"
                }
            },
            graph: {
                type: "sequence",
                id: "root",
                steps: [
                    { type: "agent", id: "draft", intent: {
                            goal: "Draft.",
                            acceptance_criteria: ["The node satisfies its acceptance criteria."],
                            constraints: []
                        } }
                ]
            }
        };
        const compilation = compileWith(document);
        expect(compilation.diagnostics).toEqual(expect.arrayContaining([
            expect.objectContaining({
                path: "$.tools.tool_1.ref",
                message: expect.stringContaining("does not export tool")
            })
        ]));
    });
});
describe("prepareAgentTools", () => {
    let tempRoot: string;
    beforeEach(async () => {
        tempRoot = await mkdtemp(join(tmpdir(), "agentflow-tools-runtime-"));
    });
    afterEach(async () => {
        await rm(tempRoot, { recursive: true, force: true });
    });
    it("respects Windows environment key casing when removing an outer tool directory", () => {
        const tools = String.raw`C:\outer\runtime\tools`;
        const env = withoutParentExecutionBindings({
            Path: String.raw`C:\apps;${tools}\bin;${tools}\bin-other`,
            Agentflow_Runtime_Metadata: String.raw`${tools}\runtime.json`,
            Agentflow_Tool_State: String.raw`${tools}\state.json`,
            Agentflow_Af_Broker_Dir: String.raw`C:\mailbox`,
            Systemroot: String.raw`C:\Windows`
        }, "win32");
        expect(env).toEqual({
            PATH: String.raw`C:\apps;${tools}\bin-other`,
            Systemroot: String.raw`C:\Windows`
        });
    });
    it("installs plugin tool wrappers, writes runtime tool state, and emits env vars", async () => {
        const executionDir = join(tempRoot, "executions/001");
        const workspacePath = join(tempRoot, "workspace");
        const artifactsRoot = join(tempRoot, "executions/001/output");
        await mkdir(executionDir, { recursive: true });
        await mkdir(workspacePath, { recursive: true });
        await mkdir(artifactsRoot, { recursive: true });
        const pluginPath = join(tempRoot, "plugins/babysit/scripts/poll.sh");
        await writeExecutable(pluginPath, "#!/usr/bin/env bash\necho plugin\n");
        const node = {
            authored_id: "draft",
            compiled_id: "main__draft",
            declared_artifacts: {
                summary: {
                    from: "output_dir",
                    path: "summary.md",
                    description: "Summary written to output dir."
                }
            },
            tools: [
                {
                    callable_name: "babysit-poll",
                    description: "plugin",
                    executable_path: pluginPath,
                    config: { mode: "fast" },
                    source: {
                        kind: "plugin",
                        alias: "babysit",
                        tool: "poll",
                        plugin_root: join(tempRoot, "plugins/babysit"),
                        declared_at: "registry",
                        declaration_path: "$.tools[0]"
                    }
                }
            ]
        } satisfies Pick<CompiledAgentNode, "authored_id" | "compiled_id" | "declared_artifacts" | "tools">;
        const setup = await prepareAgentTools({
            node: node as unknown as CompiledAgentNode,
            execution_dir: executionDir,
            workspace_path: workspacePath,
            artifacts_root: artifactsRoot,
            run_root: tempRoot,
            runtime_dir: join(tempRoot, "runtime"),
            run_id: "run-tools",
            graph_id: "tools-runtime",
            execution_id: "exec-draft",
            repo_alias: "main",
            harness: "codex-cli",
            model: "auto",
            sandbox: "workspace-write",
            timeout_sec: 30,
            context_packet_path: join(executionDir, "context.json"),
            context_manifest_path: join(executionDir, "manifest.md")
        });
        expect(setup.bin_dir).toBe(join(executionDir, "runtime/tools/bin"));
        expect(setup.tool_state_path).toBe(join(executionDir, "runtime/tools/state.json"));
        const wrapperSource = await readFile(join(setup.bin_dir, "babysit-poll"), "utf8");
        expect(wrapperSource.startsWith("#!/usr/bin/env bash\n")).toBe(true);
        expect(wrapperSource).toContain("Managed plugin tool wrapper");
        expect(wrapperSource).not.toContain("Agentflow plugin tool wrapper");
        expect(wrapperSource).toContain("launcher.ts");
        expect(wrapperSource).toContain("babysit-poll");
        const afSource = await readFile(join(setup.bin_dir, "af"), "utf8");
        expect(afSource).toContain("Task runtime CLI wrapper");
        expect(afSource).not.toContain("Agentflow runtime CLI wrapper");
        const wrapperResult = await execFileAsync(join(setup.bin_dir, "babysit-poll"), ["--token", "secret-value"]);
        expect(wrapperResult.stdout.trim()).toBe("plugin");
        const toolDebugDir = join(executionDir, "human-debug/tools");
        const invocationRecords = (await readFile(join(toolDebugDir, "index.jsonl"), "utf8"))
            .trim()
            .split(/\r?\n/)
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(invocationRecords).toEqual([
            expect.objectContaining({
                run_id: "run-tools",
                graph_id: "tools-runtime",
                agent_id: "exec-draft",
                execution_id: "exec-draft",
                node_id: "draft",
                compiled_id: "main__draft",
                kind: "plugin_tool",
                tool: "babysit-poll",
                argv: ["--token", "<redacted>"],
                exit_code: 0,
                input_path: join(toolDebugDir, "0001-input.json"),
                output_path: join(toolDebugDir, "0001-output.json")
            })
        ]);
        const toolOutput = JSON.parse(await readFile(invocationRecords[0]!.output_path as string, "utf8")) as Record<string, unknown>;
        expect(toolOutput.stdout).toBe("plugin\n");
        expect(toolOutput.stderr).toBe("");
        const state = JSON.parse(await readFile(setup.tool_state_path, "utf8")) as {
            version: string;
            node_id: string;
            compiled_id: string;
            workspace_path: string;
            artifacts_root: string;
            declared_artifacts: Record<string, {
                from: string;
                path: string;
            }>;
        };
        expect(state.version).toBe("1");
        expect(state.node_id).toBe("draft");
        expect(state.compiled_id).toBe("main__draft");
        expect(state.workspace_path).toBe(workspacePath);
        expect(state.artifacts_root).toBe(artifactsRoot);
        expect(state.declared_artifacts.summary).toEqual({
            from: "output_dir",
            path: "summary.md",
            description: "Summary written to output dir."
        });
        expect(setup.env.AGENTFLOW_TOOL_STATE).toBe(setup.tool_state_path);
        expect(setup.env.AGENTFLOW_TOOL_INVOCATIONS).toBe(join(executionDir, "human-debug/tools/index.jsonl"));
        expect(setup.env.AGENTFLOW_RUNTIME_METADATA).toBe(join(executionDir, "runtime/tools/runtime.json"));
        expect(setup.env.AGENTFLOW_RUN_ROOT).toBe(tempRoot);
        expect(setup.env.AGENTFLOW_RUNTIME_DIR).toBe(join(tempRoot, "runtime"));
        expect(setup.env.AGENTFLOW_RUN_ID).toBe("run-tools");
        expect(setup.env.AGENTFLOW_AGENT_ID).toBe("exec-draft");
        expect(setup.env.AGENTFLOW_PLUGIN_ROOT).toBeUndefined();
        expect(setup.env.AGENTFLOW_PLUGIN_ROOT_BABYSIT).toBe(join(tempRoot, "plugins/babysit"));
        expect(setup.env.AGENTFLOW_TOOL_BABYSIT_POLL_MODE).toBeUndefined();
        const runtimeMetadata = JSON.parse(await readFile(setup.env.AGENTFLOW_RUNTIME_METADATA, "utf8")) as {
            agent_id: string;
            run_id: string;
            tool_bin_dir: string;
            tool_invocations_path: string;
            runtime_dir: string;
            declared_artifacts: Record<string, {
                path: string;
            }>;
        };
        expect(runtimeMetadata).toMatchObject({
            agent_id: "exec-draft",
            run_id: "run-tools",
            runtime_dir: join(tempRoot, "runtime"),
            tool_bin_dir: setup.bin_dir,
            tool_invocations_path: join(executionDir, "human-debug/tools/index.jsonl"),
            declared_artifacts: {
                summary: { path: "summary.md" }
            }
        });
        const invocation = {
            repoPath: workspacePath,
            outputDir: artifactsRoot,
            contextPacketPath: join(executionDir, "context.json"),
            contextManifestPath: join(executionDir, "manifest.md")
        } as AgentInvocation;
        const otherBin = setup.bin_dir + "-other";
        const ambient = {
            ...setup.env,
            AGENTFLOW_INTERNAL_HELPER_RUN: "1",
            AGENTFLOW_AF_BROKER_CHILD: "1",
            AGENTFLOW_PARENT_AGENT_ID: "outer-helper",
            AGENTFLOW_RUNS_ROOT: join(tempRoot, "all-runs"),
            AGENTFLOW_CODEX_CLI_BIN: "user-codex",
            AGENTFLOW_CODEX_MODEL: "user-model",
            PATH: [otherBin, setup.bin_dir, "/usr/local/bin"].join(delimiter)
        };
        const unbound = buildHarnessSpawnEnv(invocation, ambient);
        for (const key of [...Object.keys(setup.env), "AGENTFLOW_INTERNAL_HELPER_RUN", "AGENTFLOW_AF_BROKER_CHILD", "AGENTFLOW_PARENT_AGENT_ID"]) {
            expect(unbound[key], key).toBeUndefined();
        }
        expect(unbound).toMatchObject({
            AGENTFLOW_WORKSPACE: workspacePath,
            AGENTFLOW_RUNS_ROOT: ambient.AGENTFLOW_RUNS_ROOT,
            AGENTFLOW_CODEX_CLI_BIN: "user-codex",
            AGENTFLOW_CODEX_MODEL: "user-model",
            PATH: [otherBin, "/usr/local/bin"].join(delimiter)
        });

        const spawnEnv = buildHarnessSpawnEnv({ ...invocation, toolBinDir: setup.bin_dir, toolEnv: setup.env }, ambient);
        expect(spawnEnv).toMatchObject(setup.env);
        expect(spawnEnv.AGENTFLOW_AF_BROKER_CHILD).toBeUndefined();
        expect(spawnEnv.PATH).toBe([setup.bin_dir, otherBin, "/usr/local/bin"].join(delimiter));
        expect(spawnEnv.AGENTFLOW_TOOL_STATE).toBe(setup.tool_state_path);
        expect(spawnEnv.AGENTFLOW_RUNTIME_METADATA).toBe(setup.env.AGENTFLOW_RUNTIME_METADATA);
        expect(spawnEnv.AGENTFLOW_TOOL_BABYSIT_POLL_MODE).toBeUndefined();
    });
    it("keeps credential values out of the harness env and injects them only into the plugin subprocess", async () => {
        const executionDir = join(tempRoot, "executions/credential");
        const workspacePath = join(tempRoot, "workspace");
        const artifactsRoot = join(tempRoot, "executions/credential/output");
        await mkdir(executionDir, { recursive: true });
        await mkdir(workspacePath, { recursive: true });
        await mkdir(artifactsRoot, { recursive: true });
        const pluginPath = join(tempRoot, "plugins/secure/scripts/print-token.sh");
        await writeExecutable(pluginPath, [
            "#!/usr/bin/env bash",
            "set -eu",
            "printf '%s\\n' \"$AGENTFLOW_CREDENTIAL_SERVICE_TOKEN\"",
            ""
        ].join("\n"));
        const node = {
            authored_id: "secure",
            compiled_id: "main__secure",
            declared_artifacts: {},
            tools: [
                {
                    callable_name: "secure-token",
                    description: "Print a resolved credential.",
                    executable_path: pluginPath,
                    config: {},
                    credentials: ["service"],
                    source: {
                        kind: "plugin",
                        alias: "secure",
                        tool: "token",
                        plugin_root: join(tempRoot, "plugins/secure"),
                        declared_at: "registry",
                        declaration_path: "$.tools[0]"
                    }
                }
            ]
        } satisfies Pick<CompiledAgentNode, "authored_id" | "compiled_id" | "declared_artifacts" | "tools">;
        const setup = await prepareAgentTools({
            node: node as unknown as CompiledAgentNode,
            execution_dir: executionDir,
            workspace_path: workspacePath,
            artifacts_root: artifactsRoot,
            credential_specs: {
                service: {
                    fields: {
                        token: {
                            secret: false,
                            required: true,
                            default: "resolved-at-tool-launch"
                        }
                    }
                }
            }
        });
        expect(Object.keys(setup.env).filter((key) => key.startsWith("AGENTFLOW_CREDENTIAL_"))).toEqual([]);
        const spawnEnv = buildHarnessSpawnEnv({
            toolBinDir: setup.bin_dir,
            toolEnv: setup.env,
            repoPath: workspacePath,
            outputDir: artifactsRoot,
            contextPacketPath: join(executionDir, "context.json"),
            contextManifestPath: join(executionDir, "manifest.md")
        } as unknown as AgentInvocation, {
            PATH: "/usr/bin:/bin",
            AGENTFLOW_CREDENTIAL_SERVICE_TOKEN: "must-not-leak"
        });
        expect(spawnEnv.AGENTFLOW_CREDENTIAL_SERVICE_TOKEN).toBeUndefined();
        const result = await execFileAsync("bash", ["-lc", "secure-token"], {
            cwd: workspacePath,
            env: spawnEnv as NodeJS.ProcessEnv
        });
        expect(result.stdout.trim()).toBe("resolved-at-tool-launch");
    });
    it("records plugin tool credential failures as audit-only debug output", async () => {
        const executionDir = join(tempRoot, "executions/missing-credential");
        const workspacePath = join(tempRoot, "workspace");
        const artifactsRoot = join(tempRoot, "executions/missing-credential/output");
        await mkdir(executionDir, { recursive: true });
        await mkdir(workspacePath, { recursive: true });
        await mkdir(artifactsRoot, { recursive: true });
        const pluginPath = join(tempRoot, "plugins/secure/scripts/needs-token.sh");
        await writeExecutable(pluginPath, "#!/usr/bin/env bash\necho should-not-run\n");
        const node = {
            authored_id: "secure",
            compiled_id: "main__secure",
            declared_artifacts: {},
            tools: [
                {
                    callable_name: "secure-token",
                    description: "Requires a credential.",
                    executable_path: pluginPath,
                    config: {},
                    credentials: ["service"],
                    source: {
                        kind: "plugin",
                        alias: "secure",
                        tool: "token",
                        plugin_root: join(tempRoot, "plugins/secure"),
                        declared_at: "registry",
                        declaration_path: "$.tools[0]"
                    }
                }
            ]
        } satisfies Pick<CompiledAgentNode, "authored_id" | "compiled_id" | "declared_artifacts" | "tools">;
        const setup = await prepareAgentTools({
            node: node as unknown as CompiledAgentNode,
            execution_dir: executionDir,
            workspace_path: workspacePath,
            artifacts_root: artifactsRoot,
            credential_specs: {
                service: {
                    fields: {
                        token: {
                            secret: false,
                            required: true
                        }
                    }
                }
            }
        });
        const spawnEnv = buildHarnessSpawnEnv({
            toolBinDir: setup.bin_dir,
            toolEnv: setup.env,
            repoPath: workspacePath,
            outputDir: artifactsRoot,
            contextPacketPath: join(executionDir, "context.json"),
            contextManifestPath: join(executionDir, "manifest.md")
        } as unknown as AgentInvocation, { PATH: "/usr/bin:/bin" });

        await expect(execFileAsync("bash", ["-lc", "secure-token"], {
            cwd: workspacePath,
            env: spawnEnv as NodeJS.ProcessEnv
        })).rejects.toThrow('Missing required credential "service.token".');

        const toolDebugDir = join(executionDir, "human-debug/tools");
        const invocationRecord = JSON.parse((await readFile(join(toolDebugDir, "index.jsonl"), "utf8")).trim()) as {
            output_path: string;
        };
        const output = JSON.parse(await readFile(invocationRecord.output_path, "utf8")) as {
            authority_requests?: Array<Record<string, unknown>>;
            credential_resolution_failed: boolean;
            stdout: string;
            stderr: string;
        };
        expect(output.stdout).toBe("");
        expect(output.stderr).toContain('Missing required credential "service.token".');
        expect(output.credential_resolution_failed).toBe(true);
        expect(output.authority_requests).toBeUndefined();
    });
    it("produces trusted runtime authority requests during managed tool credential preflight", async () => {
        const pluginPath = join(tempRoot, "plugins/secure/scripts/needs-token.sh");
        await writeExecutable(pluginPath, "#!/usr/bin/env bash\necho should-not-run\n");
        const tool: ResolvedTool = {
            callable_name: "secure-token",
            description: "Requires a credential.",
            executable_path: pluginPath,
            config: {},
            credentials: ["service"],
            source: {
                kind: "plugin",
                alias: "secure",
                tool: "token",
                plugin_root: join(tempRoot, "plugins/secure"),
                declared_at: "registry",
                declaration_path: "$.tools[0]"
            }
        };
        const authorityRequests = await collectMissingToolCredentialAuthorityRequests({
            tools: [tool],
            credential_specs: {
                service: {
                    fields: {
                        token: {
                            secret: false,
                            required: true
                        }
                    }
                }
            },
            execution_id: "exec-1",
            credential_index_path: join(tempRoot, "missing-preflight-credentials.json")
        });
        expect(authorityRequests).toEqual([
            expect.objectContaining({
                kind: "missing_credential",
                source: "plugin_tool",
                summary: "Plugin tool secure-token requires credential service.token."
            })
        ]);
    });
    it("renders plugin tool --help through the wrapper without resolving credentials", async () => {
        const executionDir = join(tempRoot, "executions/help");
        const workspacePath = join(tempRoot, "workspace");
        const artifactsRoot = join(tempRoot, "executions/help/output");
        await mkdir(executionDir, { recursive: true });
        await mkdir(workspacePath, { recursive: true });
        await mkdir(artifactsRoot, { recursive: true });
        const pluginPath = join(tempRoot, "plugins/helpful/scripts/helpful.sh");
        await writeExecutable(pluginPath, [
            "#!/usr/bin/env bash",
            "set -eu",
            "if [[ \"${1:-}\" == \"--help\" ]]; then",
            "  cat <<'HELP'",
            "helpful - inspect a fixture",
            "",
            "Usage:",
            "  helpful [--format json] [--help]",
            "",
            "Options:",
            "  --format <json>  Output format. Default: json",
            "  --help           Show this help and exit. Default: false",
            "",
            "Output:",
            "  JSON object: { \"ok\": true }",
            "",
            "Exit codes:",
            "  0 success",
            "  1 runtime failure",
            "",
            "Examples:",
            "  helpful --format json",
            "HELP",
            "  exit 0",
            "fi",
            "test -n \"${AGENTFLOW_CREDENTIAL_SERVICE_TOKEN:-}\"",
            "echo ok",
            ""
        ].join("\n"));
        const setup = await prepareAgentTools({
            node: {
                authored_id: "help",
                compiled_id: "main__help",
                declared_artifacts: {},
                tools: [
                    {
                        callable_name: "helpful",
                        description: "Inspect a fixture.",
                        executable_path: pluginPath,
                        config: { mode: "check", token: "must-redact" },
                        credentials: ["service"],
                        source: {
                            kind: "plugin",
                            alias: "helpful",
                            tool: "inspect",
                            plugin_root: join(tempRoot, "plugins/helpful"),
                            declared_at: "registry",
                            declaration_path: "$.tools[0]"
                        }
                    }
                ]
            } as unknown as CompiledAgentNode,
            execution_dir: executionDir,
            workspace_path: workspacePath,
            artifacts_root: artifactsRoot,
            credential_specs: {}
        });
        const result = await execFileAsync(join(setup.bin_dir, "helpful"), ["--help"]);
        expect(result.stdout).toContain("Usage:");
        expect(result.stdout).toContain("Options:");
        expect(result.stdout).toContain("Runtime configured defaults:");
        expect(result.stdout).not.toContain("Agentflow configured defaults:");
        expect(result.stdout).toContain("mode: check");
        expect(result.stdout).toContain("token: <redacted>");
    });
});
describe("formatToolContract", () => {
    it("returns no lines when no tools are provided", () => {
        expect(formatToolContract(undefined)).toEqual([]);
        expect(formatToolContract([])).toEqual([]);
    });
    it("renders a tool contract sorted alphabetically with origin and configured defaults", () => {
        const tools: ResolvedTool[] = [
            {
                callable_name: "zeta-poll",
                description: "Zeta tool.",
                executable_path: "/tmp/zeta",
                config: { mode: "fast" },
                source: {
                    kind: "plugin",
                    alias: "zetaplug",
                    tool: "poll",
                    plugin_root: "/tmp/plugin/zeta",
                    declared_at: "registry",
                    declaration_path: "$.tools[0]"
                }
            },
            {
                callable_name: "alpha-cli",
                description: "Alpha tool.",
                executable_path: "/tmp/alpha",
                config: { org: "abc" },
                credentials: ["alpha"],
                source: {
                    kind: "plugin",
                    alias: "alphaplug",
                    tool: "alpha",
                    plugin_root: "/tmp/plugin",
                    declared_at: "registry",
                    declaration_path: "$.tools[1]"
                }
            }
        ];
        const lines = formatToolContract(tools);
        const heading = lines[0];
        expect(heading).toBe("## Managed Plugin Tools");
        const text = lines.join("\n");
        expect(text.match(/--help/g)).toHaveLength(1);
        expect(text).toContain("run `<tool> --help` before first use");
        expect(text.indexOf("| `alpha-cli` |")).toBeLessThan(text.indexOf("| `zeta-poll` |"));
        expect(text).toContain("| `alpha-cli` | Alpha tool. | alphaplug/alpha |");
        expect(text).toContain("| `zeta-poll` | Zeta tool. | zetaplug/poll |");
        expect(text).not.toContain("Capability:");
        expect(text).not.toContain("Impact:");
        expect(text).toContain("| Callable | Description | Plugin export |");
        expect(text).not.toContain("| Callable | Origin | Description | Config keys | Credential scopes |");
        expect(text).not.toContain("`org`");
        expect(text).not.toContain("`mode`");
        expect(text).not.toContain("=abc");
        expect(text).not.toContain("=fast");
        expect(text).not.toContain("`alpha`");
        expect(text).not.toContain("AGENTFLOW_CREDENTIAL_ALPHA");
    });
    it("appends the tool contract section to the agent prompt", () => {
        const prompt = renderHarnessPrompt({
            promptKind: "agent",
            runId: "run-1",
            executionId: "exec-1",
            repoAlias: "main",
            repoPath: "/tmp/workspace",
            sandbox: "workspace-write",
            model: undefined,
            nodeGoal: "Do the work.",
            contextPacketPath: "/tmp/context.json",
            contextManifestPath: "/tmp/manifest.md",
            contextManifest: "",
            outputDir: "/tmp/output",
            artifacts: {},
            timeoutSec: 1800,
            signal: undefined,
            tools: [
                {
                    callable_name: "babysit-poll",
                    description: "Poll a PR.",
                    executable_path: "/tmp/babysit-poll",
                    config: {},
                    source: {
                        kind: "plugin",
                        alias: "babysit",
                        tool: "poll",
                        plugin_root: "/tmp/plugin/babysit",
                        declared_at: "registry",
                        declaration_path: "$.tools[0]"
                    }
                }
            ]
        });
        expect(prompt).toContain("## Managed Plugin Tools");
        expect(prompt).toContain("| `babysit-poll` | Poll a PR. | babysit/poll |");
        expect(prompt).toContain("run `<tool> --help` before first use");
        expect(prompt).toContain("Before final response, run `af complete check`");
        expect(prompt).not.toContain("Use `af --help` only when the options below are insufficient.");
    });
    it("renders graph and node intent into agent prompts", () => {
        const prompt = renderHarnessPrompt({
            promptKind: "agent",
            runId: "run-1",
            executionId: "exec-1",
            repoAlias: "main",
            repoPath: "/tmp/workspace",
            sandbox: "workspace-write",
            model: undefined,
            graphGoal: "Ship trustworthy checkout timeout handling.",
            graphAcceptanceCriteria: ["Targeted checkout tests pass."],
            nodeGoal: "Write the implementation and reviewer handoff.",
            nodeAcceptanceCriteria: ["Handoff names changed files and validation."],
            contextPacketPath: "/tmp/context.json",
            contextManifestPath: "/tmp/manifest.md",
            contextManifest: "",
            outputDir: "/tmp/output",
            artifacts: {},
            timeoutSec: 1800,
            signal: undefined
        });
        expect(prompt).toContain("## Graph Context");
        expect(prompt).toContain("Ship trustworthy checkout timeout handling.");
        expect(prompt).toContain("- Targeted checkout tests pass.");
        expect(prompt).toContain("## Success Contract");
        expect(prompt).toContain("Write the implementation and reviewer handoff.");
        expect(prompt).toContain("- Handoff names changed files and validation.");
    });
});
describe("end-to-end runtime tool wiring", () => {
    it("spawns the plugin tool through PATH using only the harness-provided env", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-tools-spawn-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        const pluginRoot = join(tempRoot, "plugins/babysit");
        const pluginToolPath = "scripts/poll.sh";
        const pluginAbsoluteToolPath = join(pluginRoot, pluginToolPath);
        try {
            await mkdir(repoDir, { recursive: true });
            await initGitRepo(repoDir);
            await writeExecutable(pluginAbsoluteToolPath, [
                "#!/usr/bin/env bash",
                "set -eu",
                "cat <<EOF > \"$AGENTFLOW_OUTPUT_DIR/poll-call.json\"",
                "{",
                "  \"argv\": \"$*\",",
                "  \"plugin_root_alias\": \"$AGENTFLOW_PLUGIN_ROOT_BABYSIT\",",
                "  \"tool_state\": \"$AGENTFLOW_TOOL_STATE\",",
                "  \"tool_config_mode\": \"$AGENTFLOW_TOOL_BABYSIT_POLL_MODE\",",
                "  \"workspace\": \"$AGENTFLOW_WORKSPACE\",",
                "  \"output_dir\": \"$AGENTFLOW_OUTPUT_DIR\"",
                "}",
                "EOF",
                "echo '{\"poll_status\":\"ok\"}'",
                ""
            ].join("\n"));
            const document: AuthoredGraphDocument = {
                version: "1",
                graph_id: "tools-spawn",
                repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" },
                profiles: { default: { harness: "codex-cli" } },
                tools: {
                    pr_poll: { ref: "babysit/poll", config: { mode: "check-pr" } }
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "agent",
                            id: "use_tool",
                            intent: {
                                goal: "Run babysit-poll --pr 42 to check the PR.",
                                acceptance_criteria: ["The node satisfies its acceptance criteria."],
                                constraints: []
                            },
                            support: {
                                tools: [{ ref: "pr_poll" }]
                            }
                        }
                    ]
                }
            };
            const normalized = normalizeAuthoredGraphDocument({
                intent: {
                    goal: "Exercise plugin tool runtime wiring.",
                    acceptance_criteria: ["The harness can invoke the plugin tool from PATH."]
                },
                ...withNodeIntentDefaults(document)
            });
            expect(normalized.diagnostics).toEqual([]);
            const launch = resolveLaunchConfig(normalized.document!);
            const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes, {
                graph_dir: tempRoot,
                resolved_plugins: [buildPluginFixture(pluginRoot, pluginToolPath)]
            });
            expect(compilation.diagnostics).toEqual([]);
            let observedInvocation: AgentInvocation | undefined;
            let toolStdout = "";
            let toolStderr = "";
            let toolExitCode = -1;
            let toolStateContents: string | undefined;
            let toolSentinel: Record<string, string> | undefined;
            let verifierPrompt = "";
            const harness: HarnessAdapter = {
                kind: "codex-cli",
                capabilities: getHarnessCapabilities("codex-cli")!,
                async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") {
                        return createPassingDeliveryHarness().run(invocation);
                    }
                    if (invocation.promptKind === "outcome_verification") {
                        verifierPrompt = renderHarnessPrompt(invocation);
                        return passingVerifierResponse(invocation);
                    }
                    observedInvocation = invocation;
                    // Simulate what a real harness child process would do: spawn a tool
                    // by name, relying on PATH containing runtime/tools/bin and the
                    // toolEnv injecting only the launcher state and plugin roots. Tool
                    // config is resolved inside the generated launcher subprocess.
                    const spawnEnv = buildHarnessSpawnEnv(invocation, {
                        PATH: process.env.PATH ?? "/usr/bin:/bin",
                        HOME: process.env.HOME ?? "/tmp"
                    });
                    toolStateContents = await readFile(invocation.toolEnv!.AGENTFLOW_TOOL_STATE!, "utf8");
                    const result = await execFileAsync("bash", ["-lc", "babysit-poll --pr 42"], {
                        cwd: invocation.repoPath,
                        env: spawnEnv as NodeJS.ProcessEnv
                    }).catch((error: NodeJS.ErrnoException & {
                        stdout?: string;
                        stderr?: string;
                        code?: number | string;
                    }) => {
                        return {
                            stdout: error.stdout ?? "",
                            stderr: error.stderr ?? error.message,
                            code: typeof error.code === "number" ? error.code : 1
                        };
                    });
                    toolStdout = "stdout" in result ? result.stdout ?? "" : "";
                    toolStderr = "stderr" in result ? result.stderr ?? "" : "";
                    toolExitCode = "code" in result && typeof result.code === "number" ? result.code : 0;
                    if (toolExitCode === 0) {
                        toolSentinel = JSON.parse(await readFile(join(invocation.outputDir, "poll-call.json"), "utf8")) as Record<string, string>;
                    }
                    const harnessResult = {
                        status: "passed",
                        exitCode: 0,
                        stdout: toolStdout,
                        stderr: toolStderr,
                        transcript: { last_message: "Poll status ok." }
                    };
                    await markInvocationRuntimeReady(invocation, harnessResult);
                    return harnessResult;
                },
                async cancel() { }
            };
            const run = await runCompiledGraph({
                run_root: runRoot,
                compiled_graph: compilation.compiled_graph!,
                repo_sources: { main: repoDir },
                harnesses: { "codex-cli": harness }
            });
            expect(run.outcome).toBe("passed");
            expect(observedInvocation).toBeDefined();
            const invocation = observedInvocation!;
            // 1. Tool was discoverable via PATH and exited cleanly.
            expect(toolExitCode).toBe(0);
            expect(toolStderr).toBe("");
            expect(toolStdout.trim()).toBe('{"poll_status":"ok"}');
            expect(verifierPrompt).toContain('"source":"plugin_cli","tool":"babysit-poll","status":"completed"');
            expect(verifierPrompt).toContain('"matched":{"poll_status":"ok"}');
            // 2. Per-execution runtime/tools/bin dir was prepared with the symlink.
            expect(invocation.toolBinDir).toMatch(/runtime\/tools\/bin$/);
            // 3. tool_state JSON exposes the node identity, declared artifacts, and
            //    workspace/output paths the tool needs to do useful work.
            const toolState = JSON.parse(toolStateContents!) as {
                version: string;
                node_id: string;
                compiled_id: string;
                workspace_path: string;
                artifacts_root: string;
                declared_artifacts: Record<string, unknown>;
            };
            expect(toolState.version).toBe("1");
            expect(toolState.node_id).toBe("use_tool");
            expect(toolState.workspace_path).toBe(repoDir);
            expect(toolState.artifacts_root).toBe(invocation.outputDir);
            // 4. Tool sentinel proves AGENTFLOW_* env vars propagated end-to-end:
            //    plugin root alias, tool config, workspace, output dir, and agent args.
            expect(toolSentinel?.argv).toBe("--pr 42");
            expect(toolSentinel?.plugin_root_alias).toBe(pluginRoot);
            expect(toolSentinel?.tool_state).toBe(invocation.toolEnv!.AGENTFLOW_TOOL_STATE);
            expect(toolSentinel?.tool_config_mode).toBe("check-pr");
            expect(toolSentinel?.workspace).toBe(repoDir);
            expect(toolSentinel?.output_dir).toBe(invocation.outputDir);
            const useToolAttempt = run.attempts.find((attempt) => attempt.authored_id === "use_tool");
            expect(useToolAttempt).toBeDefined();
            expect(JSON.parse(await readFile(join(useToolAttempt!.execution_dir, "artifacts/poll-call.json"), "utf8"))).toEqual(toolSentinel);
            // 5. The agent prompt advertises the namespaced callable name, not "poll".
            const renderedPrompt = renderHarnessPrompt(invocation);
            expect(renderedPrompt).toContain("| `babysit-poll` | Poll a PR. | babysit/poll |");
            expect(renderedPrompt).not.toContain("`mode`");
            expect(renderedPrompt).not.toContain("check-pr");
            expect(renderedPrompt).not.toMatch(/^### poll /m);
        }
        finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("makes plugin tools resolvable on PATH and surfaces them in the agent prompt", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-tools-e2e-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        const pluginRoot = join(tempRoot, "plugins/babysit");
        const pluginToolPath = "scripts/poll.sh";
        const pluginAbsoluteToolPath = join(pluginRoot, pluginToolPath);
        try {
            await mkdir(repoDir, { recursive: true });
            await initGitRepo(repoDir);
            await writeExecutable(pluginAbsoluteToolPath, "#!/usr/bin/env bash\necho \"poll ran\"\n");
            const document: AuthoredGraphDocument = {
                version: "1",
                graph_id: "tools-e2e",
                repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" },
                profiles: { default: { harness: "codex-cli" } },
                tools: {
                    pr_poll: {
                        ref: "babysit/poll",
                        config: { mode: "test" }
                    }
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "agent",
                            id: "demo",
                            intent: {
                                goal: "Use babysit-poll.",
                                acceptance_criteria: ["The node satisfies its acceptance criteria."],
                                constraints: []
                            },
                            support: {
                                tools: [{ ref: "pr_poll" }]
                            }
                        }
                    ]
                }
            };
            const normalized = normalizeAuthoredGraphDocument({
                intent: {
                    goal: "Surface plugin tools in the agent prompt.",
                    acceptance_criteria: ["The rendered prompt names the available tool."]
                },
                ...withNodeIntentDefaults(document)
            });
            expect(normalized.diagnostics).toEqual([]);
            const launch = resolveLaunchConfig(normalized.document!);
            const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes, {
                graph_dir: tempRoot,
                resolved_plugins: [buildPluginFixture(pluginRoot, pluginToolPath)]
            });
            expect(compilation.diagnostics).toEqual([]);
            let observedInvocation: AgentInvocation | undefined;
            const harness: HarnessAdapter = {
                kind: "codex-cli",
                capabilities: getHarnessCapabilities("codex-cli")!,
                async run(invocation) {
                    if (invocation.promptKind === "delivery_curator") {
                        return createPassingDeliveryHarness().run(invocation);
                    }
                    if (invocation.promptKind === "outcome_verification") {
                        return passingVerifierResponse(invocation);
                    }
                    observedInvocation = invocation;
                    const harnessResult = {
                        status: "passed",
                        exitCode: 0,
                        stdout: "",
                        stderr: ""
                    };
                    await markInvocationRuntimeReady(invocation, harnessResult);
                    return harnessResult;
                },
                async cancel() { }
            };
            const run = await runCompiledGraph({
                run_root: runRoot,
                compiled_graph: compilation.compiled_graph!,
                repo_sources: { main: repoDir },
                harnesses: { "codex-cli": harness }
            });
            expect(run.outcome).toBe("passed");
            expect(observedInvocation).toBeDefined();
            const invocation = observedInvocation!;
            expect(invocation.toolBinDir).toMatch(/runtime\/tools\/bin$/);
            expect(invocation.toolEnv?.AGENTFLOW_TOOL_STATE).toMatch(/runtime\/tools\/state\.json$/);
            expect(invocation.toolEnv?.AGENTFLOW_TOOL_BABYSIT_POLL_MODE).toBeUndefined();
            const toolNames = (invocation.tools ?? []).map((tool) => tool.callable_name).sort();
            expect(toolNames).toEqual(["babysit-poll"]);
            const contract = formatToolContract(invocation.tools);
            expect(contract.join("\n")).toContain("| `babysit-poll` | Poll a PR. | babysit/poll |");
            const spawnEnv = buildHarnessSpawnEnv(invocation, { PATH: "/usr/local/bin" });
            expect(spawnEnv.PATH?.startsWith(`${invocation.toolBinDir}${delimiter}`)).toBe(true);
            expect(spawnEnv.AGENTFLOW_TOOL_BABYSIT_POLL_MODE).toBeUndefined();
        }
        finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
    it("pauses on trusted plugin-tool missing credential authority requests", async () => {
        const tempRoot = await mkdtemp(join(tmpdir(), "agentflow-tools-missing-credential-"));
        const repoDir = join(tempRoot, "repo");
        const runRoot = join(tempRoot, "run");
        const pluginRoot = join(tempRoot, "plugins/babysit");
        const pluginToolPath = "scripts/poll.sh";
        const pluginAbsoluteToolPath = join(pluginRoot, pluginToolPath);
        try {
            await mkdir(repoDir, { recursive: true });
            await initGitRepo(repoDir);
            await writeExecutable(pluginAbsoluteToolPath, "#!/usr/bin/env bash\necho should-not-run\n");
            const document: AuthoredGraphDocument = {
                version: "1",
                graph_id: "tools-missing-credential",
                supervision: { profile: "supervisor", max_total_interventions: 1 },
                repos: { main: { path: "." } },
                defaults: { launch_profile: "default", workspace_backend: "inplace" },
                profiles: {
                    default: { harness: "codex-cli" },
                    supervisor: { harness: "codex-cli" }
                },
                tools: {
                    pr_poll: { ref: "babysit/poll" }
                },
                graph: {
                    type: "sequence",
                    id: "root",
                    steps: [
                        {
                            type: "agent",
                            id: "use_tool",
                            intent: {
                                goal: "Run babysit-poll.",
                                acceptance_criteria: ["The node satisfies its acceptance criteria."],
                                constraints: []
                            },
                            support: {
                                tools: [{ ref: "pr_poll" }]
                            }
                        }
                    ]
                }
            };
            const normalized = normalizeAuthoredGraphDocument({
                intent: {
                    goal: "Exercise trusted plugin tool authority requests.",
                    acceptance_criteria: ["Missing plugin credentials pause through typed authority only."]
                },
                ...withNodeIntentDefaults(document)
            });
            expect(normalized.diagnostics).toEqual([]);
            const launch = resolveLaunchConfig(normalized.document!);
            const compilation = compileAuthoredGraph(normalized.document!, launch, normalized.lowered_managed_nodes, {
                graph_dir: tempRoot,
                resolved_plugins: [
                    buildPluginFixture(pluginRoot, pluginToolPath, { credentials: ["service"] }, {
                        credentials: {
                            service: {
                                fields: {
                                    token: {
                                        secret: false,
                                        required: true
                                    }
                                }
                            }
                        }
                    })
                ]
            });
            expect(compilation.diagnostics).toEqual([]);
            const deliveryHarness = createPassingDeliveryHarness("codex-cli");
            const harness: HarnessAdapter = {
                kind: "codex-cli",
                capabilities: getHarnessCapabilities("codex-cli")!,
                async run(invocation) {
                    if (invocation.promptKind === "outcome_verification") {
                        return passingVerifierResponse(invocation);
                    }
                    if (invocation.promptKind === "delivery_curator") {
                        return deliveryHarness.run(invocation);
                    }
                    const spawnEnv = buildHarnessSpawnEnv(invocation, {
                        PATH: process.env.PATH ?? "/usr/bin:/bin",
                        HOME: process.env.HOME ?? "/tmp"
                    });
                    const result = await execFileAsync("bash", ["-lc", "babysit-poll"], {
                        cwd: invocation.repoPath,
                        env: spawnEnv as NodeJS.ProcessEnv
                    }).catch((error: NodeJS.ErrnoException & {
                        stdout?: string;
                        stderr?: string;
                        code?: number | string;
                    }) => ({
                        stdout: error.stdout ?? "",
                        stderr: error.stderr ?? error.message,
                        code: typeof error.code === "number" ? error.code : 1
                    }));
                    const harnessResult = {
                        status: "failed" as const,
                        exitCode: "code" in result && typeof result.code === "number" ? result.code : 1,
                        stdout: "stdout" in result ? result.stdout ?? "" : "",
                        stderr: "stderr" in result ? result.stderr ?? "" : "",
                        transcript: { last_message: "plugin tool credential failed" }
                    };
                    await markInvocationRuntimeReady(invocation, harnessResult);
                    return harnessResult;
                },
                async cancel() { }
            };
            const run = await runCompiledGraph({
                run_root: runRoot,
                compiled_graph: compilation.compiled_graph!,
                repo_sources: { main: repoDir },
                harnesses: { "codex-cli": harness }
            });
            expect(run.outcome).toBe("paused");
            expect(run.events).toEqual(expect.arrayContaining([
                expect.objectContaining({
                    type: "supervisor.decision",
                    payload: expect.objectContaining({
                        classification: "authority_required",
                        action: "pause_for_authority",
                        evidence: expect.objectContaining({
                            authority_requests: expect.arrayContaining([
                                expect.objectContaining({
                                    kind: "missing_credential",
                                    source: "plugin_tool"
                                })
                            ])
                        })
                    })
                })
            ]));
        }
        finally {
            await rm(tempRoot, { recursive: true, force: true });
        }
    });
});
