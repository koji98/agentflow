# Runtime Lifecycle

This document explains the implementation path from an authored graph to a terminal run. For operator commands, use `docs/product/operations.md`; this page focuses on how those commands work internally.

## High-Level Flow

```mermaid
sequenceDiagram
  participant Human
  participant CLI as agentflow CLI
  participant Graph as graph loader
  participant Runtime
  participant Harness as Codex/Cursor
  participant Supervisor
  participant Delivery

  Human->>CLI: validate --graph
  CLI->>Graph: load, normalize, validate, compile
  Graph-->>CLI: diagnostics, compiled summary, Mermaid
  Human->>CLI: run --graph
  CLI->>Graph: compile same contract for execution
  CLI->>Runtime: runCompiledGraph(compiled_graph)
  Runtime->>Runtime: write run root and preflight readiness
  Runtime->>Runtime: initialize workspace backend
  Runtime->>Harness: execute reachable node attempt
  Harness-->>Runtime: result, stdout/stderr, final response
  Runtime->>Supervisor: observe checkpoint health
  Supervisor-->>Runtime: continue, repair causal target, or request authority
  Runtime->>Runtime: verify final graph requirements and route safe repairs
  Runtime->>Delivery: capture accepted work and write terminal delivery package
  Delivery-->>Human: review brief, run learnings, audit index
```

## Validate

Validation follows the same front half as a run, but stops before execution:

1. Load the graph file and resolve paths relative to the graph directory where appropriate.
2. Normalize authored fields into the v1 graph contract.
3. Expand managed patterns and plugin workflow nodes into authored primitive graph nodes.
4. Resolve launch settings from `defaults` and `profiles`.
5. Compile the graph into primitive runtime nodes, edges, scopes, resolved tools, credential specs, and artifact references.
6. Run full authoring review diagnostics.
7. Run local readiness checks for repos, commands, ambient CLI hints, harnesses, plugin tool help, credentials, and context pointers.
8. Optionally emit compiled JSON, a validation package, Mermaid text, or a rendered Mermaid image.

`validate --show-compiled` is the most direct way to inspect the contract the runtime will execute. `validate --output-dir` writes a reusable validation package. `validate --diagram-output` is for reviewing graph shape, dependencies, scopes, and artifact handoffs visually.

## Compile

Compilation is the boundary between human-authored structure and the runtime scheduler.

```mermaid
flowchart TD
  authored["Authored graph"] --> managed["Lower managed patterns and plugin workflows"]
  managed --> tools["Resolve graph and node tool declarations"]
  tools --> nodes["Create executable compiled nodes"]
  nodes --> scopes["Create sequence, parallel, repeat, and cleanup scopes"]
  scopes --> edges["Create dependency edges"]
  edges --> refs["Validate artifact refs and repeat selectors"]
  refs --> compiled["Compiled graph"]
```

Compiled nodes carry the effective policy needed to launch them: repo alias, profile name, workspace backend, harness, model, sandbox, artifact repair policy, context list, declared artifacts, selected skills, ambient CLI hints, and granted managed tools.

Authored ids remain visible for humans. Compiled ids are stable runtime ids that include scope context, especially inside managed patterns and repeat bodies. The `authored_to_compiled` map preserves that relationship for inspection, delivery, and resume.

## Run

`runCompiledGraph` creates the run root and writes the first durable artifacts before doing substantial work. The runtime then:

1. Writes `run.json`, `compiled_graph.json`, `execution_manifest.json`, `state.json`, and initial event files.
2. Evaluates readiness that must block execution, such as missing repos, commands, env vars, plugin tool help, credentials, or harness binaries for reachable nodes.
3. Initializes the workspace backend:
   - `inplace` binds repo aliases to the configured checkout paths.
   - `worktree` creates isolated Git worktrees under the run root and retains them across failed, paused, and canceled runs. After a successful run and workspace capture, the runtime removes them.
