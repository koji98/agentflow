# Outcome Verification

Outcome verification is the runtime contract that grades every passing `agent` node attempt against the graph and node intent before the engine is allowed to mark the attempt `passed`. It is always on; there is no per-profile flag and no per-node opt-out.

The verifier starts with the node intent and its task-defining sources. It reviews each distinct outcome required at this stage. On a retry, that includes the requested repair and the rest of the delivered work. When evidence leaves a material gap, the verifier can derive an expected result from the contract and check what a consumer actually receives. A useful blocker establishes why the conditions are supported and how the submission caused the mismatch. Uncertain scope belongs in a non-blocking finding. The runtime uses the same read-only session for these judgments.

## Why It Exists

Without an external grader, an agent that "claims" to satisfy the acceptance criteria is the only authority that says it did. Outcome verification turns acceptance criteria into a real runtime contract: the agent does the work, then a fresh-context judge with no edit authority audits the captured response, declared artifacts, milestone evidence, and supporting workspace-change provenance against the authored intent.

## Where It Runs

Outcome verification runs only for `agent` nodes that:

- exited with `status === "passed"` and `outcome === "passed"`,
- produced a completion packet with `completion_status: "ready_for_verification"`,
- were not canceled mid-attempt.

It is skipped for `check`, `checkpoint`, `pattern_*`, and `exec` nodes because those nodes have their own direct execution contract: command result, pass criteria, checkpoint decision, managed scorecard, artifacts, and workspace diff. Those executable nodes still require `intent.goal` and `intent.acceptance_criteria`; the supervisor uses that intent to diagnose causal failures and choose safe recovery targets.

## Project acceptance

The graph remains the human-approved contract. The runtime assigns stable positions to its goal, acceptance criteria and constraints. It never adds obligations inferred from a reviewer preference. A pass needs exactly one observation per position, each naming a runtime-listed source. For example, the response for a goal and one criterion includes

```json
{
  "passed": true,
  "summary": "The installed CLI reads signed amounts.",
  "findings": [],
  "coverage": [
    { "id": "goal", "source": "S1", "evidence": "The delivered CLI reads the requested path and sums its signed entries." },
    { "id": "acceptance_1", "source": "S2", "evidence": "The recorded CLI check on [12,-5,3] printed 10." }
  ]
}
```

For one ordinary worker its independent outcome verifier covers both contracts in one invocation. When several stages contribute, a fresh read-only supervisor session checks the actual integrated work before delivery. It reads `project-review/<review-id>/sources.json` for the approved requirements, currently selected execution IDs, artifact and log paths, repository paths, Git trees, prior failure examples and eligible repair owners. The review is also required after managed agents. Pure command and check graphs retain their deterministic execution semantics.

The parser verifies coverage membership, uniqueness, and nonempty observations. The model judges their substance. Use executable checks for outcomes that require stronger evidence. Missing required proof can block acceptance. Stress conditions beyond the agreed operating range belong in advisory findings. Earlier local passes alone cannot prove the current project works.

A rejection can name one eligible compiled `repair_node`. The runtime computes eligibility from the graph and workspaces. It reopens that owner under its existing scope and intervention budget, reruns affected downstream and same-workspace sibling checks, and rechecks the original examples at the next project review. Deep Work can refresh the current cycle's criteria, scorecard and generated publication. Arbitrary commands, completed human gates, unrelated managed cycles and other workers cannot be replayed by this mechanism. Without a safe owner the rejection stays visible. Only trusted typed requests can pause for authority.

The supervisor stores the result in `state.json` and `delivery/evidence/validation-ledger.json` under `project_review`. Review artifacts live under the review directory or the sole worker's execution. A teardown that changes the checkout triggers a new read-only review with no automatic replay. Capture verifies reviewed Git trees and submitted artifact fingerprints. Unexplained drift or failed worktree capture prevents successful delivery and retains the checkout. Non-Git in-place workspaces lack a Git tree comparison.

## Inputs

The verifier receives:

