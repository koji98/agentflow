# Architecture

Agentflow has four runtime layers:

1. `src/graph/`: normalize, validate, and compile authored graphs.
2. `src/runtime/`: execute compiled primitive nodes with durable state.
3. `src/supervisor/`: classify failures, spend bounded action budgets, and run policy-bounded interventions.
4. `src/runtime/delivery/`: collect run evidence and write the review package.

The authored graph remains the source of intent. The compiled graph is the executable contract. Runtime artifacts are the audit log. The delivery package is the human review surface.

Agentflow also has an offline eval system in `src/evals/`. It is outside the graph contract: eval suites use version `"1"` files to run normal version `"1"` Agentflow graphs across scenarios, variants, and trials, then grade the resulting run artifacts.

For a more detailed implementation walkthrough with diagrams, see `runtime-lifecycle.md`, `context-and-artifacts.md`, and `runtime-tooling.md`.

## Session ownership and recovery decisions

The unit of continuity is one project. There are three different reasons to invoke a model. Mixing them makes the same conversation responsible for doing the work, explaining its failure and certifying its own success.

| Responsibility | Session lifetime | What survives |
| --- | --- | --- |
| Worker | A native harness session owns a substantial outcome. A safe Codex stream disconnect can reconnect to that exact thread. | Workspace, milestones, operation receipts, artifacts, and a fingerprinted submission. |
| Supervisor | The runtime owns one decision history for the run. A hard decision uses a fresh read-only session with a point-in-time project record. | Eligible targets, cited executions, prior tactics, the next worker result **and the result of the original gate**, budget and unresolved examples. |
| Verifier | Fresh read-only review of a submission or the integrated result. | Verdict, observations for the graph requirements and exact cases to recheck. |

A permanent supervisor chat would need to survive compaction, a CLI crash, changed evidence and both harnesses. It could also defend a repair it proposed. Instead the runtime reconstructs the decision from durable sources at the time of the failure. A fresh reviewer sees the current work and is free to reject an earlier strategy. Earlier recommendations are evidence, never new scope. [Project state](../../src/supervisor/project_state.ts) builds the same view for recovery and final review.

### Example of an ambiguous failure

Two workers produce the count and signed total on a receipt. Both pass independently. The integrated check sees an incorrect total. A local failure message only says the check failed. Repeating the check could spend the entire recovery budget. Arbitrarily rerunning both writers risks breaking the correct count.

1. [Causal analysis](../../src/supervisor/causal.ts) follows dependencies and artifact references. It excludes owners whose prior results cannot safely be replaced. It can offer up to eight eligible upstream executions at a join.
2. The runtime charges one intervention and records the pending diagnosis. [Project diagnosis](../../src/supervisor/project_diagnosis.ts) inspects the approved goals, selected evidence, user constraints, progress, failed check, prior attempts and remaining gates. It can distinguish a transient change to a correct file from a persistent defect in the test. A repair includes a target execution, a concrete reason, what to preserve, a next step and a way to falsify the repair.
3. The runtime verifies that the cited executions are current and the target is eligible. An unsupported choice cannot redirect a writer. With several possible owners and no supported diagnosis, recovery stops. A model cannot authorize a publication, grant credentials, lower the bar or add retries.
4. The selected worker receives the correction under its original contract. The scheduler reopens affected checks. The next diagnosis records whether the original check passed even if the repair worker passed locally. Identical output with a reworded diagnosis alone cannot renew the same strategy. The final reviewer inspects both figures together.

For a first, actionable local defect the verifier can supply the correction directly. Simple deterministic failures still use runtime policy. The supervisor also considers project-level diagnosis for stalled workers, recurring failures and unsuccessful cross-node repairs. The spend is bounded by the graph's intervention budget. Diagnosis is event-driven and has no continuous chat process watching every token. A busy, unproductive worker can evade specific stall detectors until its wall deadline. Use observable intermediate outcomes for especially costly work.

