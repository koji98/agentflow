# Outcome Verification

Outcome verification is the runtime contract that grades every passing `agent` node attempt against the graph and node intent before the engine is allowed to mark the attempt `passed`. It is always on; there is no per-profile flag and no per-node opt-out.

When recorded tests leave an acceptance criterion in doubt, the verifier can run a concrete boundary case, derive the expected result independently, and cite the input and observed result. The task, public API or repository usage should establish both the input domain and the expected behavior. A reproducible mismatch inside that domain gives the supervisor a specific repair to request. An uncertain domain belongs in a non-blocking finding.

## Why It Exists

Without an external grader, an agent that "claims" to satisfy the acceptance criteria is the only authority that says it did. Outcome verification turns acceptance criteria into a real runtime contract: the agent does the work, then a fresh-context judge with no edit authority audits the captured response, declared artifacts, milestone evidence, and supporting workspace-change provenance against the authored intent.

## Where It Runs

Outcome verification runs only for `agent` nodes that:

- exited with `status === "passed"` and `outcome === "passed"`,
- produced a completion packet with `completion_status: "ready_for_verification"`,
- were not canceled mid-attempt.

It is skipped for `check`, `checkpoint`, `pattern_*`, and `exec` nodes because those nodes have their own direct execution contract: command result, pass criteria, checkpoint decision, managed scorecard, artifacts, and workspace diff. Those executable nodes still require `intent.goal` and `intent.acceptance_criteria`; the supervisor uses that intent to diagnose causal failures and choose safe recovery targets.

## Inputs

The verifier receives:

- Graph intent: goal, acceptance criteria, constraints.
- Node intent: authored id, compiled id, attempt and iteration indices, goal, acceptance criteria, constraints. Runtime ledgers retain execution ids for joins, but prompt-facing verifier guidance relies on paths and attempt ordinals.
- Workspace path and a per-node workspace-change summary with paths to full audit artifacts (see `node-workspace-snapshots.md`).
- Completion packet facts: status, blocking reasons, missing artifacts, and packet path.
- Milestone evidence recorded by the node, especially `decision` and `validation` milestone logs with summaries, commands, results, and completion evidence.
- The agent's captured response (`agent-response.md`) as an inline snippet.
- Each declared artifact's metadata: path, description, content type, media kind, byte size, SHA-256, preview metadata, and text excerpt only when the artifact is text.

Text artifact prompt contents are truncated above a fixed byte budget. Truncation is reported in the verifier metadata via `truncated_artifacts` so reviewers know the verifier judged from a partial view. Non-text artifacts are never inlined or base64 encoded; the verifier judges their presence and relevance from metadata, pointers, completion-packet facts, and worker-provided milestone or handoff evidence. Workspace diffs are not inlined by default; the verifier receives the changed-file count and artifact paths, and should read the full diff only when investigating a concrete contradiction.

### Evidence from tool calls

When a worker reports a value from a tool, the judge can compare it with the result of the relevant call. The verifier prompt includes a short record of observed calls from the current attempt when available. This handoff gives the judge no additional tool permissions.

