---
name: agentflow-authoring
description: Use when converting an Agentflow workflow brief into a graph, choosing primitive nodes or managed patterns by product fit, sizing nodes, defining artifacts, selecting checks, or drafting graph contracts before launch.
---

# Agentflow Authoring

Start with the user’s intended deliverable, the repository the run may act on, and the evidence a reviewer will need. Use `agentflow-intake` when a missing decision would materially change that contract.

## Draft the graph

1. Run `agentflow graph-help --example` for a complete starter in the installed CLI’s syntax. The starter assumes a Git worktree and committed README. Set `repos.main.path` relative to the graph file if the graph lives elsewhere.
2. Start with one `agent` for a coherent implementation it can test itself. Add a command `check` when the test result should independently gate delivery. Use a sequence for a real dependency, parallel branches for independent outputs, or a managed pattern when investigation, repeated verification, or item-level completion needs its own lifecycle. See `references/composition-model.md` and `references/managed-patterns.md`.
3. Make the approved graph testable from a user's entry point. Give representative inputs and supported conditions, observable outputs and explicit boundaries. Place replayable checks after all contributing writers. Keep external publication separate from validation. Write the graph goal for every worker and each node goal for its reader. Acceptance criteria describe observable success. Put boundaries beginning with `Do not` in constraints. Keep orchestration rationale in review notes. Check how the fields reach workers and verifiers in `references/intent-writing.md`, `references/runtime-prose-field-guide.md`, and `references/prompt-translation.md`.
4. Select repos, Codex profiles (`"harness": "codex-cli"`), workspace backend, and sandbox for the actual task. Grant skills, commands, and credential-backed plugin tools where needed. Use a checkpoint for a planned human decision. Keep the CLI's default recovery budget unless the brief calls for a different limit. See `references/support-surfaces.md`.
5. Point workers to specific existing inputs. Every `support.context` entry needs a name, what it contains, and why it matters to this worker. For a file produced during the run, declare an artifact on its producer and reference it on the consumer. Specify the artifact’s `content_type` when the format matters. A read-only agent delivers its response through `producer_id.agent_response`. A check exposes its verdict through `check_id.verification_json`.
6. Use existing tests or deterministic checks for stable facts. Use outcome verification, rubrics, or reviewer evidence where implementation choices are open. See `references/deterministic-vs-rubric.md`.

## Validate before handoff

Run `agentflow plugin resolve --graph <path>` when the graph declares plugins. Run `agentflow validate --graph <path> --strict --format summary` in the target environment. Resolve blockers and inspect warnings against the brief. Use `--show-compiled` to trace a managed expansion or an artifact dependency. If a required repository, tool, or credential is unavailable, name it and record which checks passed.

Review the resulting graph against `references/graph-quality-bar.md` or use `agentflow-plan-review` for an independent design review. Hand off the graph, validation result, and any decision still needed for launch.

Use `agentflow-operations` when the handoff includes launching or reconnecting to a run. Read its launch and resume reference for detached commands and how to inspect the JSON restart plan.