- Graph intent: goal, acceptance criteria, constraints.
- Node intent: authored id, compiled id, attempt and iteration indices, goal, acceptance criteria, constraints. Runtime ledgers retain execution ids for joins, but prompt-facing verifier guidance relies on paths and attempt ordinals.
- On a repair, the worker gets a read-first context file with the original failing cases. The fresh verifier receives these cases directly in its prompt. Each identifies the exact authored requirement, input or source location, expected result, original observation, and any references.
- If the node has authored context, the prompt points to its context manifest. This lets the verifier open task-defining files or upstream artifacts using the same references as the worker. Recovery notes explain the prior attempt. The authored criteria define what is due.
- Workspace path and a per-node workspace-change summary with paths to full audit artifacts (see `node-workspace-snapshots.md`).
- Completion packet facts: status, blocking reasons, missing artifacts, and packet path.
- Milestone evidence recorded by the node, especially `decision` and `validation` milestone logs with summaries, commands, results, and completion evidence.
- The agent's captured response (`agent-response.md`) as an inline snippet.
- Each declared artifact's metadata: path, description, content type, media kind, byte size, SHA-256, preview metadata, and text excerpt only when the artifact is text.

Text excerpts have a fixed byte budget. The `truncated_artifacts` metadata identifies partial excerpts. Binary artifacts have metadata and paths for inspection. The verifier receives workspace change counts and paths to the patch and changed files. It can inspect current files directly when the requested outcome is a repository change.

### Evidence from tool calls

When a worker reports a value from a tool, the judge can compare it with the result of the relevant call. The verifier prompt includes a short record of observed calls from the current attempt when available. This handoff gives the judge no additional tool permissions.

