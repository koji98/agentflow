# Node Workspace Snapshots

Agentflow captures a per-attempt Git snapshot for every `agent`, `exec`, and `check` node. These snapshots record the state before and after an attempt for delivery, resume, apply, debugging, and outcome verification.

## Goals

- Preserve before/after workspace evidence for a node attempt, including when the workspace was already dirty before the node ran.
- Work for both `inplace` and `worktree` workspace backends without backend-specific code paths.
- Capture untracked, modified, deleted, renamed, binary, and large files.
- Survive git/IO failures by recording a `capture_error` field rather than aborting the attempt.

## Algorithm

The engine copies the Git index to a temporary file, records its tree, and stages the current workspace into that private index. It records the resulting worktree tree, the original index tree, HEAD, Git status, and the non-ignored untracked path list. The caller's working files and real index stay in place. A nested run root is excluded from staging.

The binary patch between the baseline and after-state trees includes existing untracked file edits, additions, deletions, mode changes, and symlink targets. Rename detection is disabled so changes list both paths. The changed-files list also records staged-only changes. The after-snapshot records raw file and mode fingerprints before freezing its Git tree. To restore an entry, workspace repair checks the current Git tree entry, raw file fingerprint, and index against that snapshot. This also detects intervening edits that Git normalizes to the same line endings. Changed entries, replaced directories, symlink ancestors, and missing proof are skipped with a reason.

For internally isolated deep-research attempts, the same algorithm runs inside a disposable synthetic Git workspace. Runtime materializes the current source state into that workspace, commits it as the baseline, executes the research attempt there, records the after-state diff, and discards the workspace. Those diffs describe investigation-playground activity, not source workspace mutations.

## Persistence Layout

Per-attempt artifacts live under `<attempt_dir>/workspace-changes/`:

- `baseline.json` — snapshot taken before the harness ran.
- `after.json` — snapshot taken after the harness returned (always written, even on failure paths).
- `status.txt` — human-readable `git status` output captured with the after snapshot.
- `diff.patch` — combined tracked + untracked unified diff in patch format.
- `changed-files.json` — list of changed file paths.
- `capture_error.txt` — present only when capture failed; contains the error message.

These artifacts are referenced from the attempt's metadata as `node_workspace_changes` so resume, delivery, apply, debugging, and the outcome verifier can find them without re-running git. The verifier receives a short summary and paths to these artifacts by default, not the full patch inline.

## Interpretation

The captured diff is not always the same thing as "what this node intentionally authored." It can become ambiguous when:

- the baseline was already dirty,
- the node switches branches or rebases onto a newer base,
- upstream commits are incorporated during the attempt,
- hooks or generators rewrite files,
- parallel commands share a repo,
- work spans repos outside the node's primary workspace.

In those cases, the diff remains useful for audit and investigation, but declared artifacts, milestone evidence, command evidence, commit ranges, or PR base/head facts are usually stronger supervision evidence.

Deep-research investigation workspace diffs should be read as disposable exploratory activity. They can explain how a researcher probed the code, but they are not implementation output and are not a read-only source-workspace violation by themselves.

## Resume Safety

Snapshot files are created during attempt execution and are immutable once written. On resume, the engine does not re-snapshot or recompute the diff for an attempt that already completed; it re-reads the `after.json` if needed.

A restarted worker captures a new baseline. A verifier continuing a matching runtime submission reads its original captured evidence and independently rechecks the live workspace fingerprint.

## Parallel access

Each repo alias gets one workspace per run. Both backends use the physical path to identify a shared checkout. The scheduler protects the workspace of each agent or AI check and any referenced workspace files or globs from other nodes that can write there, including local commands. The protection lasts through outcome verification. The scheduler also protects a node that publishes a workspace file. Two aliases for the same checkout share the same change history for delivery.

Read-only agents, isolated research attempts, and workers on independent checkouts can overlap within the graph's concurrency limits. Explicitly parallel commands without protected inputs can still run together and their diffs may overlap. Use a sequence when one command depends on another's edits. The final run patch combines committed and pending edits relative to the launch commit.

When project review requests a repair, a passing check in a parallel branch may depend on the same checkout. The supervisor schedules those checks and their downstream checks again after the repair, including across an interrupted run. If revalidating a sibling branch would require replaying a publication, human decision, or managed cycle, the supervisor excludes that repair target.

## Limits And Failure Modes

- Large files (multi-megabyte) are diffed; the patch is written without loading the entire workspace into memory.
- Binary files are recorded with `--binary` so the patch can be applied later if needed.
- A Git capture failure, such as a repository without a commit, records `capture_error`. The attempt can still receive fresh semantic verification.
- Persistence failures are best-effort: if the engine cannot write the `workspace-changes/` artifacts, the in-memory snapshot is still available for that attempt and node completion is not blocked.