4. Starts the scheduler loop with the compiled topology.
5. Opens an attempt directory for each runnable node.
6. Materializes context and prepares runtime tooling for harnessed agent nodes.
7. Executes the node through an agent harness, local `exec`, deterministic check, AI check, or checkpoint executor.
8. Records result files, logs, artifacts, events, state, and supervisor decisions.

Parallel attempts share an ordered event stream. The runtime appends each event before publishing its matching run record and state snapshot by atomic file replacement. Live readers can see a previous complete snapshot while the next event is being persisted.

## Node Attempt Boundary

Each attempt is the unit of execution and audit. A typical agent attempt includes:

- `agent/context.md`, `runtime/context.json`, and `human-debug/context-provenance.json`
- `agent/attempt-memory.md` and `runtime/attempt-memory.json` on retry attempts
- `runtime/tools/runtime.json`, `state.json`, generated `bin/af`, and generated plugin wrappers
- stdout/stderr logs from the harness or local command under `human-debug/harness/`
- `human-debug/tools/index.jsonl` and paired tool input/output payloads when generated wrappers are used
- declared output artifacts under the attempt artifact directory or workspace paths
- reserved artifacts such as `agent_response`, `stdout`, `stderr`, and `verification_json`
- `workspace-changes/` snapshots for agent, exec, and check attempts that reach the execution boundary
- `runtime/verifier.json` and `human-debug/verifier/verdict.md` for passing agent attempts after declared artifacts materialize

Normal agents read `agent/`, declared `artifacts/`, and explicit context pointers. Files under `human-debug/` are audit-only unless a diagnostic supervisor helper is explicitly asked to inspect them.

The attempt boundary matters because supervisor interventions attach to a specific attempt, downstream refs select from attempts, and resume decides whether completed attempts remain compatible with the current compiled contract.

Managed deep-research internals add one attempt-local workspace layer before context resolution. Angle, synthesis, and publisher attempts run against a disposable investigation workspace materialized from the current source state. The public workspace backend does not change, and graph authors cannot request this backend. Temporary exploratory edits inside the investigation workspace are audit/debug evidence and are discarded after the attempt; they are not source workspace mutations or delivered implementation changes.

Retries are evidence-based continuations, not blind reruns. When the supervisor schedules a retry, it records a structured intervention decision: failure fingerprint, prior strategy, selected strategy, resume point, restart boundary, workspace decision, evidence to reuse, evidence to discard, material delta, required next action, validation gate, and fallback if the same tactic repeats. The best restart boundary is not always the smallest one; unsafe, contaminated, over-broad, or wrong-direction progress can require a full failed-attempt reset, while transient verifier failures should rerun only verification. Same fingerprint plus same strategy plus same boundary plus no material delta is invalid. Attempt memory is then derived from runtime events, workspace snapshots, milestones, artifacts, completion packets, verifier results, and the recovery decision. `af orient` is the retry front door: it starts with retry orientation and attempt memory, then shows the unchanged success contract, artifacts, milestones, context, and support. Raw logs, provenance, case files, recovery plans, and debug tool payloads stay out of normal retry prompts.

Managed pattern internals also emit `managed.progress` events at meaningful boundaries such as internal node completion, ordinary deep-work completion feedback, repeated no-delta stalls, and managed repeat exhaustion. Ordinary managed feedback stays inside the pattern while the pattern can still make progress. A failed loop-body attempt inside a repeat consumes the repeat budget just like a failed gate when it has no authored failure continuation and no concurrent active work in the same repeat iteration; downstream nodes are blocked only after the repeat exhausts. When deep work repeats the same blocker without material delta, or when a managed repeat exhausts its authored cycles, the runtime records managed progress evidence and routes the failed boundary through the normal supervisor path. The supervisor may retry only when it can attach a material delta such as a requirement evidence map, repaired context, changed validation strategy, workspace cleanup, safe environment repair, target rerank with evidence, or accepted artifact repair.

## Supervision

