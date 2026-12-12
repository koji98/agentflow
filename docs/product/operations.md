# Operations

This guide covers the operational loop for supervised Agentflow runs: validate, launch, inspect, resume, and review the delivery package.

## Local Setup

```bash
npm install
npm run build
```

For source-mode development, use `npm run <script> -- ...`. For packaged CLI checks after build, use `node dist/cli/index.js ...` or the linked `agentflow` binary.

The package also includes `af`, but that command is for agents inside a running node. Agentflow injects a generated `af` wrapper into each agent node's `PATH` with `$AGENTFLOW_RUNTIME_METADATA` pointing at that node's runtime contract.
Agents can run `af --help` and `af <command> --help` inside a node for the authoritative runtime CLI arguments, defaults, output shape, examples, and safety notes.

## Validate A Graph

```bash
agentflow validate --graph agentflow.graph.json
agentflow validate --graph agentflow.graph.json --strict
agentflow validate --graph agentflow.graph.json --show-compiled
agentflow validate --graph agentflow.graph.json --output-dir .task-runtime/validation/latest
agentflow validate --graph agentflow.graph.json --diagram-output graph.mmd
agentflow validate --graph agentflow.graph.json --diagram-image-output graph.svg
agentflow validate --graph agentflow.graph.json --diagram-image-output graph.svg --diagram-image-package @mermaid-js/mermaid-cli@latest
```

Default `validate` is the launch preflight. It checks authored graph normalization, launch profile/workspace resolution, compilation, full authoring review, local repo/command/harness readiness, plugin tool help, credential references, and context pointer/provenance analysis without launching a run or mutating workspace files.

- `--strict`: fail validation when serious authoring review findings are present.
- `--show-compiled`: does the compiled primitive graph match the operator's intent?
- `--output-dir`: write a validation package with compiled graph, Mermaid, review, readiness, and context files.
- `--diagram-output`: write a Mermaid diagram for the resolved compiled graph, scopes, artifacts, checks, supervision, and delivery surface.
- `--diagram-image-output`: can Mermaid CLI render that compiled diagram as an image for review? This uses `npx -y @mermaid-js/mermaid-cli` by default; use `--diagram-image-package` for a specific package spec, or `--diagram-image-renderer mmdc` for an installed local binary.

Always inspect `intent`, `supervision`, resolved profiles, managed expansions, plugin tools, and artifact handoffs before launching serious work.

For a graph with `{{config.target}}` or other parameters, pass the same values to validation and launch. Agentflow merges graph defaults, the JSON object from `--config-file`, then repeated `--config key=value` arguments. Dotted keys override individual fields. These values can change goals, commands and repo paths. They are saved in run artifacts, so keep credentials in `agentflow auth`.

```sh
agentflow validate --graph agentflow.graph.json --config-file inputs.json --config target=staging --strict
agentflow run --graph agentflow.graph.json --config-file inputs.json --config target=staging
```

## Unattended runs

Use the [project handoff guide](loop-model.md) and validate the graph from the launch environment. Test the profile with a short live run first. Local binary detection cannot prove that an account has access to the selected model. Keep the machine awake, keep the launching process alive, and retain the run root and worktrees. After a host restart use `agentflow resume --run-root <run-root> --dry-run` to inspect the restart plan. The CLI has no background service that relaunches after a reboot.

Watch `events.jsonl` for worker submissions, verifier retries, scheduled repairs and authority pauses. A `supervisor.diagnosis.started` event marks a project-level decision. The following `supervisor.decision` includes the selected owner, evidence, and plan when a repair is available. An explicit project review emits `verification.started` and `verification.completed` with `verifier_kind: "project"`. If review is interrupted or unavailable, resume with the same graph and workspaces. Valid completed work can be preserved. A changed graph can invalidate it.

On delivery, inspect `project_review` in `delivery/evidence/validation-ledger.json`. Follow the source execution for a disputed observation. Check both `graph_status` and `review_ready` in the delivery manifest. For Git worktrees the workspace patch is the result to inspect or apply. A failed capture retains the checkout for recovery.

## Resolve Plugins

```bash
agentflow plugin resolve --graph agentflow.graph.json
```

Run this after changing plugin `source`, `ref`, local `path`, workflow files, tool manifests, credential metadata, or graph plugin declarations. The command writes `task-runtime.plugins.lock.json` next to the graph. Validation and runtime use the lockfile, Git cache, and local-folder digests.

