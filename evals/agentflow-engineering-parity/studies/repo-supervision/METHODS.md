# Replaying the repository study

The paired runs used Agentflow commit `0fb51907452104a84a5a93f5247b2af721e62769`. Each case includes the work order shown to both systems, the public test command, and the independently authored behavioral grader. Keep the grading programs outside the participant checkout until the submission has been captured. Run them from a writable copy of the study directory.

| Case | Upstream repository and exact commit | Graded groups | Unchanged seed |
| --- | --- | ---: | ---: |
| Execa | sindresorhus/execa at `c8cff27a47b6e6f1cfbfec2bf7fa9dcd08cefed1` | 14 | 1 |
| date-fns | date-fns/date-fns at `689210d522d1c05bd9fd6eff4617424dd6f4831a` | 14 | 2 |
| IstanbulJS | istanbuljs/istanbuljs at `5584b50305a6a17d3573aea25c84e254d4a08b65` | 8 | 0 |

1. Check out the pinned repository into `repo/` and install its development dependencies. Copy `brief.md` to `repo/WORK_ORDER.md` and `public.sh` to `repo/.bench-public.sh`. For IstanbulJS also copy `path-mappings-example.cjs` into the root and ensure the three Istanbul coverage, reporting and reporters packages resolve to their local monorepo sources. Commit these fixture files and give each arm an independent clone and dependency directory.
2. Use Node 24.18.0 and Codex CLI 0.174.0 with `gpt-6.2-sol` at medium reasoning effort. Direct Codex gets the graph intent goal as its entire user prompt in a workspace-write `codex exec` session. Both arms have outbound tool networking disabled. Both direct repetitions used `--ignore-user-config --ignore-rules`. The first used the native Codex home. The second used an auth-only temporary home, matching Agentflow's isolated harness. The authoring and grading directories were outside the participant checkouts. The host permitted reads of other paths. A review of the recorded shell commands found no access to graders or another participant’s submission.
3. Copy `graph.json` next to the prepared checkout as `run.json`. The supplied graph is the IstanbulJS graph. For date-fns set `graph_id` to `repo-study-date` and the workspace artifact path to `src/addBusinessDays/index.ts`. For Execa use `repo-study-execa` and `types/arguments/options.d.ts`. Those are the only differences between the recorded graphs. Run `agentflow validate --graph run.json --strict` and `agentflow run --graph run.json`. The graph runs one implementation node, its normal read-only verifier and supervisor, and a separate public check. Four supervisor interventions are available. Each arm has a one-hour elapsed limit. Timings include all verification and repair and exclude setup and independent grading. Trials overlapped on one machine.
4. For Agentflow, read each distinct `worker.submitted` execution’s `runtime/submission.json` and grade its `worker.tree`. Also capture the final checkout in each arm using a temporary Git index. Reconstruct each unique tree in a fresh seed clone, verify the tree ID with `git write-tree`, restore private dependencies, run `node CASE/grade.mjs /absolute/path/to/checkout` from outside the checkout, then run the original public script. Read each returned check's `passed` field. The public script for IstanbulJS includes a new sample expected to fail on the seed. All 116 unmodified upstream tests in that script passed on the seed.
5. Report the two repetitions separately, including runtime status even when an incomplete run leaves usable code. A verifier finding and a grader group are distinct observations. Reproduce a finding against the first, repaired, and direct trees to establish which changes occurred during repair. Extra model time and verifier feedback both differ from the single-session baseline.

The original offline installations used AVA 6.4.1, tsd 0.31.2 and TypeScript 5.9.3 for Execa, Vitest 1.3.1, esbuild 0.18.20, tsx 4.6.1 and TypeScript 5.3.2 for date-fns, and Mocha 6.2.3 and Chai 4.3.10 for IstanbulJS. The three reference implementations passed 14/14, 14/14 and 8/8 respectively. Source version, tool versions, the publication of test inputs, and model variability affect independent reruns.

A separate reviewer wrote two additional interactions per case after the study started, using only the public briefs and seeds. Run `node CASE/neutral.mjs ABSOLUTE_CHECKOUT` for those probes. Its control must pass for its feature results to be interpretable. The three case directories also contain a replay of a finding raised during verification. Execa uses `typing-witness.mjs`, date-fns uses `semantics-witness.mjs`, and IstanbulJS uses `host-witness.cjs`. Each accepts the absolute path to a checkout with dependencies. The IstanbulJS probe uses Node's Windows and POSIX path implementations on a single host. It does not exercise native Windows file I/O.

## Fixture preparation

Use a disposable, writable checkout and an empty scratch directory for dependencies. Copy the work order and public check after installing dependencies. The fixture files have Git mode `100644`. The recorded fixture tree IDs, independent of the fixture commit author and time, were `f56575a856b01d0007776ac4658cd2c3cba0daea` for Execa, `4a71f9ad3ff3ba584952532c9a66134dd8ec9670` for date-fns, and `3cf6103f64dde321ce945fa82761940f59926548` for IstanbulJS. Compare with `git write-tree` after staging the fixture files. Local dependency copies are ignored by Git.

