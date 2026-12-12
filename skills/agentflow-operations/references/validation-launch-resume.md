# Validate, Launch, and Resume

## Validate

Use Node 24 for Agentflow. Resolve plugins with `agentflow plugin resolve --graph <path>` when the graph declares plugins or their refs changed. Run `agentflow validate --graph <path> --strict --format summary`. Use `--show-compiled` to check graph expansion, resolved tools, and policies. Use `--output-dir` to save a validation package.

Supply the same non-secret `--config-file` and `--config` values to validation and launch. Resume applies the saved launch overrides to the current graph. Use a new run to change those overrides.

To disable network access, set `harness_config.codex.config["permissions.agentflow_judge_permissions.network.enabled"]` to `false` on every affected Codex profile, including the verification and supervision profile. Use `read-only` or `workspace-write` for these profiles.

## Leave a run working

Use a Git worktree to keep the original checkout available. Configure required tools and credentials before launch. Use an attached terminal for planned `checkpoint` nodes that need an operator response.

With GNU Screen installed, use the shell and `PATH` that passed validation. Launch from the graph directory or supply an absolute graph path. Pick a unique session name.

```sh
graph="$PWD/agentflow.graph.json"
agentflow validate --graph "$graph" --strict &&
  screen -dmS feature-work agentflow run --graph "$graph" --label feature-work
```

Use `screen -ls` to find the session and `screen -r feature-work` to reattach. Press Ctrl-A then lowercase d to detach again. Confirm the run appears in Agentflow before leaving. Screen keeps the process running when the terminal closes. Keep the host awake. After a process failure or reboot, recover from the saved run root.

## Reconnect or resume

In a new shell, set `graph` to the original absolute graph path.

```sh
agentflow runs list --graph "$graph"
```

Match the graph path and run label or ID, then set `run_root` to that run's absolute path. For a run launched with an `AGENTFLOW_RUNS_ROOT` override, list the same directory with `agentflow runs list --runs-root <directory>`.

```sh
agentflow inspect "$run_root"
```

Check the run's own status (`run_status` in JSON). Reconnect if the owner is still active. Listing and inspection can reconcile an interrupted run once its owner is inactive. For a run that needs resume, save and read its restart plan.

```sh
agentflow resume --run-root "$run_root" --dry-run > resume-plan.json
```

Read the JSON plan for preserved, restarted, and initially startable nodes. If it reports `reconciliation_pending: true`, its selections are provisional until actual resume reconciles the run.

- Graph intent, supervision, and compiled node contracts affect what survives. Changed nodes and dependent work can restart, including an affected repeat scope. Keep retained worktrees and the run root while recovery is possible.
- A `submitted_execution_id` identifies the worker that already returned. After cancellation, a verifier outage or a verifier authentication pause, `resume_stage: verify_submission` starts a fresh verifier. `use_verified_submission` settles a matching completed verdict. Keep the run root and submitted workspace available. A human note restarts the worker with new instructions.
- An `interrupted_attempt_id` links a fresh worker to historical milestones and checks. If outcome verification started, the note can also link the captured worker response. The new worker sees the note in its prompt and `af orient`, checks the current workspace, and supplies current completion evidence for verification.
- For an authority pause, obtain the operator's decision and use an action listed by the pause with `--human-action`. The `add_context` action requires `--human-note`. Dry-run needs no action.
- Use `--reset-supervisor-budget` after resolving a blocker when the previous run exhausted its recovery budget.

Check receipts, external state, and current authority before retrying anything that could repeat a side effect. Start an eligible run with `agentflow resume --run-root "$run_root"`. To continue detached, use `screen -dmS feature-resume agentflow resume --run-root "$run_root"`.

At delivery, check `graph_status`, `delivery_status`, and `review_ready` in `delivery/manifest.json`. A failed graph can still have a review package.