- For workers with MCP servers configured in `harness_config.codex.mcp_servers`, Agentflow requests the [Codex CLI JSON event stream](https://learn.chatgpt.com/docs/non-interactive-mode). It records completed and failed `mcp_tool_call` events in memory with the run and execution IDs. Direct MCP events in the worker diagnostics retain the server, tool and status. Launches relying entirely on inherited user configuration keep their usual output mode and supply no native call records.
- For plugin CLI tools, Agentflow reads the existing wrapper log under the attempt's `human-debug/tools/` directory. It selects granted tools with matching run and execution IDs, excludes help requests, and uses the recorded exit code. The log is local and potentially writable by the worker. A successful exit alone gives limited evidence about the operation.

The runtime examines small JSON objects from successful results for short scalar values. `matched` identifies values also present as whole tokens in the response or declared artifact excerpts shown to the verifier. `absent_from_excerpts` names fields whose values occur nowhere in those excerpts, even as substrings. For example, when an exact receipt ID is required, a submitted UUID and an absent receipt value can establish a mismatch if the relevant call and complete answer are both in view. The judge must check which call, claim and field correspond. Formatting, truncated excerpts, omitted calls and other representations can limit the comparison.

The summary retains at most eight calls per source, six fields per call and about 4 KiB of call records. It omits arguments, raw errors, opaque content, credential-like fields and values absent from the excerpts. The existing plugin debug files, worker messages and shell diagnostics can still contain sensitive data. Missing evidence is inconclusive. Verifying a durable external effect requires an independent observation of that effect.

## Verification Posture

The verifier leans passing unless it has strong, concrete, actionable blocker evidence. Ambiguous, incomplete, or lower-confidence evidence should usually become a non-blocker finding rather than a retry.

Primary verification evidence is:

1. Completion packet facts.
2. Declared artifacts.
3. Decision log entries.
4. The final response.
5. Deterministic command/tool evidence cited by those records.
6. Workspace-change artifacts as audit/provenance evidence.

Workspace diffs are useful for debugging and manual review, but they are not the default source of truth for intent. They should not be the sole reason for `passed=false` unless they are the only authoritative evidence for the node's required change and show a concrete contract violation.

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
  "passed": true,
  "summary": "Short rationale.",
  "findings": [
    {
      "severity": "blocker" | "high" | "medium" | "low",
      "category": "stable_short_label",
      "evidence": "What was observed in the captured artifacts or diff.",
      "recommendation": "What to change next attempt.",
      "references": ["optional/path:lines"]
    }
  ]
}
```

The parser tolerates the JSON block being surrounded by an opening or closing fence and recovers from missing fences. It rejects:

- Prose-only responses with no JSON.
- JSON that does not validate against the schema (wrong types, missing required fields, invalid `severity` values).
- Semantically inconsistent verdicts (e.g. `passed: true` while `findings` contain a `blocker`).

After a launch failure, an unsuccessful exit, or an unreadable verdict, the runtime can call the verifier again with the same prompt. Each call has its own output directory. The runtime allows up to three calls, waiting 250 ms before the second and 1 s before the third. Each call gets the smaller of its configured timeout (capped at 600 s) and the remaining allowance. The allowance for all calls and waits is twice that capped timeout plus 250 ms. Process shutdown and file writes can take additional time. Cancellation, a typed authority request, or a harness reporting an unavailable or unsupported configuration ends local retries immediately.

For an agent node, each scheduled retry emits `verification.retry`. Local retries leave the shared supervisor intervention budget intact. If the verifier still cannot return a verdict, the runtime persists the failure and call count in `runtime/verifier.json`. The run stops before any automatic retry of the worker or its enclosing repeat. A trusted authority request follows the supervisor's approval path. A parsed verdict goes directly to the engine for the decision described below.

If preparing the verifier prompt or saving the verifier's files fails, the engine retains the completed worker's artifacts and stops automatic recovery. When the attempt record can still be written, it includes `verifier_unavailable` and the error. Verifier files may be incomplete. Inspect the attempt result before starting another run.

## Persistence

Per-attempt artifacts are split by audience under `<attempt_dir>`:

- `human-debug/verifier/prompt.md` — exact prompt sent to the verifier.
- `human-debug/verifier/raw-response.md` — last raw verifier response received.
- `runtime/verifier.json` — final verdict, summary, findings, blockers, and verifier metadata.
- `human-debug/verifier/verdict.md` — human-readable rendering of the verdict and findings.

The attempt's metadata records the verifier result as `outcome_verification` so the supervisor classifier and downstream consumers can read it without re-parsing the disk artifacts.

## Engine Wiring

After an `agent` attempt's harness exits clean, the engine builds and persists `runtime/completion-packet.json`. If the packet is `incomplete` or `blocked`, the engine records the packet on attempt metadata and routes the attempt through supervisor recovery without invoking the semantic verifier. If the packet is `ready_for_verification`, the engine emits `verification.started`, calls `runOutcomeVerification`, emits `verification.completed`, and also emits `outcome.verified` with `passed`, `findings_count`, `blockers_count`, `verifier_harness`, `parse_status`, `duration_ms`, and the on-disk `verify_outcome_path`.

If completion is incomplete, the classifier treats it as `completion_contract_failure` and retries the responsible node with concrete missing evidence. A `blocked` completion packet is valid only when it carries trusted typed `AuthorityRequest` entries; otherwise blockers remain `incomplete` and recover or fail contractually. If the verifier rejects a mechanically ready packet, the engine sets `result.outcome = "failed"`, attaches the verifier payload to `result.result.outcome_verification`, and falls through to the supervisor recovery path. The classifier treats ordinary verifier rejections as `semantic_misalignment`; structured verifier categories can route specific cases such as `missing_dependency_docs`, `unprovable_requirement`, `graph_contract_gap`, `workspace_pollution`, `policy_or_scope_risk`, and `non_recoverable_contract`. Verifier summaries and prose remain evidence only. The recovery loop writes a case file, gathers semantic/local/external evidence as needed, merges a recovery plan, writes attempt memory, and injects a `SupervisorRecoveryEnvelope` into the next attempt while preserving the original node contract.

If a node’s first attempt has a retryable semantic failure, the supervisor can send the verifier's evidence and recommendations directly to the worker. This applies when the selected repair target is the same node, no investigation is required, and every blocker is an `incorrect_output` finding with evidence and a recommendation suitable for the worker. The supervisor records the plan, spends one intervention, and verifies the repaired attempt. The original sandbox, repository and acceptance criteria stay in force. Repeated symptoms, mixed categories and uncertain targets retain the ordinary investigation path.

If the relevant supervisor action budget is exhausted, the run fails with the recovery classification and the failed verifier verdict in the delivery package.

## Resume Safety

Resume uses persisted node state to preserve completed work. The verdict under the attempt directory records what the verifier observed. An attempt interrupted before completion or selected for a manual retry can run its worker again. Inspect its output and any external effects before resuming.

## What This Replaces

Authors no longer need to add an AI `check` after every substantive agent node solely to evaluate the same acceptance criteria — the runtime already grades the attempt against `acceptance_criteria` on the agent node. Use `check` nodes for in-run sensors and downstream gates with their own goal and acceptance criteria; causal supervisor recovery can then tell whether a failed gate points at the check, an upstream producer, context, workspace, validation strategy, or environment.