The supervisor is engine-side control logic. It is not a separate always-running agent. It observes every executable checkpoint at scheduler boundaries and stays out of the way when the node is healthy. A failed or rejected checkpoint is treated as a symptom, not automatically as the root cause.

```mermaid
flowchart TD
  checkpointResult["Checkpoint result"] --> healthy{"Healthy?"}
  healthy -- yes --> continueGraph["Continue graph"]
  healthy -- no --> caseFile["Write causal case file"]
  caseFile --> cone["Build upstream causal cone"]
  cone --> target["Rank recovery targets"]
  target --> budget{"Recovery budget and typed authority state available?"}
  budget -- no --> authority["Typed authority pause or contractual failure"]
  budget -- yes --> decision{"Needs project diagnosis?"}
  decision -- yes --> inspect["Compare eligible owners against the current project"]
  inspect -- unsupported --> stop["Stop and record the unresolved gap"]
  inspect -- supported --> repair["Prepare correction under the owner's existing permissions"]
  decision -- no --> repair
  repair --> delta{"Material delta recorded?"}
  delta -- no --> stop
  delta -- yes --> rerun["Rerun failed gate"]
  rerun --> healthy
```

Difficult recovery choices emit `supervisor.diagnosis.started` before the read-only model call. A recovery decision uses `project-state.json` for context. When the supervisor consults a model to select an owner, `diagnosis.md` and `diagnosis.json` record its request and validated decision or error. The project state links the selected worker's next result and the original symptom's next result separately. See [session ownership](architecture.md#session-ownership-and-recovery-decisions).

Supervisor decisions are written to event streams, `supervisor-timeline.jsonl`, `interventions.jsonl`, and state. Budget-spending recovery chains attach machine state under the symptom attempt's `runtime/supervisor/` directory and raw diagnostic evidence under `human-debug/interventions/`. If the selected recovery target is upstream, the target writes normal attempt folders and the chain links the symptom, target, material delta, and rerun gate.

For a failed check, the supervisor follows passed edges through other checks in the same execution scope. A reference to a current agent artifact can identify a producer across repositories. Otherwise writable agents in the checked repository can own the repair. Two to eight eligible owners require a diagnosis citing the failed check and the chosen execution. If that decision is unsupported, the run stops. A larger candidate set, pinned historical inputs and paths across an `exec` or checkpoint keep the failure at the check. The runtime excludes producers whose output is already in use by an active consumer or has been consumed by another agent, command or checkpoint. A verifier outage or typed authority request stays local to the node that reported it.

Before committing an upstream retry, the scheduler marks previously passed downstream checks pending and records their IDs in `supervisor.retry_scheduled`. It keeps old attempts for audit. Once the producer passes, the scheduler evaluates gates in dependency order. In a Deep Work repair this regrades the criteria in the current iteration before rebuilding the scorecard.

Failure routing is structured-control-plane only. The classifier reads trusted typed `AuthorityRequest` records, runtime-owned `failure_code` metadata, structured completion packets, outcome-verifier categories, repeated failure fingerprints, and node kind. Stdout, stderr, agent responses, verifier summaries, helper prose, and debug tool files can explain evidence, but they do not choose recovery class or pause a run.

For recovery-oriented actions, the supervisor records a failure fingerprint, writes requirement evidence maps, causal case files, target rankings, recovery chains, recovery plans, runtime overlays, and material deltas as machine state, emits `supervisor.retry_scheduled`, queues the owner with a dispatch time, and injects a compact `agent/supervisor-recovery.md` brief into the selected target's next attempt prompt and context. A retry without a material delta is blocked so the supervisor does not spend budget repeating the same failed tactic. Generic retry advice and target changes without evidence are not material deltas. Retry delays apply to the scheduled owner. Independent branches can still complete or dispatch during the wait, and cancellation wakes the scheduler. The default retry delay is 10 seconds with exponential backoff capped at 2 minutes. `AGENTFLOW_RETRY_BASE_DELAY_MS` and `AGENTFLOW_RETRY_MAX_DELAY_MS` override the values.

Recovery envelopes include a runtime-owned resume decision. Resume points are `continue_from_prior_progress`, `continue_from_milestone`, `repair_artifacts`, `rerun_verification`, `repair_validation_strategy`, `repair_workspace`, `fresh_retry`, or `fail_contract_gap`; restart boundaries identify the actual retry surface: verification, artifact repair, milestone, work-list item, managed-pattern phase, node attempt, or upstream target. `fresh_retry` is reserved for cases where prior progress is absent, unsafe, irrelevant, or explicitly rejected by structured verifier evidence such as wrong-direction or contaminated-progress categories. For an agent node, the [outcome verifier](outcome-verification.md) retries transient failures on the completed worker evidence within the current attempt. Exhaustion stops the run, including inside a repeat. Siblings that finish while the run is stopping still record their results without scheduling further recovery.

Context pointer packaging can fail before the harness runs. Those failures are classified as `context_contract_failure`, analyzed with the shared run-ready context analyzer, and retried with a compact `supervisor_context_repair` packet when the supervisor can safely repair the packaging without changing graph authority.

Workspace repair uses the node-start baseline and node-end snapshots captured around every agent/exec attempt. If a failed attempt is classified as a forbidden or unrelated workspace edit, the overlay restores tracked files from the pre-attempt snapshot and removes untracked files introduced by that failed attempt before the retry is scheduled. Preexisting dirty workspace state is preserved as audit context and is not counted as a node-local read-only violation. For deep-research internals, source dirtiness is snapshot provenance and playground edits happen inside the disposable investigation workspace. Environment repair is intentionally narrower: it refreshes per-execution runtime tool wrappers and PATH/runtime metadata on the retry without mutating global machine state.

Authority pauses are last resort. The runtime pauses only when a trusted component emits a typed `AuthorityRequest`: missing credentials, missing harness authentication, planned checkpoints, external side-effect approval, or operator-authored pause. Product ambiguity, graph contract gaps, repo/sandbox/scope expansion, local context, artifact, workspace, validation strategy, and recoverable environment issues recover autonomously or fail contractually with evidence.

## Resume

Launch and resume take an exclusive operating-system lock on the run root through delivery and the final summary. The lock uses a local SQLite transaction in `.owner.sqlite`. The operating system releases it if the owner exits or is killed. Inspectors acquire the same lock before repairing an interrupted run and reload the snapshots under that lock. If the attempt record already contains a completed result, recovery keeps it even when the last snapshot still lists the attempt as active.

When a supervisor decision or recovery plan requires operator authority, the runtime atomically writes the paused state before publishing the decision or intervention. The snapshot retains the decision ID, target execution, allowed resume actions, and remaining supervisor budget across an interruption.

1. Load the prior run root and run state.
2. Re-load and recompile the current graph with its saved launch overrides.
3. Compare the prior compiled graph and current compiled graph.
4. Preserve completed attempts only when the graph intent, supervision contract, and node contracts remain compatible.
5. Invalidate affected nodes and dependent work when contracts changed.
6. Continue the scheduler loop from the reconstructed session.

`runs list --graph` and `resume --graph --latest` locate runs by path before any graph interpolation. When overrides were supplied, `compiled_graph.json` records their key structure and SHA-256 digest under `launch.config_overrides`. Resume selects exactly those fields from the merged config in `authored_graph.json` and checks the digest before loading the current graph. A missing or inconsistent saved value blocks resume. The current graph supplies all remaining defaults and the schema used for validation.

Node compatibility includes prompt-affecting support and execution contract fields: repo, dependencies, intent, effective policy, context pointers, selected skills, CLI hints, managed tool grants/config, declared artifacts, commands/checks, and managed lowering metadata. Raw pointed file contents, glob matches, instruction files, and debug/provenance files do not by themselves invalidate completed nodes unless the compiled graph contract changes.

With the same graph-level policy, node contract edits and repeat restarts discard incompatible automatic recovery instructions and their failure fingerprints. Resume checks each upstream repair directive against its target and original symptom, even if the run stopped before it recorded the recovery chain. When a chain exists, its resume destination must also remain compatible. The runtime retains intervention history, spent budget and unrelated compatible recovery work.

If the supervisor had scheduled a repair of a previously passed producer, resume runs that repair and its invalidated checks before retrying the failed downstream node. A newer passed producer execution supersedes a directive naming its older attempt.

For an interrupted [Deep Work](../product/patterns/deep-work.md) project repair, the rejected review records the execution worker, generated finalizer and affected checks. If the repeat is still running and the approved plan remains valid in the active cycle, resume retains its cycle number and spent intervention. The scheduler finishes any pending criteria and the scorecard before rebuilding the publication. A changed plan, invalidated repeat input or incompatible graph uses ordinary restart rules.

For a canceled, compatible compiled agent node without a managed runtime, resume can supply a read-first pointer to historical evidence from the snapshot-selected execution. The previous attempt stays outside the downstream artifact registry. An already scheduled supervisor action takes precedence. Repeat-scope restarts and invalidated node contracts use ordinary startup. A continuation worker must still produce its own evidence, satisfy the completion gate, and pass independent outcome verification. If a crash leaves a known execution without an attempt record, resume reserves its identifier and starts a fresh attempt.

The selected worker's milestone ledger can supply progress recorded before its first completion check or after its latest preview. Entries must identify the same run, compiled node and execution. A saved completion packet can also supply historical gaps. A conflicting packet identity suppresses the note. Each recorded command and result describes what that worker reported at the time.

`agentflow resume --dry-run` stops after reconstruction and reports what would be preserved, restarted, and initially startable without reconciling artifacts or creating workspaces. `--reset-supervisor-budget` keeps compatible completed work but restores the supervisor budget from the current graph, which is useful after fixing an exhausted run's graph or environment.

Paused supervisor runs additionally require explicit `--human-action` and optional `--human-note` when execution actually resumes; dry-run previews do not require human input. Planned checkpoint decisions are different: they happen during the original TTY run and are represented as checkpoint outcomes and operator feedback artifacts.

## Delivery

Terminal runs always attempt to write the delivery package. Runtime first collects deterministic evidence from state, attempts, events, checks, interventions, workspace changes, milestones, and declared artifacts. It writes `delivery/evidence/delivery-source.json`, `delivery/evidence/delivery-source.md`, the audit/index evidence files, and `delivery/03-audit-index.md`. A required read-only delivery curator then uses the supervisor profile to write the human-facing `delivery/01-review-brief.md` and `delivery/02-run-learnings.md`. Runtime verifies those curated files against `delivery/evidence/delivery-source.json` and records the result in `delivery/evidence/curation-verdict.json`.

Delivery is derived from final runtime state. Final accepted attempts and artifacts are the review surface; failed prior attempts that were later repaired or retried are listed as recovered issues, not active follow-ups. Active failures are reserved for unresolved terminal failures or active blocking observations. Curation checks the visible text for failure claims. A risk can cite a recovered node’s handoff without changing the node’s status.

The review brief summarizes the checks relevant to the decision, including their outcomes and scope. Agentflow links the full validation ledger from the brief before verification. The ledger retains each recorded milestone command and result, including earlier failures. For a single successful agent whose final response is the deliverable, the brief also links that response directly. Verification checks the brief's links, artifact references, failures and explicit validation claims against the source.

A curator can correct the format or content of its brief once with immediate feedback. Retryable execution errors have a 60-second delay before the second call. An operator cancellation interrupts this delay and prevents another curator call.

After unsuccessful or canceled curation, Agentflow can verify a deterministic brief built from the same evidence. The manifest records the reason when this fallback succeeds, including `curator_canceled` if cancellation stopped curation. If the fallback fails verification, the CLI reports `delivery_status=failed` and `review_ready=false`. The graph retains its terminal status. Reviewers can inspect the failure brief, audit index, source evidence and curation verdict.
