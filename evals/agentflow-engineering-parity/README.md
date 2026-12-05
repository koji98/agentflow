# Agentflow Engineering Parity Eval

This suite compares Agentflow worker shapes against direct Codex on the same local engineering task. The `current` variant uses one primitive `agent` node; managed variants cover `pattern_deep_work` and `pattern_work_list`. Agentflow should match or beat direct Codex implementation quality while adding durable artifacts, verification, traceability, and delivery.

The `best-practice` variant intentionally has no suite-level graph override. It uses the scenario's own graph template, which lets hard scenarios define a best-practice graph while direct Codex still receives the same `task.md` as a plain user prompt.

For `workflow-orchestrator-complex`, the scenario graph delegates the whole implementation to one worker in a worktree, followed by a required `npm test` check. The `deep-work` and `work-list` variants let you measure the cost and quality of additional stages on the same task.

The grader applies each submitted patch to a fresh copy of the fixture before validation. Agentflow supplies its run-level workspace capture. Direct Codex supplies the final Git diff against the initial fixture commit, including staged, committed and new non-ignored files. Scope checks and the judge use the patch captured before validation generates files. To pass, Agentflow must satisfy behavioral tests and scope checks, score at least 4/5 on the quality anchors with no reported contract blocker, and match or beat the baseline on both score and preference. Compare the judge's reasoning across repeated trials before attributing differences to a pattern. Missing captures, failed baseline invocations and invalid judge results make the comparison unavailable.

Each scenario owns:

- `repo/task.md`: neutral task prompt visible to both direct Codex and Agentflow.
- `oracle.json`: grader-only expected behavior, validation commands, allowed/forbidden paths, and quality anchors.
- `repo/`: clean local fixture repo copied independently for Agentflow and direct Codex.

Run validation:

```bash
agentflow eval validate evals/agentflow-engineering-parity
```

Run one scenario for inspection:

```bash
agentflow eval run evals/agentflow-engineering-parity --variant current --scenario cart-total-bugfix --trials 1 --concurrency 1
```

Run the long-running best-practice comparison:

```bash
agentflow eval run evals/agentflow-engineering-parity --variant best-practice --scenario workflow-orchestrator-complex --trials 1 --concurrency 1
```

Run the full primitive comparison:

```bash
agentflow eval run evals/agentflow-engineering-parity --variant current --scenario all --trials 3 --concurrency 1
```

Run the full primitive plus managed comparison:

```bash
agentflow eval run evals/agentflow-engineering-parity --variant all --scenario all --trials 3 --concurrency 1
```

Start review from each trial's `criteria/engineering-parity/` directory. It contains direct Codex outputs, prompt diagnostics, `comparison-packet.json`, `pairwise-judge-packet.json`, and `parity-verdict.json`.
