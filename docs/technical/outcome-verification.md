# Outcome Verification

Outcome verification is the runtime contract that grades every passing `agent` node attempt against the graph and node intent before the engine is allowed to mark the attempt `passed`. It is always on; there is no per-profile flag and no per-node opt-out.

When recorded tests leave an acceptance criterion in doubt, the verifier can run a concrete boundary case, derive the expected result independently, and cite the input and observed result. A reproducible mismatch gives the supervisor a specific repair to request.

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

When the parser rejects a response, the verifier is invoked again up to a bounded retry budget. If it still cannot parse, the engine writes a fail-closed result with a `verifier_unparseable` blocker and surfaces the raw response excerpt in the verifier metadata.

## Persistence

Per-attempt artifacts are split by audience under `<attempt_dir>`:

- `human-debug/verifier/prompt.md` — exact prompt sent to the verifier.
- `human-debug/verifier/raw-response.md` — last raw verifier response received.
- `runtime/verifier.json` — final verdict, summary, findings, blockers, and verifier metadata.
- `human-debug/verifier/verdict.md` — human-readable rendering of the verdict and findings.

The attempt's metadata records the verifier result as `outcome_verification` so the supervisor classifier and downstream consumers can read it without re-parsing the disk artifacts.

## Engine Wiring

After an `agent` attempt's harness exits clean, the engine builds and persists `runtime/completion-packet.json`. If the packet is `incomplete` or `blocked`, the engine records the packet on attempt metadata and routes the attempt through supervisor recovery without invoking the semantic verifier. If the packet is `ready_for_verification`, the engine emits `verification.started`, calls `runOutcomeVerification`, emits `verification.completed`, and also emits `outcome.verified` with `passed`, `findings_count`, `blockers_count`, `verifier_harness`, `parse_status`, `duration_ms`, and the on-disk `verify_outcome_path`.

If completion is incomplete, the classifier treats it as `completion_contract_failure` and retries the responsible node with concrete missing evidence. A `blocked` completion packet is valid only when it carries trusted typed `AuthorityRequest` entries; otherwise blockers remain `incomplete` and recover or fail contractually. If the verifier rejects a mechanically ready packet, the engine sets `result.outcome = "failed"`, attaches the verifier payload to `result.result.outcome_verification`, and falls through to the supervisor recovery path. The classifier treats ordinary verifier rejections as `semantic_misalignment`; structured verifier categories can route specific cases such as `missing_dependency_docs`, `unprovable_requirement`, `graph_contract_gap`, `workspace_pollution`, `policy_or_scope_risk`, and `non_recoverable_contract`. Verifier summaries and prose remain evidence only. Verification substrate failures use structured `failure_code: "verification_substrate_failure"` and route to `rerun_verification`, preserving completed worker output unless a later structured verdict identifies an actual work defect. The recovery loop writes a case file, gathers semantic/local/external evidence as needed, merges a recovery plan, writes attempt memory, and injects a `SupervisorRecoveryEnvelope` into the next attempt while preserving the original node contract.

If the relevant supervisor action budget is exhausted, the run fails with the recovery classification and the failed verifier verdict in the delivery package.

## Resume Safety

Verifier verdicts are file-backed under the attempt directory. Resumed runs reuse a previously verified attempt's verdict directly; the verifier is not re-invoked for an attempt that already produced `runtime/verifier.json`.

## What This Replaces

Authors no longer need to add an AI `check` after every substantive agent node solely to evaluate the same acceptance criteria — the runtime already grades the attempt against `acceptance_criteria` on the agent node. Use `check` nodes for in-run sensors and downstream gates with their own goal and acceptance criteria; causal supervisor recovery can then tell whether a failed gate points at the check, an upstream producer, context, workspace, validation strategy, or environment.
