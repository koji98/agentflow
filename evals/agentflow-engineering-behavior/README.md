# Engineering behavior

This capability suite compares one supervised coding agent with direct Codex on five local implementation tasks. Each fixture contains an executable API stub, a written contract and visible tests. Five additional tests per task combine requirements from the contract. The initial fixtures and both sets of tests were hashed before the first submission for each task.

| Task | Public contract |
| --- | --- |
| [Stock reservations](scenarios/stock-holds/repo/task.md) | Conserve stock across bundle checkout, expiry, settlement and retries. |
| [CSV import](scenarios/csv-stream/repo/task.md) | Parse quoted fields across chunks and recover from record width errors. |
| [Catalog search](scenarios/search-pager/repo/task.md) | Coordinate overlapping requests, retries and paginated merges. |
| [Annotated editor](scenarios/annotated-editor/repo/task.md) | Apply range edits, track positions and restore complete history branches. |
| [Telemetry reassembly](scenarios/telemetry-reassembly/repo/task.md) | Read escaped binary frames, validate checksums and reconcile bounded, wrapping per-device sequences. |

## Run

Use Node 24, Git and a signed-in Codex CLI with access to the model in [supervised.json](supervised.json). Run from the Agentflow root after installing dependencies. Set `AGENTFLOW_CODEX_CLI_BIN` to select a specific executable. The fixtures need no dependencies. Each live trial also invokes direct Codex and a model judge, and consumes model usage.

```sh
npm run build
suite=evals/agentflow-engineering-behavior
out=$(mktemp -d)
node dist/cli/index.js eval validate "$suite"
node dist/cli/index.js eval run "$suite" --variant supervised --scenario stock-holds --trials 1 --concurrency 1 --eval-root "$out"
node dist/cli/index.js eval inspect "$out" --scenario stock-holds --variant supervised --trial 1
node dist/cli/index.js eval report "$out" --format markdown
```

Use `--scenario all` and increase `--trials` for repeated comparisons. To compare runtime revisions, keep the suite, model, effort, CLI version and local configuration fixed, and use a new output directory for each revision. Report invocation failures separately. The suite measures the complete workflow, including supervision and delivery. One successful run gives limited evidence about repeatability or the contribution of any single component.

## Read the result

The [shared parity grader](../agentflow-engineering-parity/graders/engineering-parity.mjs) applies each submitted patch to a pristine repository and runs the public validation command. It checks the changed paths against the task scope. The pairwise judge receives the complete, unchanged diffs under candidate labels A and B. Worker labels and workspace paths are masked in the full handoffs and public validation output excerpts. The grader then tests the same submitted source changes in separate temporary copies of the frozen fixture, adding the withheld tests only for this step. The judge packet contains neither those tests nor their results.

Under each trial's `criteria/engineering-parity/`, inspect `comparison-packet.json` for public results, `pairwise-judge-result.json` for the review and `withheld-results.json` for check counts, input hashes and individual results in TAP output. `parity-verdict.json` combines the evidence. Read `end_state.agentflow` and `end_state.direct_codex` for absolute acceptance and the reasons either submission fell short. Each needs successful completion, a final handoff, passing public checks, all five withheld checks and a score of at least 4/5 with no judge blocker. Agentflow also needs a passed graph and review-ready delivery. The separate `pairwise` result records the scores and preference. Overall parity requires an acceptable Agentflow submission that matches or beats direct Codex. A failed direct baseline does not lower the Agentflow quality threshold. Missing withheld tests invalidate grading. A green test process with missing or skipped checks also fails grading.

Git versions the tasks and checks. The grader records SHA-256 values for the public fixture files, withheld file and submitted patch. It uses the same fixture bytes for both arms. Compare those hashes across trials to detect drift. The worker workspace contains only the contents of `repo/`. The additional test is stored alongside it in the suite source. These files are public in the project and a local process may be able to read outside its workspace. The grader assumes trusted submissions and executes submitted JavaScript on the host.

## Relationship to the initial experiment

The initial experiment compared two runtime revisions and direct Codex on stock reservations, CSV import and catalog search, using medium effort and isolated harness configuration. Both supervised arms used an in-place workspace and reported through the final response. The primary measure was the withheld result for each anonymous patch. The study retained timestamped hashes separately before evaluating submissions.

This suite runs one runtime revision and direct Codex per trial. It uses a worktree, requests a handoff artifact, inherits local worker configuration and includes public validation, delivery and the pairwise judge in its overall verdict. Both arms can meet the frozen behavioral contract while the judge favors direct Codex on design quality. Inspect each result separately when comparing the suite with the original study.