- Every Codex worker uses the [Codex CLI JSON event stream](https://learn.chatgpt.com/docs/non-interactive-mode). Agentflow records completed and failed `mcp_tool_call` events in memory with the run and execution IDs, including calls made before a same-attempt reconnect. Direct MCP events in the worker diagnostics retain the server, tool and status.
- For plugin CLI tools, Agentflow reads the existing wrapper log under the attempt's `human-debug/tools/` directory. It selects granted tools with matching run and execution IDs, excludes help requests, and uses the recorded exit code. The log is local and potentially writable by the worker. A successful exit alone gives limited evidence about the operation.

The runtime examines small JSON objects from successful results for short scalar values. `matched` identifies values also present as whole tokens in the response or declared artifact excerpts shown to the verifier. `absent_from_excerpts` names fields whose values occur nowhere in those excerpts, even as substrings. For example, when an exact receipt ID is required, a submitted UUID and an absent receipt value can establish a mismatch if the relevant call and complete answer are both in view. The judge must check which call, claim and field correspond. Formatting, truncated excerpts, omitted calls and other representations can limit the comparison.

The summary retains at most eight calls per source, six fields per call and about 4 KiB of call records. It omits arguments, raw errors, opaque content, credential-like fields and values absent from the excerpts. The existing plugin debug files, worker messages and shell diagnostics can still contain sensitive data. Missing evidence is inconclusive. Verifying a durable external effect requires an independent observation of that effect.

## Verification Posture

The verifier leans passing unless it has strong, concrete, actionable blocker evidence. Ambiguous, incomplete, or lower-confidence evidence should usually become a non-blocker finding rather than a retry.

The completion packet establishes mechanical readiness. For semantic verification, use the evidence that bears on each criterion. For a report, inspect the report and its sources. For a repository change, inspect the delivered behavior across all attempts. Use recorded commands and tool calls for what they demonstrate, including operations with external effects that must never be repeated for verification. A worker's explanation can clarify a decision. A per-attempt diff helps locate changes, with ownership uncertain when nodes share a workspace.

A passing verdict means the verifier found sufficient evidence for the node contract. It carries no numerical quality score. An offline comparison can uncover additional defects, or distinguish maintainability and cost among submissions that satisfy the task. Its test cases can be held back, while its required outcomes should be visible to the worker and verifier in the shared brief.

## Verifier Invocation

The verifier launches a fresh session using the supervision profile.

- `promptKind` is `"outcome_verification"`.
- The harness session is fresh (`executionId` is suffixed with `__verifier`) so verifier and executor never share working memory.
- `sandbox` is `"read-only"`. The harness applies its read-only permissions.
- `tools` is empty. The verifier has filesystem read access via the harness default but no plugin tools.
- `nodeAcceptanceCriteria` and `nodeConstraints` on the verifier invocation enforce JSON-only output.
- `rubric` carries the rendered verifier prompt, which is what the harness sees verbatim.

## Output Schema

The verifier must respond with a single fenced JSON block:

```json
{
  "passed": false,
  "summary": "East includes a credit that the published total omits.",
  "findings": [
    {
      "severity": "blocker",
      "category": "incorrect_output",
      "evidence": "East rows sum to 23. The published total is 28.",
      "recommendation": "Include credits when aggregating regional totals.",
      "witness": {
        "criterion": "Every regional total equals the sum of its ledger rows.",
        "input": "ledger.json, East rows 1–3 including the -5 credit",
        "expected": "East total 23",
        "observed": "East total 28"
      },
      "references": ["ledger.json", "totals.json"]
    }
  ]
}
```

Every model-reported blocker needs a witness. The criterion quotes an authored acceptance criterion, constraint, or goal exactly. Non-blocking findings carry evidence and a recommendation. On rejection, the runtime adds each distinct blocker witness to the prior cases and retains the original input, expectation and first observation of each case. In Deep Work, each node keeps its failing examples across cycles until the completion gate passes. A worker that passes verification can still have its examples rechecked if a later scorecard failure starts another cycle. Other repeat scopes keep IDs within the current iteration. Managed work lists keep them within the current item. Compatible resumes retain prior cases.

Only a passing verdict with outstanding cases needs a `rechecks` array. Each record gives the original `id`, the exact `input` inspected, the current `observed` result, supporting `evidence`, and a `status` of `satisfied` or `out_of_scope`. The latter requires evidence that the authored contract excludes the original expectation. The verifier can repeat a safe, read-only probe or cite an independent artifact or receipt for the same input. Witness text never launches a command. The parser checks each ID, exact input, status and evidence presence. The fresh verifier judges the substance of the cited evidence. A rejected verdict carries its findings forward and leaves every prior case open.

The parser tolerates the JSON block being surrounded by an opening or closing fence and recovers from missing fences. It rejects:

- Prose-only responses with no JSON.
- Invalid core fields, such as a non-boolean `passed`, an empty `summary` or a finding with an invalid `severity`.
- A failed verdict without blockers, a pass with blockers, or a pass without a distinct, evidenced recheck resolving each original input. A missing, substituted or still-failing case on a pass triggers a verifier retry.

After a launch failure, an unsuccessful exit, or an unreadable verdict, the runtime can call the verifier again on the same evidence. Schema errors are appended to the next prompt so the verifier can correct its response. Each call has its own output directory. A revised prompt is recorded in `human-debug/verifier/session/call-N/prompt.md`. The runtime allows up to three calls, waiting 250 ms before the second and 1 s before the third. Each call gets the smaller of its configured timeout (capped at 600 s) and the remaining allowance. The allowance for all calls and waits is twice that capped timeout plus 250 ms. Process shutdown and file writes can take additional time. Cancellation, a typed authority request, or a harness reporting an unavailable or unsupported configuration ends local retries immediately.

For an agent node, each scheduled retry emits `verification.retry`. Local retries leave the shared supervisor intervention budget intact. If the verifier still cannot return a verdict, the runtime persists the failure and call count in `runtime/verifier.json`. The run stops before any automatic retry of the worker or its enclosing repeat. A trusted authority request follows the supervisor's approval path. A parsed verdict goes directly to the engine for the decision described below.

If preparing the verifier prompt or saving the verifier's files fails, the engine retains the completed worker's artifacts and stops automatic recovery. When the attempt record can still be written, it includes `verifier_unavailable` and the error. Verifier files may be incomplete. Inspect the attempt result before starting another run.

## Persistence

Per-attempt artifacts are split by audience under `<attempt_dir>`:

- `human-debug/verifier/prompt.md` — initial prompt sent to the verifier.
- `human-debug/verifier/raw-response.md` — last raw verifier response received.
- `runtime/verifier.json` — final verdict, summary, findings, blockers, and verifier metadata.
- `human-debug/verifier/verdict.md` — human-readable rendering of the verdict and findings.

The attempt's metadata records the verifier result as `outcome_verification` so the supervisor classifier and downstream consumers can read it without re-parsing the disk artifacts.

## Engine Wiring

After an `agent` attempt's harness exits clean, the engine builds and persists `runtime/completion-packet.json`. If the packet is `incomplete` or `blocked`, the engine records the packet on attempt metadata and routes the attempt through supervisor recovery without invoking the semantic verifier. When the packet is `ready_for_verification`, a bindable submission is written to `runtime/submission.json` and committed in the run journal with `worker.submitted`. It records the submitted worker, prepared verifier prompt and evidence fingerprint before independent review. The engine emits `verification.started`, calls `runOutcomeVerification`, emits `verification.completed`, and also emits `outcome.verified` with `passed`, `findings_count`, `blockers_count`, `verifier_harness`, `parse_status`, `duration_ms`, and the on-disk `verify_outcome_path`.

If completion is incomplete, the classifier treats it as `completion_contract_failure` and retries the responsible node with concrete missing evidence. A `blocked` completion packet is valid only when it carries trusted typed `AuthorityRequest` entries; otherwise blockers remain `incomplete` and recover or fail contractually. If the verifier rejects a mechanically ready packet, the engine sets `result.outcome = "failed"`, attaches the verifier payload to `result.result.outcome_verification`, and falls through to the supervisor recovery path. The classifier treats ordinary verifier rejections as `semantic_misalignment`; structured verifier categories can route specific cases such as `missing_dependency_docs`, `unprovable_requirement`, `graph_contract_gap`, `workspace_pollution`, `policy_or_scope_risk`, and `non_recoverable_contract`. Verifier summaries and prose remain evidence only. The recovery loop writes a case file, gathers semantic/local/external evidence as needed, merges a recovery plan, writes attempt memory, and injects a `SupervisorRecoveryEnvelope` into the next attempt while preserving the original node contract.

If a node’s first attempt has a retryable semantic failure, the supervisor can send the verifier's evidence and recommendations directly to the worker. This applies when the selected repair target is the same node, no investigation is required, and every blocker is an `incorrect_output` finding with evidence and a recommendation suitable for the worker. The supervisor records the plan, spends one intervention, and verifies the repaired attempt. The original sandbox, repository and acceptance criteria stay in force. Repeated symptoms, mixed categories and uncertain targets retain the ordinary investigation path.

For a repair that meets the same target and blocker conditions, the worker's required next action includes every blocker’s evidence and suggested remedy, even after investigation on a subsequent attempt. The worker is asked to identify the rule each example exercises, repair it across the supported inputs and outputs, and check a related case that would expose a partial fix. When a worker returns from a repair, an investigator already scheduled by the supervisor can inspect the attempt’s patch, response and validation. It compares what the prior checks established with what the outstanding witness demonstrates. If it has sufficient evidence, it can suggest one approach and a check that would distinguish it from the current implementation. A separate defect can call for an independent, targeted correction. This review requires a successful semantic intervention for the immediately preceding attempt of the same node and repeat iteration.

Investigator advice appears in the next worker prompt, recovery brief and `af orient`. The worker can choose a different approach within the original contract. Advice stays out of completion requirements and validation gates. For this follow-up review, the runtime keeps raw helper suggestions in the audit trail. When the investigation fails or returns incomplete or oversized advice, the worker still receives the original verifier findings. The number of interventions, helper calls, and permissions do not change.

If the relevant supervisor action budget is exhausted, the run fails with the recovery classification and the failed verifier verdict in the delivery package.

## Resume Safety

Resume can verify a primitive agent's original submission after cancellation, verifier unavailability, exhausted verifier retries or a verifier authentication pause. The runtime checks the submission against its journal commit and recomputes the graph, input, workspace and artifact fingerprints. An active repair directive stays with the submission during a verifier outage. A semantic rejection still goes through recovery.

A completed semantic verdict can be adopted only when its digest matches the submission-bound `verification.completed` journal entry. A missing or edited verdict requires fresh verification. Changed work, missing evidence, operator guidance, managed execution and a restarting repeat scope use the worker restart path. Each verifier-only execution records its own admission. An interruption before that admission commits leaves the next resume on the worker path.

## What This Replaces

Authors no longer need to add an AI `check` after every substantive agent node solely to evaluate the same acceptance criteria — the runtime already grades the attempt against `acceptance_criteria` on the agent node. Use `check` nodes for in-run sensors and downstream gates with their own goal and acceptance criteria; causal supervisor recovery can then tell whether a failed gate points at the check, an upstream producer, context, workspace, validation strategy, or environment.
