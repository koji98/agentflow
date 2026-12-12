import type { Dirent } from "node:fs";
import { access, appendFile, mkdir, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { supervisorResumeActions } from "../../supervisor/types.js";
import { isRecordedRunOwnerActive, RunWriteLock } from "../../artifacts/owner.js";
import { resolveRunArtifactPaths, resolveRunsRoot } from "../../artifacts/paths.js";
import { reconcileRunArtifacts } from "../../artifacts/reconcile.js";
import {
  readAuthoredGraph,
  readCompiledGraph,
  readExecutionManifest,
  readRunEvents,
  readRunExecutionAttempts,
  readRunRecord,
  readRunState
} from "../../artifacts/reader.js";
import { compileAuthoredGraph } from "../../graph/compile.js";
import type { CompiledExecutableNode, CompiledGraph } from "../../graph/compiled.js";
import { restoreConfigOverrides, type GraphConfig } from "../../graph/config.js";
import { resolveLaunchConfig } from "../../graph/profiles.js";
import { workspaceBackends } from "../../graph/schema.js";
import { loadAuthoredGraphDocument } from "../../graph/validate.js";
import { resumeCompiledGraph } from "../../runtime/core/engine.js";
import { createCodexCliHarness } from "../../runtime/harness/codex_cli.js";
import { createCursorCliHarness } from "../../runtime/harness/cursor_cli.js";
import { readMatchingSubmission } from "../../runtime/verification/submission.js";
import type { RuntimeEventEnvelope } from "../../runtime/events.js";
import { createResumedRuntimeSession } from "../../runtime/resume.js";
import type { RuntimeNodeStatus, RuntimeSession } from "../../runtime/session.js";
import { initializeWorktreeWorkspace } from "../../runtime/workspace/worktree.js";
import { resumeWorkspaceFromManifest } from "../../runtime/workspace/resume.js";
import {
  createInteractiveCheckpointExecutor,
  createScriptedCheckpointExecutor,
  parseScriptedCheckpointDecisions
} from "../checkpoint.js";
import {
  createGraphCliInvocation,
  createGraphPathResolution,
  createResumeCliInvocation,
  renderCommandUsageError,
  runCancellationText
} from "../command_support.js";
import { createRuntimeProgressReporter } from "../progress.js";
import { collectReferencedRepoAliases, resolveRepoSources } from "../repo_sources.js";
import { createRunTerminalFields, createSupervisorDisplayFields } from "../run_output.js";

async function summarizeResumeNode(
  node: CompiledExecutableNode, session: RuntimeSession, events: RuntimeEventEnvelope[]
): Promise<{
  compiled_id: string;
  authored_id: string;
  kind: CompiledExecutableNode["kind"];
  status: RuntimeNodeStatus;
  deps: string[];
  blocked_by: string[];
  interrupted_attempt_id?: string;
  submitted_execution_id?: string;
  resume_stage?: "verify_submission" | "use_verified_submission";
}> {
  const status = session.node_statuses.get(node.compiled_id) ?? "pending";
  const blockedBy = node.deps.filter((dep) => session.node_statuses.get(dep) !== "passed");
  const interrupted = session.interrupted_attempts?.get(node.compiled_id);

  const candidate = session.verification_candidates?.get(node.compiled_id);
  const workspace = session.manifest.repo_workspaces[node.repo]?.workspace_path;
  const match = candidate && workspace && node.kind === "agent"
    ? await readMatchingSubmission(session, node, candidate, workspace, events) : undefined;
  return {
    compiled_id: node.compiled_id,
    authored_id: node.authored_id,
    kind: node.kind,
    status,
    deps: [...node.deps],
    ...(match ? {
      submitted_execution_id: match.submission.worker.execution_id,
      resume_stage: match.verdict ? "use_verified_submission" : "verify_submission"
    } : interrupted ? { interrupted_attempt_id: interrupted.execution_id } : {}),
    blocked_by: blockedBy
  };
}

async function buildResumeDryRunPlan(graph: CompiledGraph, session: RuntimeSession, events: RuntimeEventEnvelope[]) {
  const nodeSummaries = await Promise.all(graph.nodes.map(node => summarizeResumeNode(node, session, events)));

  const preservedNodes = nodeSummaries.filter((node) => node.status === "passed");
  const restartedNodes = nodeSummaries.filter((node) => node.status !== "passed");

  return {
    preserved_nodes: preservedNodes,
    restarted_nodes: restartedNodes,
    start_nodes: restartedNodes.filter((node) => node.blocked_by.length === 0)
  };
}

async function selectLatestResumableRunRoot(
  currentWorkingDirectory: string,
  graphInput: string,
  environment: NodeJS.ProcessEnv
): Promise<
  | { ok: true; run_root: string; graph_path: string; runs_root: string }
  | {
      ok: false;
      message: string;
      runs_root?: string;
      graph_path?: string;
    }
> {
  // Required config values are available only after selecting a run.
  const graphPath = resolve(currentWorkingDirectory, graphInput);
  const runsRoot = resolveRunsRoot({
    currentWorkingDirectory,
    graphDirectory: dirname(graphPath),
    environment
  });

  let entries: Dirent[];
  try {
    entries = await readdir(runsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        ok: false,
        message: "No runs root found for the supplied graph.",
        runs_root: runsRoot,
        graph_path: graphPath
      };
    }
    throw error;
  }

  const candidateRoots = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${runsRoot}/${entry.name}`);

  const records = await Promise.all(
    candidateRoots.map(async (runRoot) => {
      try {
        const record = await readRunRecord(runRoot);
        return { runRoot, record };
      } catch {
        return undefined;
      }
    })
  );

  const resumableEntries = records
    .filter((entry): entry is { runRoot: string; record: Awaited<ReturnType<typeof readRunRecord>> } =>
      Boolean(entry) &&
      ["failed", "canceled", "paused"].includes(entry!.record.status) &&
      entry!.record.graph_path === graphPath
    )
    .sort((left, right) => {
      const leftStarted = Date.parse(left.record.started_at) || 0;
      const rightStarted = Date.parse(right.record.started_at) || 0;
      return rightStarted - leftStarted;
    });

  const latest = resumableEntries[0];
  if (!latest) {
    return {
      ok: false,
      message:
        "No failed, canceled, or paused runs were found for the supplied graph in the resolved runs root.",
      runs_root: runsRoot,
      graph_path: graphPath
    };
  }

  return {
    ok: true,
    run_root: latest.runRoot,
    graph_path: graphPath,
    runs_root: runsRoot
  };
}

function compareRepoBindings(
  expected: Record<string, string>,
  actual: Record<string, string>
): Array<{ path: string; message: string }> {
  const diagnostics: Array<{ path: string; message: string }> = [];
  const aliases = new Set([...Object.keys(expected), ...Object.keys(actual)]);

  for (const repoAlias of aliases) {
    const expectedSource = expected[repoAlias];
    const actualSource = actual[repoAlias];

    if (!expectedSource) {
      diagnostics.push({
        path: `$.repos.${repoAlias}`,
        message: `Resume cannot add repo "${repoAlias}" because it was not present in the original run.`
      });
      continue;
    }

    if (!actualSource) {
      diagnostics.push({
        path: `$.repos.${repoAlias}`,
        message: `Resume cannot remove repo "${repoAlias}" because it was present in the original run.`
      });
      continue;
    }

    if (expectedSource !== actualSource) {
      diagnostics.push({
        path: `$.repos.${repoAlias}.path`,
        message:
          `Resume requires the same repo source path as the original run. ` +
          `Expected ${expectedSource} but resolved ${actualSource}.`
      });
    }
  }

  return diagnostics;
}

export const resumeCommand = {
  name: "resume",
  summary: "Recompile the original graph for a failed, canceled, paused, or inactive running run root and preserve only unchanged passed work.",
  usage: "agentflow resume (--run-root <path/to/run-root> | --graph <path/to/graph> --latest)",
  examples: [
    "agentflow resume --run-root .task-runtime/runs/<run-id>",
    "agentflow resume --run-root /absolute/path/to/.task-runtime/runs/<run-id>",
    "agentflow resume --graph ./agentflow.graph.json --latest",
    "agentflow resume --run-root .task-runtime/runs/<run-id> --dry-run",
    "agentflow resume --run-root .task-runtime/runs/<run-id> --reset-supervisor-budget"
  ] as const,
  optionNames: [
    "run-root",
    "graph",
    "latest",
    "human-action",
    "human-note",
    "dry-run",
    "reset-supervisor-budget",
    "help"
  ] as const,
  helpNotes: [
    "Resume recompiles the current graph with the original --config and --config-file overrides saved at launch.",
    "Only passed nodes whose compiled contract still matches are preserved.",
    "Repeat scopes restart from iteration 1 when they were unfinished or their compiled contract changed.",
    "Pass --graph with --latest to resume the most recent failed, canceled, or paused run discovered under the graph's runs root.",
    "Use --dry-run to preview preserved, restarted, and initially startable nodes without executing the resumed run.",
    "A run recorded as running is resumable only after Agentflow confirms the original run owner is no longer active.",
    "Use --reset-supervisor-budget when resuming a failed/exhausted run after changing the graph or environment so recovery actions can be attempted again.",
    `Paused runs require --human-action ${supervisorResumeActions.join("|")}. Use --human-note to guide the paused node.`
  ] as const,
  async run(
    options: Record<string, string | boolean | string[] | undefined>,
    currentWorkingDirectory: string,
    signal?: AbortSignal,
    _positionals: readonly string[] = [],
    environment: NodeJS.ProcessEnv = process.env,
    runtimeEnv: Record<string, string> = {}
  ) {
    const runRootInput = typeof options["run-root"] === "string" ? options["run-root"] : undefined;
    const graphInput = typeof options.graph === "string" ? options.graph : undefined;
    const humanAction = typeof options["human-action"] === "string" ? options["human-action"] : undefined;
    const humanNote = typeof options["human-note"] === "string" ? options["human-note"].trim() : undefined;
    const latestRequested = options.latest === true;
    const dryRun = options["dry-run"] === true;
    const resetSupervisorBudget = options["reset-supervisor-budget"] === true;

    if (latestRequested && runRootInput) {
      return {
        exitCode: 2,
        stdout: renderCommandUsageError({
          message: "Provide either --run-root or --latest with --graph, not both.",
          commandName: this.name,
          usage: this.usage
        })
      };
    }

    if (!runRootInput && !latestRequested) {
      return {
        exitCode: 2,
        stdout: renderCommandUsageError({
          message: "Missing required option: --run-root (or --graph with --latest)",
          commandName: this.name,
          usage: this.usage
        })
      };
    }

    if (latestRequested && !graphInput) {
      return {
        exitCode: 2,
        stdout: renderCommandUsageError({
          message: "--latest requires --graph to locate the runs root.",
          commandName: this.name,
          usage: this.usage
        })
      };
    }

    let run_root: string;

    if (runRootInput) {
      run_root = resolve(currentWorkingDirectory, runRootInput);
    } else {
      const latest = await selectLatestResumableRunRoot(currentWorkingDirectory, graphInput!, environment);
      if (!latest.ok) {
        return {
          exitCode: 1,
          output: {
            command: "resume",
            status: "failed",
            message: latest.message,
            ...(latest.runs_root ? { runs_root: latest.runs_root } : {}),
            ...(latest.graph_path ? { graph_path: latest.graph_path } : {})
          }
        };
      }
      run_root = latest.run_root;
    }

    if (!dryRun) await access(resolveRunArtifactPaths(run_root).run_file);
    using lock = dryRun ? undefined : await RunWriteLock.tryAcquire(run_root);
    if (!dryRun && !lock) {
      return { exitCode: 1, output: { command: "resume", status: "failed", run_root,
        message: "Another process owns this run root. Wait for it to finish before resuming." } };
    }
    if (lock) await reconcileRunArtifacts(run_root, lock);

    const [
      runRecord,
      state,
      prior_compiled_graph,
      execution_manifest,
      attempts,
      events
    ] = await Promise.all([
      readRunRecord(run_root),
      readRunState(run_root),
      readCompiledGraph(run_root),
      readExecutionManifest(run_root),
      readRunExecutionAttempts(run_root),
      readRunEvents(run_root)
    ]);

    if (runRecord.status === "passed") {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: "Passed runs cannot be resumed.",
          run_root,
          run_id: runRecord.run_id
        }
      };
    }

    if (runRecord.status === "running" && await isRecordedRunOwnerActive(runRecord) !== false) {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: "Cannot resume until the recorded runtime owner is confirmed inactive.",
          run_root,
          run_id: runRecord.run_id
        }
      };
    }

    if (!runRecord.graph_path) {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: "Run cannot be resumed because it does not record an original graph path.",
          run_root,
          run_id: runRecord.run_id
        }
      };
    }

    if (!["failed", "canceled", "paused", "running"].includes(runRecord.status)) {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: `Only failed, canceled, paused, or inactive running runs can be resumed. Current status: ${runRecord.status}.`,
          run_root,
          run_id: runRecord.run_id
        }
      };
    }

    const pause = state.supervisor.pause;
    const recordHumanDecision = async () => {
      const runtimeDir = resolve(run_root, "runtime");
      await mkdir(runtimeDir, { recursive: true });
      await appendFile(resolve(runtimeDir, "human-resume-input.jsonl"), JSON.stringify({
        run_id: runRecord.run_id,
        decision_id: pause?.decision_id,
        action: humanAction,
        ...(humanNote ? { note: humanNote } : {}),
        created_at: new Date().toISOString()
      }) + "\n");
    };
    if (runRecord.status === "paused" && !dryRun) {
      if (!pause?.resume_options.some(action => action === humanAction) || (humanAction === "add_context" && !humanNote)) {
        return {
          exitCode: 2,
          output: {
            command: "resume", status: "paused", run_root, run_id: runRecord.run_id, pause,
            message: "Choose a --human-action listed by this pause. add_context requires --human-note."
          }
        };
      }
      if (humanAction === "fail") {
        await recordHumanDecision();
        return {
          exitCode: 1,
          output: {
            command: "resume", status: "paused", run_root, run_id: runRecord.run_id, pause,
            message: "The operator declined to resume. The run remains paused."
          }
        };
      }
    } else if (!dryRun && (humanAction || humanNote)) {
      return {
        exitCode: 2,
        output: { command: "resume", status: "failed", run_root, message: "Human resume input requires an active authority pause." }
      };
    }

    const snapshot = prior_compiled_graph.launch.config_overrides;
    let configOverrides: GraphConfig | undefined;
    if (snapshot !== undefined) {
      try {
        configOverrides = restoreConfigOverrides((await readAuthoredGraph(run_root)).config, snapshot);
      } catch {
        return {
          exitCode: 1,
          output: {
            command: "resume", status: "failed", run_root, run_id: runRecord.run_id,
            message: "Cannot verify the original graph config overrides. Restore the run's authored_graph.json and compiled_graph.json before resuming."
          }
        };
      }
    }
    const configOptions = configOverrides ? { config_overrides: configOverrides } : {};
    const loaded = await loadAuthoredGraphDocument(currentWorkingDirectory, runRecord.graph_path, configOptions);
    const pathResolution = createGraphPathResolution(
      currentWorkingDirectory,
      runRecord.graph_path,
      loaded.absolute_path
    );
    const graphInvocation = { graphPath: loaded.absolute_path, reuseConfig: Boolean(configOptions.config_overrides) };

    if (!loaded.document) {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: "Original graph could not be loaded or normalized before resume.",
          run_root,
          run_id: runRecord.run_id,
          graph_path: loaded.absolute_path,
          path_resolution: pathResolution,
          next_steps: {
            graph_help: "agentflow graph-help",
            validate: createGraphCliInvocation("validate", graphInvocation)
          },
          diagnostics: loaded.diagnostics
        }
      };
    }

    const launch = resolveLaunchConfig(loaded.document, {
      launchProfile: runRecord.launch_profile,
      workspaceBackend: runRecord.workspace_backend
    });

    if (launch.diagnostics.length > 0) {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: "Original graph could not be launched with the stored run settings during resume.",
          run_root,
          run_id: runRecord.run_id,
          graph_path: loaded.absolute_path,
          path_resolution: pathResolution,
          available_profiles: Object.keys(loaded.document.profiles ?? {}),
          supported_workspace_backends: workspaceBackends,
          next_steps: {
            graph_help: "agentflow graph-help",
            validate: createGraphCliInvocation("validate", graphInvocation)
          },
          diagnostics: launch.diagnostics
        }
      };
    }

    const compilation = compileAuthoredGraph(
      loaded.document,
      launch,
      loaded.lowered_managed_nodes,
      {
        ...configOptions,
        ...(loaded.resolved_plugins ? { resolved_plugins: loaded.resolved_plugins } : {}),
        ...(loaded.resolved_skill_sources ? { resolved_skill_sources: loaded.resolved_skill_sources } : {}),
        graph_dir: dirname(loaded.absolute_path)
      }
    );

    if (compilation.diagnostics.length > 0) {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: "Original graph returned compile-time diagnostics before resume.",
          run_root,
          run_id: runRecord.run_id,
          graph_path: loaded.absolute_path,
          path_resolution: pathResolution,
          next_steps: {
            graph_help: "agentflow graph-help",
            validate: createGraphCliInvocation("validate", graphInvocation)
          },
          diagnostics: compilation.diagnostics,
          ...(compilation.compiled_graph ? { compiled_graph: compilation.compiled_graph } : {})
        }
      };
    }

    const activeRepoAliases = collectReferencedRepoAliases(compilation.compiled_graph!);
    const repoResolution = await resolveRepoSources(
      loaded.absolute_path,
      loaded.document,
      activeRepoAliases
    );

    if (!repoResolution.repo_sources) {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: "One or more repo sources could not be resolved before resume.",
          run_root,
          run_id: runRecord.run_id,
          graph_path: loaded.absolute_path,
          path_resolution: pathResolution,
          next_steps: {
            validate: createGraphCliInvocation("validate", graphInvocation)
          },
          diagnostics: repoResolution.diagnostics
        }
      };
    }

    const repoBindingDiagnostics = compareRepoBindings(
      Object.fromEntries(
        Object.entries(execution_manifest.repo_workspaces)
          .filter(([repoAlias]) => activeRepoAliases.includes(repoAlias))
          .map(([repoAlias, binding]) => [
          repoAlias,
          binding.source_path
        ])
      ),
      repoResolution.repo_sources
    );

    if (repoBindingDiagnostics.length > 0) {
      return {
        exitCode: 1,
        output: {
          command: "resume",
          status: "failed",
          message: "Resume requires the recompiled graph to resolve to the same repo source bindings as the original run.",
          run_root,
          run_id: runRecord.run_id,
          graph_path: loaded.absolute_path,
          path_resolution: pathResolution,
          diagnostics: repoBindingDiagnostics
        }
      };
    }

    const compiled_graph = compilation.compiled_graph!;
    const repo_sources = repoResolution.repo_sources;

    const {
      session,
      previous_status,
      preserved_node_count,
      restarted_node_count
    } = await createResumedRuntimeSession({
      run_root,
      graph_path: loaded.absolute_path,
      prior_graph: prior_compiled_graph,
      graph: compiled_graph,
      manifest: execution_manifest,
      prior_state: state,
      attempts,
      events,
      reset_supervisor_budget: resetSupervisorBudget
    });

    if (dryRun) {
      const resumePlan = await buildResumeDryRunPlan(compiled_graph, session, events);
      // Running owners are already confirmed inactive above. A real resume reconciles under its write lock.
      const reconciliationPending = runRecord.status === "running" ||
        (runRecord.status === "pending" && await isRecordedRunOwnerActive(runRecord) === false);

      return {
        exitCode: 0,
        output: {
          command: "resume",
          status: "dry_run",
          ...(reconciliationPending ? { reconciliation_pending: true } : {}),
          message: reconciliationPending
            ? "The saved run still appears active. This plan is provisional until resume reconciles the recorded executions. Node selection and interruption handoffs may change."
            : "Resume dry-run completed; no nodes were executed.",
          run_id: runRecord.run_id,
          run_root,
          graph_path: loaded.absolute_path,
          path_resolution: pathResolution,
          resumed_from_status: previous_status,
          preserved_node_count,
          restarted_node_count,
          would_start_node_count: resumePlan.start_nodes.length,
          ...createSupervisorDisplayFields(session),
          intervention_count: session.supervisor.intervention_count,
          supervisor_budget_reset: resetSupervisorBudget,
          supervisor_budget_remaining: session.supervisor.budget_remaining,
          resume_plan: resumePlan,
          next_steps: {
            resume: createResumeCliInvocation(run_root),
            resume_with_budget_reset: `${createResumeCliInvocation(run_root)} --reset-supervisor-budget`
          }
        }
      };
    }

    if (runRecord.status === "paused" && humanNote &&
        (!pause?.target_compiled_id || session.node_statuses.get(pause.target_compiled_id) !== "pending")) {
      return {
        exitCode: 2,
        output: { command: "resume", status: "paused", run_root, pause,
          message: "The paused node will not restart under this graph. Review the resume plan before providing guidance." }
      };
    }
    const workspaceWasNeverCreated = execution_manifest.workspace_backend === "worktree"
      && !events.some(event => event.type === "run.started")
      && Object.values(execution_manifest.repo_workspaces).every(binding => !binding.base_commit);
    const workspace = workspaceWasNeverCreated
      ? await initializeWorktreeWorkspace({ run_root, repo_sources })
      : await resumeWorkspaceFromManifest(execution_manifest, run_root);

    if (runRecord.status === "paused" && pause) {
      await recordHumanDecision();
      if (pause.target_compiled_id && humanNote) {
        session.supervisor.operator_guidance = { compiled_id: pause.target_compiled_id, decision_id: pause.decision_id, note: humanNote };
      }
      delete session.supervisor.pause;
      if (session.supervisor.status === "paused") session.supervisor.status = "healthy";
    }

    const progress = createRuntimeProgressReporter(compiled_graph);
    const scriptedCheckpointDecisions =
      runtimeEnv.AGENTFLOW_EVAL_CHECKPOINT_DECISIONS ?? environment.AGENTFLOW_EVAL_CHECKPOINT_DECISIONS;
    const checkpointExecutor = scriptedCheckpointDecisions
      ? createScriptedCheckpointExecutor({
          decisions: parseScriptedCheckpointDecisions(scriptedCheckpointDecisions)
        })
      : createInteractiveCheckpointExecutor();
    const resumed = await resumeCompiledGraph({
      on_event: (event) => {
        progress.onEvent(event);
      },
      run_root,
      compiled_graph,
      repo_sources,
      graph_path: loaded.absolute_path,
      authored_graph: loaded.document,
      compile_diagnostics: compilation.diagnostics,
      harnesses: {
        "codex-cli": createCodexCliHarness(
          environment.AGENTFLOW_CODEX_CLI_BIN ? { binary: environment.AGENTFLOW_CODEX_CLI_BIN } : {}
        ),
        "cursor-cli": createCursorCliHarness(
          environment.AGENTFLOW_CURSOR_CLI_BIN ? { binary: environment.AGENTFLOW_CURSOR_CLI_BIN } : {}
        )
      },
      executors: {
        checkpoint: checkpointExecutor
      },
      environment,
      ...(Object.keys(runtimeEnv).length > 0 ? { runtime_env: runtimeEnv } : {}),
      ...(signal ? { signal } : {}),
      resumed_session: session,
      prior_events: events,
      workspace,
      previous_status,
      preserved_node_count,
      restarted_node_count
    }, lock!);

    const artifactPaths = resolveRunArtifactPaths(run_root);
    const terminalFields = createRunTerminalFields(resumed.state, resumed.attempts, resumed.events);
    const deliveryFailed = resumed.state.delivery_status === "failed";
    const message =
      deliveryFailed
        ? "Run resumed to terminal graph state, but curated delivery failed verification."
        : resumed.outcome === "passed"
        ? "Run resumed and completed successfully."
        : resumed.outcome === "canceled"
          ? "Run resumed and was canceled."
          : resumed.outcome === "paused"
            ? "Run resumed and paused for human input."
            : "Run resumed and failed again.";

    return {
      exitCode: resumed.outcome === "passed" && !deliveryFailed ? 0 : 1,
      output: {
        command: "resume",
        status: resumed.outcome,
        message,
        run_id: resumed.run_id,
        run_root,
        graph_path: loaded.absolute_path,
        path_resolution: pathResolution,
        resumed_from_status: previous_status,
        preserved_node_count,
        restarted_node_count,
        counts: resumed.state.counts,
        ...createSupervisorDisplayFields(resumed.state),
        intervention_count: resumed.state.supervisor.intervention_count,
        supervisor_budget_reset: resetSupervisorBudget,
        supervisor_budget_remaining: resumed.state.supervisor.budget_remaining,
        delivery_package: `${artifactPaths.delivery_dir}/manifest.json`,
        ...(resumed.state.review_ready || deliveryFailed ? { review_brief: `${artifactPaths.delivery_dir}/01-review-brief.md` } : {}),
        repo_workspaces: resumed.state.repo_workspaces,
        workspace_change_artifacts: resumed.state.workspace_change_artifacts,
        attempt_count: resumed.attempts.length,
        ...terminalFields,
        artifacts: {
          run_file: artifactPaths.run_file,
          authored_graph_file: artifactPaths.authored_graph_file,
          compiled_graph_file: artifactPaths.compiled_graph_file,
          execution_manifest_file: artifactPaths.execution_manifest_file,
          compile_diagnostics_file: artifactPaths.compile_diagnostics_file,
          state_file: artifactPaths.state_file,
          events_file: artifactPaths.events_file,
          interventions_file: artifactPaths.interventions_file,
          summary_file: artifactPaths.summary_file,
          delivery_dir: artifactPaths.delivery_dir,
          workspace_changes_dir: artifactPaths.workspace_changes_dir
        },
        cancel_note: runCancellationText,
        next_steps: {
          validate: createGraphCliInvocation("validate", graphInvocation),
          resume: createResumeCliInvocation(run_root)
        },
        latest_run_state: resumed.state
      }
    };
  }
};
