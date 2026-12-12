# Future work on Codex authentication readiness

The Codex adapter checks binary availability. A successful check does not establish login status or model access.

## Proposed behavior

- Check Codex authentication using a trusted, structured readiness signal before launching work.
- Emit an `AuthorityRequest` with `kind: "missing_harness_auth"` only from trusted adapter or readiness metadata.
- Keep credentials out of readiness checks and logs. Never infer authentication state from agent output, stderr, verifier text or helper text.
- Keep graph, sandbox and repository scope issues on the normal recovery or contractual failure paths.

## Tests

- A trusted missing-login signal pauses the run with a clear request to authenticate.
- Authentication words alone in stdout or stderr cannot trigger a pause.
- A signed-in account without access to the selected model reports a configuration issue.