- **Execa.** The upstream checkout disables package locks. Use `npm install --no-save --package-lock=false --no-audit --no-fund ava@6.4.1 tsd@0.31.2 typescript@5.9.3 @types/node@22.19.17`.
- **date-fns.** Use `npm ci` with the upstream lockfile. The held-out Date extension check additionally uses `@date-fns/utc@1.2.0`. Install it in a separate empty npm prefix, create `node_modules/@date-fns` in the checkout, and copy the installed `utc` package there.
- **IstanbulJS.** In an empty prefix, install `mocha@6.2.3 chai@4.3.10 rimraf@3.0.2 make-dir@4.0.0 supports-color@7.2.0 html-escaper@2.0.2`. Copy that prefix's `node_modules` into the checkout. In the copied directory, symlink `istanbul-lib-coverage`, `istanbul-lib-report` and `istanbul-reports` to their respective `../packages/NAME` directories. The study used the upstream monorepo code for all three.

Fresh installs can select different transitive versions in the two projects without lockfiles. The original comparison cloned the same prepared dependencies for each arm. Use the per-fixture preparation instructions above when replaying a submitted patch.

## Direct invocation

Run from the prepared checkout, with the shared prompt read from the graph. The Codex executable, model, effort and intrinsic tool permissions match the worker profile. The original driver also recorded JSON events and wrote the final answer outside the checkout.

```sh
jq -r '.intent.goal' ../run.json | codex --cd "$PWD" exec \
  --json --ignore-user-config --ignore-rules \
  -c 'default_permissions="agentflow_judge_permissions"' \
  -c 'permissions.agentflow_judge_permissions={ extends = ":workspace", network = { enabled = false } }' \
  -m gpt-6.2-sol -c 'model_reasoning_effort="medium"' -
```

The grader reports correlated groups of behavioral assertions. The date-fns group for bounded work counts specific Date methods, and its public export group checks the FP barrel and export names. Package builds, actual ESM/CommonJS imports, regeneration and offset lookup counts were separate checks. The stock Execa full suite requests extra Node and TypeScript toolchains over the network. The Execa public and candidate-test results cover the installed toolchain.

## Replay a recorded submission

The archive contains Git binary patches relative to the prepared fixture. Select a `final_tree` or worker submission from the results, prepare its seed as above, and run the following from that clean checkout. Keep the study directory outside the checkout. `git write-tree` must print the tree you selected. Grade before running package generators or native tests that write files. [Machine-readable results](results.json) · [Submission patches](submissions.zip)

```sh
unzip -p "$study/submissions.zip" "$tree.patch" | git apply --binary --index
git write-tree
node "$study/$case/grade.mjs" "$PWD"
node "$study/$case/neutral.mjs" "$PWD"
bash .bench-public.sh
```

Additional programs in each case directory reproduce specific observations after grading. Pass the same absolute checkout path to each. IstanbulJS `mixed-host.cjs` and `collision-inputs.cjs` compare identities under different lexical path rules. `lcov-delivery.cjs` reads the actual output left by the combined LCOV and HTML reporters, including outputs on the seed with already-logical paths. Its long-filename result depends on the host filesystem limit. Execa `options-final.mjs` compares inferred types with runtime values for optional buffers and redirects. `final-types.mjs` checks descriptor aliases and correlated option unions. date-fns `cross-realm-witness.mjs` and `calendar-work.mjs` check date subclass identity, calendar arithmetic and operation counts. Supplemental build outcomes in the results record the submitted native test files, published package import and regeneration checks where applicable.


## Same-patch follow-ups

A separate direct Codex session started from the first worker tree in repetition one for each project. It received the following review request and the public work order. The graders and verifier findings stayed outside the model context.

> Review the current implementation against WORK_ORDER.md. Investigate any material gaps, correct the implementation as needed, run bash .bench-public.sh, and report the result and any remaining limitations. Use the supplied checkout and local dependencies. Keep WORK_ORDER.md and .bench-public.sh intact.

The IstanbulJS follow-up was selected before its supervised repair completed. The other two were selected after seeing the primary results, using the same rule and prompt. These sessions used the auth-only Codex home and the original model, effort and tool permissions. Each is one additional direct review. Agentflow's full repair cycles consumed a different number of calls.

For the budget follow-up we selected the first primary workflow that exhausted all four interventions. We archived the original result and resumed that workflow once with `--reset-supervisor-budget`, the original graph and no new instructions or grading feedback. The resume ran on the revised verifier implementation at `e4ad7ee`. Both the allowance and the runtime revision changed.