## Configure Plugin Auth

```bash
printf %s "$GITHUB_TOKEN" | agentflow auth set --scope github --key token --secret --value-stdin
agentflow auth list
```

Secret fields are stored in macOS Keychain and must be supplied with `--value-stdin` so the secret is not placed in the CLI argv. They are not exported into Codex CLI or Cursor CLI harness environments; generated plugin tool launchers resolve them only when starting the plugin tool subprocess.

## Launch

```bash
agentflow run --graph agentflow.graph.json
```

Important launch behavior:

- `workspace_backend: "worktree"` creates isolated Git worktrees. Failed, canceled, and paused runs retain their worktrees under the run root for resume. A successful run removes its worktrees after capturing the changes. Capture compares against the launch commit, including commits made by the worker. If a patch cannot represent an entry, such as a nested Git repository or a changed submodule, the run retains the checkout and records the cause in `capture-error.txt`.
- `workspace_backend: "inplace"` runs directly against the configured repo path.
- Codex CLI and Cursor CLI receive the same Agentflow context, `af` runtime CLI, plugin tool, artifact, timeout, and sandbox contract.
- Normal worker harnesses inherit native Codex/Cursor config by default to preserve direct-run quality. Set `profiles.*.harness_config.isolation: "isolated"` when reproducibility is more important than native harness parity. Runtime trust checks still force isolated config.
- Codex CLI profiles default native `approval_policy` to `"never"` so non-interactive harness runs do not stop for Codex approval prompts. Use the graph `sandbox` to set node authority; override `profiles.*.harness_config.codex.config.approval_policy` only for intentional direct-harness parity experiments.
- Codex runs have network access by default. This lets read-only judges start local test servers. File access still follows `sandbox`. A test that writes app files may still fail in a read-only run. See [Codex permissions](../technical/codex-permissions.md) for the network-off setting and CLI requirements.
- A worker has up to 72 hours per invocation. One hour without native progress or milestone updates triggers recovery. An active shell command can stay quiet for six hours. The graph can span multiple invocations over several days.
- A Codex worker can reconnect to its own thread twice within an attempt after a structured stream disconnect. An unfinished tool call blocks reconnection. Supervisor retries and `agentflow resume` start fresh sessions with recorded attempt memory and `af orient`. [Worker lifecycle](../technical/runtime-tooling.md#worker-lifecycle)
- `model: "auto"` leaves model selection to the configured harness. It does not switch between Codex CLI and Cursor CLI; choose the harness through `profiles`.
- `checkpoint` nodes are planned human gates inside repeat bodies; they prompt on a TTY when reached and feed pass, deny, or abort back into the graph.
- Supervisor authority pauses are not graph nodes; they require a typed runtime `AuthorityRequest`. Local context, validation, artifact, workspace, graph-contract, repo/sandbox/scope, and recoverable environment failures recover autonomously or fail with evidence instead of asking a human.
- Terminal runs write the delivery package after run completion.

For the implementation flow behind launch, node attempts, context pointer resolution, generated runtime tooling, supervision, and delivery, see `../technical/runtime-lifecycle.md`.

## Leave a run working

Give the worker a complete outcome, its acceptance criteria and the authority needed to finish. For example, one agent can implement a feature and publish a handoff, followed by a deterministic test command. Use a worktree to keep your checkout available. Configure needed credentials before launch. Reserve `checkpoint` nodes for runs where someone will answer at the terminal.

With GNU Screen installed, launch from the graph directory in a detached terminal. The launching shell can exit. Choose a session name that identifies this task.

```sh
agentflow validate --graph agentflow.graph.json --strict &&
  screen -dmS feature-work agentflow run --graph agentflow.graph.json
```

Run `screen -r feature-work` to watch the active run. Press Ctrl-A then D to detach. Screen closes the session when the process exits. The host must stay awake. After a reboot or process failure, there is no automatic restart.

Use `agentflow runs list --graph agentflow.graph.json` and `agentflow inspect <run-root>` to find the run. Both commands reconcile an interrupted run under its lock once the owner exits. Inspect the last attempt and use `agentflow resume --run-root <run-root> --dry-run` to see what would repeat. Before replaying a tool that changes an external system, check its receipt and the external state. A pending authority request waits for a decision through [resume](#resume).

When the run finishes, read `graph_status` and `review_ready` in `delivery/manifest.json`. A failed graph can still produce a complete review package. Follow [delivery review](#delivery-review) before applying changes.

## Progress Events

Terminal progress uses fixed status labels such as `RUN`, `PASS`, `FAIL`, `BLOCK`, `SKIP`, and `CANCEL` for node lifecycle lines.
Verification, repeat, supervisor, managed-pattern, and delivery updates are indented one level under the active flow so they scan as supporting events rather than additional graph depth.
TTY-like streams use gated color for status labels and muted metadata; pipes, CI logs, `NO_COLOR`, and `TERM=dumb` stay deterministic plain text.
Verification is visible as its own phase so transient verifier/check substrate failures are distinguishable from worker failures.

Important event types:

- `run.started`
- `node.started`
- `node.completed`
- `node.failed`
- `check.completed`
- `verification.started`
- `verification.retry`
- `verification.completed`
- `supervisor.decision`
- `supervisor.intervention.started`
- `supervisor.intervention.completed`
- `supervisor.intervention.failed`
- `supervisor.paused`
- `run.completed`
- `delivery.curation.started`
- `delivery.curation.completed`
- `delivery.curation.failed`
- `delivery.package.completed`

## Inspect A Run

```bash
agentflow inspect <run-root>
```

Inspect reports:

- run status and outcome
- supervisor status and intervention count
- failed nodes and stderr tails
- run summary path
- interventions ledger path
- delivery package manifest and review brief paths
- delivery artifact taxonomy counts when the delivery manifest is available
- recent events

Manual files worth opening:

- `<run-root>/events.jsonl`
- `<run-root>/interventions.jsonl`
- `<run-root>/delivery/manifest.json`
- `<run-root>/delivery/01-review-brief.md`
- `<run-root>/delivery/02-run-learnings.md`
- `<run-root>/delivery/03-audit-index.md`
- `<run-root>/delivery/evidence/validation-ledger.json`
- `<run-root>/summary.md`

Runtime coordination files are under `<run-root>/runtime/`. They are useful when debugging worker evidence and helper sub-nodes:

- `milestones/<execution>.json`: worker milestones and attached finding, decision, and validation evidence.
- `helpers/<helper-id>/session.json`: helper lifecycle, logs, and artifact paths.
- `observations.jsonl`: live human observations added without pausing the run.
- `human-resume-input.jsonl`: structured human input used when resuming paused runs.

Agents should orient with `af orient`, understand any provided plan/research/context before committing to execution milestones, publish durable results with `af artifact write <name>` or `af artifact write <name> --file <path>` for existing screenshots/PDFs/media, check mechanical readiness with `af complete check`, and record milestone evidence with `finding`, `decision`, and `validation` logs. A completed agent is not an online collaborator; inspect its artifacts, completion packet, milestone state, observations, and supervisor timeline rather than expecting live intervention.

On retries, `af orient` starts with retry orientation and runtime-authored attempt memory. It tells the agent the prior failure symptom, best resume point, restart boundary, workspace decision, progress to reuse, progress to discard, required next action, validation gate, and do-not-redo guidance before showing the unchanged contract. Use this instead of asking the agent to rediscover the entire prior attempt from raw logs.

Operators can add non-pausing live feedback with:

```bash
agentflow observe --run <run-root> "Reviewer note"
agentflow observe --run <run-root> --blocking "Backend worker unavailable" --blocked-on backend-worker
agentflow observe resolve --run <run-root> <id> "Worker restored"
```

`af orient` and `af complete check` surface active observations relevant to the current node. Observations are evidence, not graph edits; they do not change acceptance criteria, repo authority, sandbox, or declared artifacts.

When debugging what an agent actually received, use `../technical/context-and-artifacts.md` and `../technical/runtime-tooling.md` to map the agent context brief, runtime context state, generated wrappers, tool invocation ledgers, and credential isolation. `agentflow validate --graph <path>` reports context analysis before launch when a graph has broad globs, large docs, generated trees, missing static workspace/plugin context, missing CLI hints, or managed tool readiness issues. Runtime-produced context should appear as declared artifacts and downstream `ref` pointers, not as workspace files that only exist after an upstream node runs.

## Resume

```bash
agentflow resume --run-root <run-root>
agentflow resume --run-root <run-root> --dry-run
agentflow resume --run-root <run-root> --reset-supervisor-budget
agentflow resume --graph agentflow.graph.json --latest
```

Resume revalidates the current graph, recompiles it, and compares the new contract with the prior run.

Resume reuses the launch overrides even when the original config file has changed or been removed. Edits to graph defaults still apply to fields that had no launch override. Start a new run to change the overrides. When several runs share a graph path, use `--run-root` to select the intended run.

Completed work is preserved only when the node contract and graph-level `intent` and `supervision` contracts remain compatible. Node contracts include prompt-affecting support such as context pointers, skills, CLI hints, managed tool grants/config, declared artifacts, policy, commands/checks, and managed lowering metadata. If the human contract or supervision contract changes, affected completed work restarts so the final evidence matches the current graph.

A resumed worktree run continues in its recorded checkout, including uncommitted edits from completed nodes. Keep that checkout while the run may be resumed. If a retained checkout is missing, restore it or launch a new run. When retiring a failed run, remove its worktrees with `git worktree remove <workspace-path>` from the corresponding source repo after saving any changes you need.

Completed nodes can keep their original results on resume even if a context file, a glob match or repository instructions have changed. Launch a fresh run when you need every result checked against the current checkout.

Use `--dry-run` before resuming a complicated run. It reports preserved nodes, restarted nodes, initially startable nodes, supervisor status, and remaining budget without reconciling artifacts, creating workspaces, or executing nodes. Use `--reset-supervisor-budget` when the previous run exhausted recovery actions and the operator has changed the graph, environment, credentials, or other blocking condition enough to justify a fresh recovery budget.

When the recorded owner has exited and the run still appears active, dry-run returns `reconciliation_pending: true`. Its plan is provisional. Executing resume reconciles the recorded executions under the run lock before deciding which nodes and handoffs to use.

After cancellation, a verifier outage or a verifier authentication pause, a primitive agent can continue from its submitted work. The dry-run plan shows `submitted_execution_id` and `resume_stage: "verify_submission"` when the current workspace, artifacts, graph and relevant inputs still match. A fresh verifier reads the original worker's evidence. If its completed verdict also matches the recorded submission, `resume_stage: "use_verified_submission"` settles that verdict. Execution checks the evidence again at dispatch. A human note changes the worker's instructions and starts a new worker attempt.

When the submission changed or the worker stopped before submitting, `interrupted_attempt_id` can link a new worker to historical milestones, checks, and prior findings. The worker inspects the retained workspace, preserves intervening edits, and submits current evidence for independent verification. Managed nodes and restarted repeat scopes follow their own restart rules.

Paused runs require explicit human input when actually executing the resume:

```bash
agentflow resume --run-root <run-root> --human-action retry_with_guidance --human-note "Reviewed the policy pause; retry with this constraint."
```

Choose an action listed in the recorded pause. `retry_with_guidance` accepts an optional note. `add_context` requires a note. The resumed target receives the note in its context packet. `fail` records the rejection and leaves the run paused until the operator makes another decision.

Dry-run previews of paused runs do not require `--human-action` because they do not mutate state or continue execution.

Use this for supervisor pauses. Planned checkpoint prompts are handled during the original TTY run; if a checkpoint deny causes the surrounding repeat to continue, inspect the repeat attempts and operator feedback artifact rather than looking for `human-resume-input.jsonl`.

## Evaluation Lanes

Choose the smallest evaluation lane that matches the question:

- Use graph `check` nodes for in-run sensors that should gate flow or produce delivery evidence.
- Let outcome verification grade passing `agent` attempts against authored acceptance criteria. It writes per-attempt verifier artifacts and routes rejected attempts through supervision.
- Let supervisor `semantic_evaluation` spend intervention budget when a failed AI check or semantic uncertainty needs runtime recovery evidence.
- Use managed pattern evaluation when the evaluation loop is part of a reusable authored workflow, such as `pattern_deep_work`.
- Use `agentflow eval` for offline workflow suites that compare scenarios, variants, and repeated trials with required criteria, quality criteria, trajectory checks, and deterministic environment simulation. It follows Anthropic's [Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents), adopts useful ADK eval mechanics, and writes `.task-runtime/evals` artifacts, including `eval-run.json`, `evaluation-ledger.json`, trial `trace-packet.json`, `scorecard.json`, `benchmark.json`, and `report.md`; exit status follows infrastructure failures and `benchmark.threshold_passed`.

## Run Eval Suites

Use `evals.md` as the canonical eval guide. The operational loop is:

```bash
agentflow eval validate evals/agentflow-workflow-quality
agentflow eval run evals/agentflow-workflow-quality --variant current --scenario all --trials 3 --eval-root .task-runtime/evals/workflow-quality --concurrency 4
agentflow eval report .task-runtime/evals/workflow-quality --format markdown
agentflow eval inspect .task-runtime/evals/workflow-quality --scenario missing-dependency-docs --variant current --trial 1
agentflow eval compare .task-runtime/evals/workflow-quality --baseline current --candidate terse
```

For prompt/context iteration against larger local repo fixtures:

```bash
npm run setup:eval-repos
agentflow eval validate evals/agentflow-capability-workflows
agentflow eval run evals/agentflow-capability-workflows --variant current --scenario all --trials 1 --eval-root .task-runtime/evals/capability-workflows --concurrency 2
```

Run `validate` before `run`; it catches missing scenario files, graph templates, variant files, criteria, rubrics, scripts, and environment fixtures before any expensive harness work starts.

Use simulated sentinels as regression gates, not as release proof. Release-confidence claims require:

```bash
npm run validate:release-confidence
```

That command runs the standard checks, validates the sentinel suite, and runs all five validation sentinels with three trials. Do not claim production or release confidence from unit tests, build output, smoke validation, prompt validation, or simulated sentinel runs alone.

Review eval output in this order:

1. `<eval-root>/report.md`
2. `<eval-root>/benchmark.json`
3. failing trial `scorecard.json`
4. failing trial `criteria-results.json`
5. quality criterion `ai-check-result.json` and `judge-packet.json`
6. trial `trace-packet.json`
7. the underlying Agentflow run root named in `run-root.txt`

For real Codex-backed eval plumbing, run:

```bash
node scripts/validate-real-evals.mjs --harness codex-cli
```

The real validator skips only when `codex-cli` is unavailable. When the binary exists, incomplete artifacts, invalid criteria scorecards, invalid quality output, or incorrect expected behavior fail validation.

## Delivery Review

At terminal state, first check `delivery/manifest.json` for `graph_status`, `delivery_status`, and `review_ready`. Review in this order when `review_ready` is true, or when `delivery_status` is failed and you are inspecting the deterministic failure package:

1. `delivery/01-review-brief.md`
2. `delivery/02-run-learnings.md`
3. `delivery/03-audit-index.md` only when debugging or auditing raw evidence
4. evidence files named by `delivery/manifest.json`
5. internal runtime artifacts only for resume debugging, failed repair diagnosis, or low-level audit

The review brief is the primary human handoff: outcome, reviewer decision, success contract, changed files, final declared artifacts, validation evidence, active risks, recovered issues, and intervention summary. Run learnings capture future improvements for workspace docs, tests, scripts, graph shape, prompts, skills, tools, plugins, and evals. Both files are curated by a required read-only delivery curator and verified against deterministic evidence. The audit index maps runtime context state, tool ledgers, milestones, supervisor timeline, and runtime logs without making them the default review path.

`delivery/manifest.json` keeps semantic machine keys for human entrypoints and evidence files. `delivery/evidence/delivery-source.json` is the deterministic source packet and `delivery/evidence/curation-verdict.json` is the trust check for the curated Markdown. Generated human-facing Markdown files use numeric prefixes so local file browsers present the review order clearly. If curation fails, Agentflow still writes a deterministic failure package and a delivery-failure review brief, but `review_ready` remains false even when `graph_status` passed.

## Applying Captured Changes

When a worktree run produced changes that should be moved into another checkout:

```bash
agentflow apply --run-root <run-root> --repo main --target /path/to/checkout
```

Delivery records the SHA-256 of each cumulative Git patch in its change map. Agentflow generates the patch from a captured tree and checks that the verified work and its saved artifacts still account for the delivery. If those bytes change before capture, inspect the repository’s `capture-error.txt`. Resume preserves the workspace and revalidates the affected node and its dependents.

`apply` checks the captured digest and feeds those exact bytes to Git. It refuses a replaced, truncated, or unbound patch before changing the target.

Point `--target` at the Git worktree root. Use `--allow-dirty` only when the target checkout's existing changes are intentional. Use `--commit-message` to commit the captured paths. Those paths must be clean before applying. Unrelated staged files stay in the index.

## Local Validation Before Merge

```bash
npm run typecheck
npm test
npm run build
npm run validate:smoke
```

`validate:smoke` runs lightweight package checks and exercises the built CLI against the repeat fixture across Codex CLI, Cursor CLI, `inplace`, and `worktree` combinations. It does not rerun the full `npm test` suite.
