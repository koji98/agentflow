# Agentflow Engineering Parity Eval

This suite compares Agentflow worker shapes against direct Codex on the same local engineering task. The `current` variant uses one primitive `agent` node; managed variants cover `pattern_deep_work` and `pattern_work_list`. Agentflow should match or beat direct Codex implementation quality while adding durable artifacts, verification, traceability, and delivery.

The [repo-scale supervision study](studies/repo-supervision/README.md) compares six pairs of real upstream submissions, including the defects found during repair and the cost in elapsed time.

The `best-practice` variant intentionally has no suite-level graph override. It uses the scenario's own graph template, which lets hard scenarios define a best-practice graph while direct Codex still receives the same `task.md` as a plain user prompt.

For `workflow-orchestrator-complex`, the scenario graph delegates the whole implementation to one worker in a worktree, followed by a required `npm test` check. The `deep-work` and `work-list` variants let you measure the cost and quality of additional stages on the same task.

The grader applies each submitted patch to a fresh copy of the fixture before validation. Agentflow supplies its run-level workspace capture. Direct Codex supplies the final Git diff against the initial fixture commit, including staged, committed and new non-ignored files. Scope checks and the judge use the patch captured before validation generates files.

The pairwise judge receives candidates A and B with their complete captured diffs and full handoffs. For Agentflow, the grader reads the final handoff selected by delivery and checks its recorded SHA-256. An ambiguous handoff or digest mismatch invalidates the comparison. The grader masks worker labels and workspace paths in handoffs and validation output. It includes the first 2,000 characters of each masked command output stream as a labeled excerpt. Source text stays unchanged, so identifying comments in the patch may still reveal an author. A missing diff invalidates the comparison. An empty diff is valid evidence when there are no changed paths.

Both workers and the pairwise judge use the same `repo/task.md` as their contract. The grader can exercise additional inputs after submission to check the stated outcomes. In the workflow scenario, a probe changes only which dependency caused a skip and checks that the formatter returns different reports. The judge assesses whether a reader can identify the dependency. State each required outcome and edit boundary in the task before choosing the probe inputs.

Read `end_state` in `parity-verdict.json` to see whether each submission was acceptable on its own. Both arms need successful completion, a nonempty handoff, passing public validation and scope checks, passing withheld checks when configured, and a judge score of at least 4/5 with no contract blocker. For Agentflow, completion includes a passed graph and a review-ready delivery with passing curation. For direct Codex, it means a successful CLI exit. Runtime is recorded separately and carries no quality penalty.

The overall parity result also requires Agentflow to match or beat direct Codex on both score and preference. Two acceptable submissions can have a clear winner. A preferred submission can still have a material defect. The blind judge reads a packet and can misinterpret correct code. Its findings are labeled in the verdict. To audit one, replay the stated input against the captured patch and inspect what the consumer sees. Record the reproduction or disagreement alongside the original judgment. Compare repeated trials before attributing differences to a pattern. Missing captures, failed baseline invocations and invalid judge results make the comparison unavailable.

Each scenario owns:

- `repo/task.md`: neutral task prompt visible to both direct Codex and Agentflow.
- `oracle.json` specifies validation commands and path checks for the shared task.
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