See [the product rationale](../product/loop-model.md#hand-off-a-project), [worker liveness](runtime-tooling.md#worker-lifecycle), and [project acceptance](outcome-verification.md#project-acceptance).

## Where an unattended run can go wrong

| Failure | Runtime response | Remaining limit |
| --- | --- | --- |
| The graph describes an implementation but misses the real user need | Validation exposes the resolved graph. Review checks each approved requirement. | No reviewer can recover an unstated requirement reliably. Include examples and outcomes visible to the user. |
| A worker loses its connection midway through work | Reconnect a safe Codex turn, otherwise use durable progress and a bounded recovery decision. | An interrupted external effect needs a receipt or independent reconciliation before retry. |
| A worker is silent or repeats the same failing command | Idle and wall limits, process group shutdown, and diagnostic evidence bound the attempt. | Varied busywork can still look productive. A machine restart needs explicit CLI resume. |
| Another branch overwrites verified work | Serialize conflicting workspaces, verify artifact fingerprints and inspect the integrated result. | An earlier branch check only covers what it saw. Place consumer checks after the join. |
| A reviewer fails or asks for work beyond scope | Retry malformed verdicts against the same submission. Require a blocker to cite an approved requirement and an example. | A model can still misjudge scope or evidence. A user-facing executable test provides an independent signal. |
| A repair helps one component and breaks another | Reopen affected gates, keep the prior examples and review the result again. | If safe replay is impossible or the budget runs out, report the gap and preserve evidence. |
| Delivery differs from the reviewed work | Compare Git trees and artifact fingerprints during capture and retain the worktree on failure. | Ignored files and external state need explicit artifacts or receipts. Non-Git in-place runs lack a Git tree comparison. |

### Measuring reliability

In the [repository supervision study](../../evals/agentflow-engineering-parity/studies/repo-supervision/README.md) both arms passed all 72 prewritten group evaluations. Two of six supervised runs exhausted their budgets. Further probes found defects even in accepted work. A high node pass rate alone would hide both problems.

For a new project class, freeze the user-facing probes before running trials. Give a direct harness and Agentflow identical inputs, permissions, model and clean starting trees. For each run, apply the actual delivery to a clean checkout and test it independently. Count accepted deliveries that fail a probe, correct results blocked by review, human interventions, repeat failures, elapsed time and cost. Preserve adverse cases as regression tests. Repeat with a disconnect, an interrupted review, a late regression and a blocked dependency. A short fault injection establishes behavior under that fault. Only long live trials can measure sustained unattended success.

## Authored Graph

Required top-level fields:

- `version`
- `graph_id`
- `intent`
- `graph`

Common top-level fields:

- `repos`
- `defaults`
- `profiles`
- `supervision`
- `plugins`
- `skill_sources`
- `tools`
- `capabilities`
- `config_schema`
- `config`

`intent` is required because supervision and delivery need a stable human contract:

```json
{
  "goal": "Ship checkout timeout handling.",
  "constraints": [
    "Do not change the public API.",
    "Do not make unrelated refactors."
  ],
  "acceptance_criteria": [
    "Timeouts return a typed error.",
    "Tests cover retry behavior."
  ]
}
```

The normalizer rejects unknown graph fields and invalid enum values. Missing `intent.goal` is a hard schema error.

Repository and profile authority stay explicit outside `intent`. Top-level `repos` bind aliases to local checkouts, top-level `profiles` define harness authority, and executable nodes choose `runtime.repo` and `runtime.profile`. Scope boundaries and out-of-scope notes are authored in graph-level or node-level `intent.constraints`. Constraint strings should be prohibition-style boundaries that start with `Do not`; put positive success requirements in `acceptance_criteria`.

Support surfaces are intentionally non-authoritative. `support.context` points at static workspace files, static workspace globs, static plugin files, or prior artifacts and must explain `what` the pointer is plus `why` this node needs it. Files produced during a run must be declared artifacts and consumed with `ref`, not hidden workspace-file dependencies. `skill_sources` declare installable skill collections, `capabilities` bundle selected skill refs, managed tool grants, and ambient CLI hints, and top-level `tools` is a managed plugin tool registry rather than a global grant.

## Compilation

Compilation lowers the authored graph into primitive runtime structures:

- executable nodes with stable compiled ids
- flow edges for `sequence`, `parallel`, and `repeat`
- scopes for cleanup, repeat, and parallel behavior
- resolved profiles and workspace policy
- resolved plugin workflow expansions
- resolved selected skill metadata
- resolved plugin tool contracts granted to each node
- ambient CLI hints granted to each node
- supervision contract copied into the compiled graph
- graph and node intent copied into executable nodes

Managed patterns compile into generated primitive subgraphs. The public authored node id remains the handoff boundary; generated internal ids are implementation details visible through `validate --show-compiled`.

## Runtime Session

Runtime state tracks:

- run status and outcome
- node statuses and attempts
- repeat scope iteration state
- cleanup state
- repo workspaces
- supervisor status, action budget, pause state, and intervention count
- event sequence

Terminal runs write stable resume and audit state such as `run.json`, `compiled_graph.json`, `execution_manifest.json`, `state.json`, `events.jsonl`, `interventions.jsonl`, `nodes/`, and `workspace-changes/`, plus the human-facing `delivery/` package.

## Context And Artifacts

Nodes receive context through a pointer packet under the execution directory:

- `agent/context.md`
- `runtime/context.json`
- `human-debug/context-provenance.json`

Context sources are:

- `workspace_file`
- `workspace_glob`
- `plugin_file`
- named prior artifacts through `ref`

Authored context lives under node `support.context`; the runtime resolves source pointers and writes a manifest table with each item’s name, kind, pointer, `what`, and `why`.

Artifacts are declared with `artifacts` and produced from either:

- `output_dir`: files under `$AGENTFLOW_OUTPUT_DIR`
- `workspace`: files under the node workspace

Reserved automatic artifacts:

- `agent_response`
- `verification_json`
- `stdout`
- `stderr`

Downstream nodes should consume named artifacts, not rediscover scratch files.

See `context-and-artifacts.md` for the context resolution lifecycle, repeat selectors, and how artifact refs are derived from `ref`.

## Harness Contract

Codex CLI and Cursor CLI are adapters behind one Agentflow harness contract. Both receive:

- the same rendered prompt envelope
- the same agent-facing context brief
- the same generated `af` runtime CLI
- the same artifact contract
- the same plugin tool contract
- the same sandbox and timeout policy
- the same `$AGENTFLOW_OUTPUT_DIR`

Both adapters also support `check_kind: "ai"`. AI checks run in the read-only sandbox and must return structured evaluation JSON. Codex checks have network access by default so they can start local test servers; app files stay read-only. See [Codex permissions](codex-permissions.md). Cursor runs with JSON output enabled and uses Cursor model ids directly; graphs must not set `reasoning_effort` on Cursor profiles or Cursor agent/check nodes.

Continuity comes from Agentflow artifacts and resume logic, not from assuming persistent harness chat state.

## Agent Runtime CLI

`af` is Agentflow's in-node runtime CLI. It is generated into the same per-execution `runtime/tools/bin` directory as plugin tool wrappers, then injected onto the harness `PATH`. The package also exposes `af` as a binary after build, but the primary contract is the generated in-run command.

The runtime metadata file referenced by `$AGENTFLOW_RUNTIME_METADATA` includes run id, graph id, agent id, node id, workspace path, runtime artifact destination, context paths, declared artifacts, granted plugin tool metadata, and non-secret credential metadata. It does not contain credential values. Runtime preflight checks required credential availability before the agent runs; secret fields stay in macOS Keychain and are resolved only for the plugin subprocess. Default agent-facing prompts and `af orient` do not expose transient artifact destination paths; agents publish declared artifacts with `af artifact write <name>` or `af artifact write <name> --file <path>`.

`af` commands are runtime-owned and file-backed against the run root. In sandboxed harnesses, the generated wrapper sends the command to the parent Agentflow broker through an ephemeral `/tmp` request channel; the parent performs the canonical run-root write and returns stdout/stderr to the agent. This keeps the agent command surface simple while preventing harness writable-root differences from causing artifact, milestone, or completion-packet failures.

- `af orient` orients the node against the current runtime contract and context pointers.
- `af milestone add/log/complete/block` records macro work state and audit evidence.
- `af artifact write <name>` publishes declared artifact bytes from stdin; `--file <path>` copies an existing workspace/output file for binary evidence such as screenshots, PDFs, traces, or archives.
- `af complete check` builds the mechanical completion packet for the current attempt.
- `af` runtime command policy allows normal workers to use only orientation, milestones, artifact writes, and completion checks.
- `af spawn --role <evidence_mapper|causal_investigator|verification_auditor|repair_planner>` creates a read-only supervisor helper only when runtime orchestration authority is explicitly present.
- `af spawn --purpose <investigation|implementation|verification|repair>` remains the managed-pattern helper form for bounded helper work with selected plugin tools when that authority is explicitly available.

The default `af --help` surface is intentionally small because it is part of agent correctness. It shows the normal completion loop commands and omits debug/orchestration commands such as `diagnose`, `learn`, `tools list`, and `spawn`. `af <command> --help` is credential-free reference text; executing the command still requires the current runtime command policy to allow it.

Agentflow-provided `af` and plugin tool calls append per-execution `human-debug/tools/index.jsonl` records when invoked through the generated wrappers. The records include command identity, redacted argv, exit code, duration, and paths to paired input/output payloads.

Agents do not rely on synchronous coordination with other graph nodes. Durable work moves through declared artifacts, worker evidence is recorded in milestone state, helper sub-node coordination stays under the parent node's runtime contract, and completion state moves through `completion-packet.json` rather than final-response claims.

See `runtime-tooling.md` for the generated `af` wrapper, plugin launcher, credential isolation, harness environment, and tool invocation ledger flow.

## Supervision

The supervisor is engine-side runtime logic, not a second always-running agent. Every executable node is a supervised checkpoint: `agent`, `exec`, `check`, `checkpoint`, and managed-pattern internals all carry an `intent` block with `goal`, `acceptance_criteria`, and normalized `constraints`. The supervisor observes each attempt, records health evidence, and stays out of the way when the checkpoint is healthy.

Supervisor capabilities:

- `review`: read-only quality judgment. It can describe defects, risks, and evidence quality, but cannot retry, mutate, or pause.
- `diagnosis`: read-only root-cause analysis. It may inspect audit/debug evidence through runtime-authorized diagnostics, but cannot pause.
- `intervention`: runtime control. It chooses the recovery boundary, workspace decision, preserved work, discarded work, required next action, and validation gate.
- `environment`: bounded runtime unblocks such as retry backoff, harness readiness checks, context refresh, tool-wrapper refresh, or declared setup rerun. It cannot edit source code.
- `authority`: the only human-pause path, and only after trusted typed `AuthorityRequest` metadata.
- `memory`: runtime-authored retry orientation derived from events, workspace diffs, milestones, artifacts, scorecards, verifier results, and completion packets.

Action inputs:

- `accept`
- `accept_with_warnings`
- `retry_with_guidance`
- `repair_artifact`
- `rebuild_context`
- `run_diagnostic`
- `pause_for_authority`
- `semantic_evaluation`
- `fail`

The graph contract exposes one required supervisor profile, `supervision.profile`, plus one recovery budget, `supervision.max_total_interventions`. Evidence gathering, artifact repair, outcome verification, and supervisor helper work use the supervisor profile while still respecting the selected target node's repo, sandbox, credential, and tool authority. This keeps supervisor work explicit even when the failed checkpoint is a deterministic `check`, `exec`, or `checkpoint` with no authored worker profile. Internal recovery can apply a runtime operation such as current-node repair, upstream-node repair, artifact repair, context repair, validation-strategy repair, workspace repair, environment repair, causal-cone investigation, or authority pause without adding graph fields.

Supervisor decisions are stored in `supervisor-timeline.jsonl` and mirrored into `state.json`. Budget-spending recovery chains attach machine state under the symptom attempt's `runtime/supervisor/` directory and raw diagnostic material under `human-debug/interventions/`, while any repaired upstream target writes normal attempt folders that are linked from the chain. Each recovery writes an `InterventionDecision` with failure fingerprint, prior strategy, selected strategy, restart boundary, workspace decision, preserve/discard lists, material delta, evidence refs, required next action, validation gate, and fallback if the same tactic repeats. Durable authority pauses set run status to `paused` and include resume options plus the recovery plan that explains the precise unblock request.

The supervisor classifier does not parse failure prose to choose control flow. It routes from trusted typed authority requests, runtime-owned `failure_code` metadata, structured completion packets, outcome-verifier categories, repeated-fingerprint state, and node kind. Error strings, stdout/stderr, plugin debug logs, agent responses, verifier summaries, and helper findings are evidence for humans and diagnostic helpers; they cannot select `pause_for_authority` or a specialized recovery class by themselves.

On a failed or rejected executable attempt, the symptom is not automatically treated as the cause. The runtime persists the exact rendered prompt, builds a causal case file, constructs an upstream cone from graph edges, artifact producers, context provenance, prior attempts, workspace diffs, repeat/managed state, and verification evidence, then ranks likely recovery targets. The supervisor repairs the nearest intent-aligned cause first, reruns the failed gate, and continues only when each retry records a material delta: pointer context changed, a requirement evidence map was produced, a target was reranked with evidence, validation guidance changed, workspace was repaired, environment was repaired, or an artifact was repaired. Generic advice to reread the recovery brief is not a material delta. Same fingerprint plus same strategy plus same boundary plus no material delta is invalid; the supervisor must change boundary, take a bounded environment action, or fail contractually. Budget is spent once per recovery chain, not once per helper, gatherer, target attempt, or rerun gate.

Context contract failures are deterministic recovery cases. Missing static `workspace_file`, `workspace_glob`, and `plugin_file` inputs fail launch preflight before any node starts. Runtime context recovery is reserved for failures that can only be known during execution, such as required artifact refs that the producer did not publish or a file deleted after preflight. When runtime context cannot be packaged, the supervisor writes `context-analysis.{json,md}`, writes `context-repair-patch.json`, and retries with a compact repair packet before the authored context. The repair packet contains a bounded file index, sample matches, largest files, default ignored roots, omitted-entry provenance, and live workspace paths for manual inspection. It does not change graph intent, node intent, repo authority, sandbox, or declared artifacts.

Workspace and environment repair are also runtime overlays, not graph contract features. Workspace repair consumes the node-start and node-end snapshot artifacts for the failed attempt and restores only that attempt's tracked/untracked diff before retry. Preexisting dirty workspace state is labeled as preexisting audit context, not node contamination. Environment repair is limited to safe local substrate refresh, such as regenerating runtime tool wrappers and PATH/runtime metadata for the next attempt.

Evidence gatherers can inspect local context, mine local patterns, read dependency metadata, gather read-only external context, run diagnostic probes, rejudge semantic failures, or investigate the failed attempt. External context is allowed by default for evidence gathering, but it cannot change graph intent, acceptance criteria, repo authority, sandbox authority, or declared artifacts.

Artifact repair is part of the same causal recovery chain. A downstream failed check can target the upstream artifact producer; a missing or bad artifact can target the node that owned that artifact contract; a malformed final publish can target the managed node's graph-addressable publish phase. Repair prompts receive the responsible node contract, downstream failed evidence, prior attempts, relevant artifacts and context, and the exact authority boundary they may use. The repaired artifact is accepted only if it satisfies the declared artifact contract.

Failed harness attempts do not publish declared artifacts, even if they wrote files in the output directory before failing. Those files can be surfaced as prior-attempt evidence for later repair or retry prompts, but downstream refs and delivery handoffs only consume artifacts materialized from successful attempts or accepted repairs.

`retry_with_guidance`, `rebuild_context`, `run_diagnostic`, and `semantic_evaluation` all feed the same causal recovery loop, but they no longer mean "rerun the worker with advice" by default. Review and diagnosis produce evidence; intervention chooses the boundary and writes the structured decision. A retried or repaired target receives a supervisor recovery case before the original authored task, and the same case is resolved into runtime context as `supervisor_recovery_envelope`. When context repair is active, `af orient` surfaces the active recovery and context pointers. The case names the symptom node, selected recovery target, requirement evidence map, material delta, forbidden actions, and unchanged graph/node authority. Retry attempts are scheduled with an exponential delay: 10 seconds by default, capped at 2 minutes, and overridable with `AGENTFLOW_RETRY_BASE_DELAY_MS` and `AGENTFLOW_RETRY_MAX_DELAY_MS`.

Supervisor diagnostics use runtime-authorized `af diagnose failure`, `af diagnose graph-cone`, `af diagnose attempt`, `af diagnose context`, `af diagnose artifacts`, `af diagnose workspace`, `af diagnose validation`, `af diagnose evidence-map`, and `af diagnose recovery-delta`. `af learn <failure-kind>` returns focused recovery playbooks for common failure classes. Fixed helper roles are available to supervisor or managed orchestration when a case proves the need: `evidence_mapper`, `causal_investigator`, `verification_auditor`, and `repair_planner`. They are read-only, cannot request plugin tools, and cannot request or decide human pause. Managed patterns may still use purpose-based implementation helpers for bounded internal work. There is no standalone `af wait`; use `af spawn ... --wait` only when runtime orchestration authority exists and the parent needs a terminal helper result before continuing.

Managed monitoring and supervisor events:

- `managed.progress`
- `supervisor.decision`
- `supervisor.intervention.started`
- `supervisor.intervention.completed`
- `supervisor.intervention.failed`
- `supervisor.gate_rerun_scheduled`
- `supervisor.retry_scheduled`
- `supervisor.paused`

## Human Gates And Pauses

Agentflow has two human-in-the-loop mechanisms, and they are intentionally different.

`checkpoint` is authored workflow structure. It is a planned human gate that reviews a declared artifact at a known point in the graph. In this release, checkpoints are valid only inside `repeat` bodies so a deny decision can feed the next iteration with operator feedback. A checkpoint used as the repeat `until` node behaves like the loop's planned decision sensor: pass exits the loop, deny can drive another iteration, and abort cancels the run.

`pause_for_authority` is the persisted run state for a typed authority pause. It is not an authored node, and the supervisor reaches it only after a trusted runtime component emits an `AuthorityRequest`. Trusted producers are checkpoint execution, credential/readiness preflight, harness adapters, and explicit operator input. The fixed authority categories are missing credentials, missing harness authentication, planned checkpoints, external side-effect approval, and operator-authored pauses. Free text from agents, verifiers, helpers, stderr, plugin tool debug files, and completion blockers cannot create an authority pause. Graph contract changes, repo/sandbox/scope expansion, product ambiguity, local context gaps, validation issues, artifact failures, workspace pollution, and recoverable environment failures recover autonomously or fail contractually with evidence. A pause writes durable run state, records `supervisor.paused`, sets the run status to `paused`, and waits for `agentflow resume --human-action ...`.

This mirrors the durable interrupt/resume shape used by production agent runtimes: the run state is persisted before asking a human, resources are released, and resume input is recorded as part of the audit trail. Agentflow implements that locally through run-root artifacts rather than a remote checkpoint database.

## Checks And Evaluation

Checks are sensors. They produce evidence for the run, not hidden control-plane behavior.

`check_kind: "deterministic"` runs a local command and can use `pass_if` with an exit code or JSON path.

`check_kind: "ai"` invokes the configured harness and normalizes semantic evaluation JSON into a structured record. The shared transport carries an evaluator surface so authored AI checks, managed criteria, and eval quality judges keep separate target packets and schemas instead of sharing one broad judge contract.

`on_failure: "continue"` keeps soft verification evidence visible while allowing control flow to continue. Operational failures such as spawn errors, timeouts, cancellation, invalid context, missing env files, and missing required artifacts remain hard failures.

Evaluation has five lanes:

- Graph `check` nodes are in-run sensors. They are authored into the graph and can gate flow, repeat loops, or evidence collection.
- Outcome verification is runtime enforcement for passing `agent` attempts. It runs after declared artifacts materialize, writes `runtime/verifier.json` and `human-debug/verifier/verdict.md`, and can turn a claimed pass into an `outcome_verification` failure routed through supervision.
- Supervisor `semantic_evaluation` is an intervention. It is chosen by the supervisor after a failed AI check or semantic uncertainty, spends intervention budget, and writes supervisor evidence.
- Managed pattern evaluation is authored workflow structure. `pattern_deep_work.completion` expands into command criteria, targeted rubric criteria, a deterministic scorecard gate, and a bounded repair loop as part of the compiled graph. `pattern_work_list` deterministically freezes a planned item list, runs one managed item execution per frozen item, verifies item outcomes, and publishes stable graph-addressable artifacts.
- `agentflow eval` is offline workflow evaluation. It runs file-backed suites of scenarios, variants, and repeated trials against Agentflow workflows, grades hard facts with required criteria, rates qualitative behavior with quality criteria, and writes eval artifacts under `.task-runtime/evals`; it does not replace in-run checks. Quality judges receive trace-focused packets and cannot override deterministic hard blockers. Its design follows Anthropic's [Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) and adopts ADK-style criteria, trajectory evaluation, and deterministic environment simulation.

## Offline Eval System

`src/evals/` owns the workflow benchmark path:

- `types.ts`: v1 suite, scenario, variant, criteria, environment, trace packet, scorecard, and benchmark contracts.
- `suite.ts`: suite loading, path-specific validation diagnostics, graph-template rendering, and strict judge JSON parsing.
- `runner.ts`: trial environment setup, local docs/tool fixture wiring, deterministic simulation proxy wiring, normal `agentflow run` execution, trace packet writing, criteria evaluation, scorecard aggregation, reports, inspect, and compare.
- `trace.ts`: normalized packet extraction from run roots, including trajectory, supervisor recovery-learning evidence, prompt/context diagnostics summaries, delivery state, and compact metrics.
- `graders.ts`: custom script criterion execution and quality criterion invocation through the same Codex/Cursor-compatible harness interface as AI checks.

Eval runner inputs are local files. A trial copies the scenario repo environment, optionally initializes git, optionally starts a local docs environment, optionally places copied tool fixtures on `PATH`, optionally creates deterministic simulation proxy tools, renders a graph template with scenario/variant/environment placeholders, and runs the rendered graph through the normal runtime. When a run root exists, grading proceeds even if the graph failed or paused so expected failure and expected pause cases can be scored.

Eval artifacts are rooted at `<eval-root>` and include `eval-run.json`, `evaluation-ledger.json`, `suite-snapshot.json`, `benchmark.json`, `report.md`, and per-trial directories containing `rendered-graph.json`, `trial.json`, `trace.jsonl`, `trace-packet.json`, `criteria-results.json`, `criteria/`, `judge-results/`, `scorecard.json`, and `summary.md`.

Required deterministic criteria are authoritative for hard facts: final graph status, required artifacts, forbidden edits, delivery evidence, expected trajectory, expected supervisor classifications/gatherers/actions, forbidden supervisor actions, and recovery-learning diagnoses. Quality criteria are for qualitative dimensions such as artifact quality, evidence use, context handling, supervisor recovery quality, tool discipline, noise efficiency, and delivery auditability. Variant ids are anonymized in quality packets. A quality criterion fails closed when the trace outcome is non-passing, even if the LLM returns a high score.

See `../product/evals.md` for authoring guidance, CLI usage, artifact layout, and the built-in dogfood suites.

## Plugin Tools

Plugin-bundled tools are runtime-visible CLI capabilities. Tool exports declare:

- callable name, derived from graph declaration alias or `plugin-tool`
- `executable`
- `description`
- optional config schema for non-secret managed tool `config` values
- optional credential scopes

Policy rules:

- declaring a managed tool in top-level `tools` registers it for reuse; granting it through node support or a capability is the operator approval to expose that CLI to that agent
- tool wrappers run inside the same node sandbox and timeout
- credential values are checked by runtime-owned preflight, and credential values plus non-secret managed tool `config` values are resolved for the plugin subprocess without exporting them into the Codex or Cursor harness environment
- plugin manifests do not declare default CLI arguments; exact tool CLI arguments belong in the tool's `--help` and are passed by the agent when invoking the callable tool
- `config_schema` only validates graph-provided default config values
- executable `--help` is required for every plugin tool, must run without credentials or side effects, and is checked by `agentflow validate --graph ...`

## Delivery Package

Terminal delivery is part of the runtime contract. The package collector reads final run state, events, attempts, checks, interventions, git metadata, milestones, and artifacts. Deterministic evidence remains the source of truth, and a required read-only delivery curator uses the supervisor profile to synthesize the two human-facing files.

- `01-review-brief.md`: curated primary human handoff with outcome, reviewer decision, contract, changed files, final artifacts, validation evidence, active risks, recovered issues, and intervention summary
- `02-run-learnings.md`: curated future-run improvements for workspace docs, tests, scripts, graph shape, prompts, skills, tools, plugins, and evals
- `03-audit-index.md`: map to runtime context state, tool ledgers, milestone files, supervisor timeline, runtime logs, and resume/debug files
- `evidence/`: semantic machine files for delivery source, curation verdict, artifact index, change map, validation ledger, decision log, intervention trace, milestones, and workspace improvements
- `manifest.json`: semantic file map and taxonomy

The manifest keeps semantic entrypoint maps and an explicit `artifact_taxonomy` object:

- `human_entrypoints`: review brief, run learnings, and audit index
- `declared_artifacts`: final accepted graph outcome artifacts grouped by node/artifact name
- `resume_required`: stable files needed for resume and replay
- `audit_trail`: events, attempts, tool invocation ledgers, and workspace-change captures
- `debug_only`: raw logs, runtime context/provenance, tool sidecars, and runtime coordination files
- `empty_or_noop`: empty ledgers/logs or no-change captures that should not look important

Prior failed attempts that were later retried or repaired are reported as recovered issues. They remain audit evidence but are not active follow-up items.

If delivery curation or verification fails, graph control-flow status remains the terminal graph outcome, but the CLI returns delivery as failed and the run is not review-ready. This keeps the promise that a terminal run returns verified human-facing evidence, not just a raw diff.

## Resume

Resume compares the prior compiled contract with the current compiled contract. Changes to `intent` or `supervision` invalidate completed work because they change the human contract or policy contract. Node compatibility also includes prompt-affecting support such as context pointers, selected skills, CLI hints, managed tool grants/config, declared artifacts, policy, commands/checks, and managed lowering metadata.

When the contract is compatible, resume preserves completed attempts and continues from the durable run state. When it is not compatible, affected nodes restart under the new compiled contract.
