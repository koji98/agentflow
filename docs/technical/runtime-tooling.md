# Runtime Tooling

This page explains how Agentflow injects runtime tools into an agent node, what appears in the harness context window, and how plugin tools resolve config and credentials without exposing secrets to the model.

## What The Harness Receives

Before launching a Codex CLI or Cursor CLI agent node, Agentflow builds one `AgentInvocation` contract. The harness adapter renders that into a prompt and process environment.

```mermaid
flowchart TD
  compiled["Compiled agent node"] --> setup["prepareAgentTools"]
  compiled --> context["resolveExecutionContext"]
  setup --> bin["runtime/tools/bin"]
  setup --> metadata["runtime.json and credential-config.json"]
  context --> packet["agent/context.md and runtime/context.json"]
  bin --> env["Harness env and PATH"]
  metadata --> env
  packet --> prompt["Rendered harness prompt uses agent/context.md"]
  compiled --> prompt
  env --> harness["Codex CLI or Cursor CLI"]
  prompt --> harness
```

The harness prompt includes:

- role and node task
- graph goal, acceptance criteria, and constraints when present
- workspace path and sandbox expectations
- priority-sectioned context pointers from `agent/context.md`, including generated glob indexes for broad reference sets
- `af` runtime CLI instructions
- declared artifact contract through `af artifact write <name>`
- optional skills table
- managed plugin tools table for node-granted tools
- ambient CLI hints table for normal shell commands
- validation and final handoff expectations
- retry orientation and attempt memory when the node is a supervisor-scheduled retry

The harness environment includes:

- `AGENTFLOW_WORKSPACE`
- `AGENTFLOW_OUTPUT_DIR` for runtime-owned artifact publishing
- `AGENTFLOW_CONTEXT_PACKET`
- `AGENTFLOW_CONTEXT_MANIFEST`
- `AGENTFLOW_RUNTIME_METADATA`
- `AGENTFLOW_TOOL_STATE`
- `AGENTFLOW_AF_BROKER_DIR` for parent-owned `af` command execution
- run/node identity values such as `AGENTFLOW_RUN_ID`, `AGENTFLOW_AGENT_ID`, and `AGENTFLOW_NODE_ID`
- a `PATH` with the generated tool directory prepended

It explicitly does not include `AGENTFLOW_CREDENTIAL_*` values or raw `AGENTFLOW_TOOL_<NAME>_<KEY>` config values.

When a worker launches a nested graph, each new harness starts with its own execution bindings. A role without a tool grant, such as an outcome verifier or delivery curator, receives no parent `af` metadata or broker address. Harnesses and local exec/check commands also remove the parent's generated tool directory from the inherited `PATH`. Other executable directories and public configuration such as `AGENTFLOW_RUNS_ROOT` remain available under the usual environment rules.

## Harness Config Isolation

Primitive worker harnesses preserve the native Codex/Cursor experience by default. Normal `agent` nodes and artifact-repair workers inherit the user's harness config unless a profile explicitly sets `harness_config.isolation: "isolated"`. Node definitions still do not carry their own `harness_config`.

### Native MCP tools

For a worker that needs the OpenAI documentation search tool, add this profile to the graph and set that worker’s `runtime.profile` to `docs`.

```json
{
  "profiles": {
    "docs": {
      "harness": "codex-cli",
      "harness_config": {
        "isolation": "isolated",
        "codex": {
          "mcp_servers": {
            "openaiDeveloperDocs": {
              "url": "https://developers.openai.com/mcp",
              "required": true,
              "enabled_tools": ["search_openai_docs"]
            }
          }
        }
      }
    }
  }
}
```

Use a dedicated profile when only one worker needs the server. Putting it in the launch profile makes it available to workers that inherit that harness configuration. For servers with the same name, the node profile replaces the entire server entry. Run `agentflow validate --graph <path> --show-compiled` and inspect `compiled_graph.nodes[].effective_policy.harness_config` for the intended worker. Validation checks the graph configuration. Codex connects at worker startup, applies its native tool filters and enforces `required`. Store credentials through the native harness or reference environment variables by name. For a task that depends on the tool result, include the observable result in the worker’s handoff for the isolated verifier. [Codex MCP configuration](https://developers.openai.com/codex/mcp/) · [OpenAI documentation server](https://developers.openai.com/learn/docs-mcp/)

For Cursor, configure the server in Cursor and set `profiles.<name>.harness_config.cursor.required_mcps` to its identifier list. Agentflow validation runs `agent mcp list-tools <identifier>` from each affected repository. Both harnesses own native MCP discovery and execution. Agentflow records invocation ledgers for its managed plugin CLIs.

### Profile inheritance and isolation

`isolation` defaults to `inherit_user` for normal worker prompts. Launch profile config is inherited only when the effective harness matches; node and supervisor profiles then overlay it. Object maps merge by key, arrays replace, and the more specific profile wins. Codex profiles start with `codex.config.approval_policy = "never"` unless a profile explicitly overrides that key, which keeps Codex approval prompts out of non-interactive Agentflow runs. Validation fails unknown `harness_config` keys and harness-specific config under the wrong effective harness.

In Codex isolated mode, Agentflow creates a temporary `CODEX_HOME` and links the CLI authentication file when available. It invokes `codex exec --ignore-user-config --ignore-rules` and leaves project configuration untrusted. Explicit profile settings reach the CLI through command-line overrides.

Codex read-only and workspace launches use the `agentflow_judge_permissions` permission profile. Its base comes from the graph's `sandbox`; network access defaults to `true`. This lets read-only judges run local test servers while keeping app files protected. Set `harness_config.codex.config["permissions.agentflow_judge_permissions.network.enabled"]` to `false` to turn it off. Helper agents inherit this choice. Full-access runs select Codex's built-in full-access profile directly and cannot turn network access off. See [Codex permissions](codex-permissions.md) for the full mapping and an example.

In Cursor isolated mode, Agentflow creates a generated `CURSOR_CONFIG_DIR`, writes the Agentflow workspace and sandbox permissions, then merges declared `cursor.config` and `cursor.permissions`. Cursor `inherit_user` cannot combine with declared `cursor.config` or `cursor.permissions` because Agentflow would have no generated config file to merge into.

If Cursor reports that sandbox mode is enabled but unavailable on the host, the Cursor harness can wait seven minutes and retry the same launch command once within the original deadline. If the deadline leaves too little time or the retry still fails, the supervisor treats the configuration error as terminal. The authored launch profile controls sandbox permissions.

`isolation: "inherit_user"` is the normal worker parity mode. Codex runs keep the user's `CODEX_HOME`; Cursor runs keep the user's `CURSOR_CONFIG_DIR` and ambient CLI config. Agentflow still supplies required workspace, sandbox, output, context, runtime CLI, and plugin-tool environment. Use `isolation: "isolated"` when reproducibility is more important than native harness parity.

Verifier, AI-check, supervisor-evidence, and delivery-curator invocations always force isolated no-external-tool harness config, even if their profile asks to inherit user config. Codex trust checks keep only the profile's explicit network choice; other native config remains isolated. Those prompts are runtime trust checks, not worker capability nodes.

## Worker lifecycle

Worker processes stream native events through `codex exec --json` or Cursor's `--output-format stream-json`. Agentflow keeps progress diagnostics separate from the final response and captures the session ID when available. Codex item activity, Cursor messages, thinking or tool activity, and the execution's milestone ledger reset the idle timer. Diagnostic stderr and connection retries alone cannot keep a stalled attempt alive. The compiled agent policy exposes three limits.

| Limit | Default | Applies to |
| --- | --- | --- |
| `idle_timeout_sec` | 1 hour | Worker waiting for progress |
| `command_idle_timeout_sec` | 6 hours | Worker with an outstanding shell command, including silent tests |
| `timeout_sec` | 72 hours | Worker wall time, even when activity continues |

Codex also treats an active loop as stalled when at least twelve consecutive commands produce the identical failing command, exit code and output across the full idle window. A different result, successful command, edit or tool operation breaks the streak. Deliberate polling should use a bounded wait with an explicit finish condition.

Other tasks have separate limits. AI checks, outcome verification calls and artifact repairs have ten minutes each. Supervisor evidence calls and delivery curation have five minutes per call. Helper work has thirty minutes. Deterministic checks and exec commands retain a six-hour limit, including command criteria in managed work lists.

Live observers receive the diagnostic stream. The final worker stderr artifact retains the last 8 MiB and records how many bytes it omitted. Codex command events preserve the exit code, up to 2,048 characters of command text and the last 4,096 characters of output. The verifier selects up to ten recent completed commands for its evidence excerpt. A structured Codex model catalog rejection ends the attempt with `harness_configuration_unsupported` so an operator can select an accessible model before resuming.

Timeout failures identify the expired limit. On POSIX the runtime starts harnesses, broker children, deterministic checks and exec commands in dedicated process groups. Cancellation and timeout signal the group and escalate to a forced stop after 500 ms. If the leader exits while another process holds output pipes open, the runtime allows five seconds for the pipes to drain before reporting failure. Each group has an independent guard listening on a private pipe. Unexpected CLI death closes the pipe and triggers group termination even on SIGKILL. Normal completion disarms the guard. Processes that detach into another group can outlive the signal. Windows termination targets the direct child. Each broker runs helpers belonging to its own attempt and stops outstanding children before the worker returns.

If a Codex worker emits a `turn.failed` stream disconnect, Agentflow can [resume the exact thread](https://learn.chatgpt.com/docs/non-interactive-mode#resume-a-non-interactive-session) inside the same attempt. The UUID must come from `thread.started`. An incomplete stream, an outstanding item, an answer file with content, a completed turn, cancellation or timeout prevents reconnection. Agentflow waits 500 ms and then 2 seconds for at most two continuations, preserving the workspace, permissions, environment, tool receipts, broker, wall deadline and isolated home. The continuation asks the worker to reconcile durable progress and avoid repeating external actions. The worker's native metadata records the continuation count. A different thread ID fails the attempt.

Supervisor retries use fresh native sessions and continue from artifacts, milestones, attempt memory, supervisor recovery decisions and `af orient`. Run-level resume reconstructs work from the run root. Each new submission still passes through completion and verification.

## Generated Tool Directory

For each agent execution, Agentflow creates:

```text
<execution-dir>/runtime/tools/
  bin/
    af
    <plugin-callable-name>
  runtime.json
  state.json
  credential-config.json
```

`bin/af` is a generated wrapper around Agentflow's runtime CLI implementation. Plugin callable files in `bin/` are generated shell wrappers that run the package launcher with the attempt’s tool configuration.

The generated `bin/` directory is prepended to `PATH` only for that node attempt. A downstream or helper node gets its own generated directory and metadata.

## Prompt Support Contract

Skills, managed tools, and CLI hints are selected per prompt-backed node directly or through capabilities. They are support metadata, not authority; required usage belongs in the node `intent` or acceptance criteria. Managed plugin tools are granted only to `agent` nodes; `ai` check nodes may receive skills and CLI hints but not managed tools. `exec`, deterministic `check`, and `checkpoint` nodes use `support.context` only.

The skills table includes skill name, description, and local `SKILL.md` path. The prompt tells agents to open `SKILL.md` only when relevant. Skill refs stay in compiled/runtime state, not in the default prompt.

Ambient CLI hints are normal shell commands already available in the environment. They are validated as callable and rendered as command plus description; Agentflow does not generate wrappers, inject config, attach credentials, or write ledgers for them.

## Prompt Tool Contract

The worker sees a table of callable names, descriptions and plugin exports. It runs `<tool> --help` before first use for exact arguments, defaults, output format and exit codes. Both harnesses receive the same table and generated `PATH`.

## Plugin Tool Invocation

```mermaid
sequenceDiagram
  participant Agent
  participant Wrapper as generated tool wrapper
  participant Launcher as package launcher
  participant Index as credential index
  participant Keychain
  participant Tool as plugin executable
  participant Ledger as human-debug/tools/index.jsonl

  Agent->>Wrapper: babysit-poll --pr 42
  Wrapper->>Launcher: grant configuration, callable name and arguments
  Launcher->>Launcher: scrub credential/tool env from inherited env
  Launcher->>Index: read non-secret credential metadata
  Launcher->>Keychain: read secret fields only if needed
  Launcher->>Tool: spawn executable with config and credential env
  Tool-->>Launcher: stdout/stderr/exit code
  Launcher->>Ledger: append redacted invocation record
  Launcher-->>Agent: forward stdout/stderr/exit code
```

The launcher handles help separately from a tool invocation.

- Help path: for a standalone `--help` or `-h`, it runs the tool without resolving credentials, injects only non-secret config defaults, appends a `Runtime configured defaults` section, and records a redacted invocation.
- Invocation path: it reads non-secret config, resolves declared credential scopes, injects `AGENTFLOW_TOOL_<CALLABLE>_<KEY>` and `AGENTFLOW_CREDENTIAL_<SCOPE>_<FIELD>` only into the plugin subprocess, writes paired input/output debug payloads, and appends a redacted ledger entry. Missing required credentials are checked by runtime-owned preflight before the agent runs; launcher credential failures are audit evidence only and cannot create a pause.

Each call gets a unique input and output log pair even when callers overlap. Before dispatch, the launcher commits a UUID to `runtime/managed-operations.sqlite`, under the run, node, repeat iteration, and granted plugin export. A single outstanding operation fences further submissions in that scope. Helper agents inherit the parent node’s scope. The journal stores the request and grant hashes, status, optional non-secret remote handle, and the terminal CLI result. It commits that result before the debug log acknowledges it, so an interrupted acknowledgement can be replayed. `af orient` shows unsettled operations and terminal results awaiting delivery. The verifier receives their status even if the latest worker made no tool call. A managed item verifier reads the actual plan and execute attempts with their granted tools and the parent repeat iteration.

Plugins that own external jobs can provide a separate `operation_status` executable. A retry observes the original operation through that executable inside the granted worker sandbox. A conventional synchronous plugin returns to normal invocation after a recorded process exit. A lost process result leaves the operation unknown. See [plugin operation recovery](../product/plugins.md#recovering-an-external-operation).

The agent sees tool stdout/stderr and exit code. It does not see secret values unless the plugin executable itself prints them, which plugin authors must avoid.

## Credential Isolation

Secret values are configured with `agentflow auth` and stored in macOS Keychain. The local credential index stores metadata and non-secret fields. At runtime:

1. The compiled graph records which credential scopes a granted tool requires.
2. `prepareAgentTools` writes `credential-config.json` with credential specs and tool metadata, but not secret values.
3. `buildHarnessSpawnEnv` removes any inherited `AGENTFLOW_CREDENTIAL_*` and `AGENTFLOW_TOOL_*` values before launching the harness.
4. Runtime-owned preflight resolves required credential metadata before the agent runs and emits trusted typed authority if credentials are missing.
5. The generated launcher resolves credentials only when a plugin tool subprocess runs; launcher failures are audit evidence, not control-plane authority.
6. Invocation ledgers redact secret-looking argv values and omit credential env values.

```mermaid
flowchart LR
  auth["agentflow auth"] --> keychain["macOS Keychain\nsecret values"]
  auth --> index["credential index\nmetadata and non-secrets"]
  toolDeclaration["Graph tool declaration"] --> compiled["compiled credential specs"]
  compiled --> launcher["generated launcher"]
  index --> launcher
  keychain --> launcher
  launcher --> child["plugin subprocess env"]
  harness["agent harness env"] -. no secrets .-> child
```

## Runtime CLI `af`

`af` is injected beside plugin tools because it is part of the same per-attempt runtime contract. It reads `$AGENTFLOW_RUNTIME_METADATA`, which points at `runtime.json`. In sandboxed harnesses, the generated wrapper sends `af` commands through a parent-owned broker under `/tmp`; the parent process performs run-root writes for milestones and artifacts. Agents still use the simple `af ...` command surface, and no prompt needs transient artifact destinations or debug paths.

Common commands:

- `af orient`: print the current-node operating picture. A first clean call is intentionally minimal; later calls render the full success contract and runtime state, and recovery calls foreground retry guidance. Orientation summarizes priority context sections, including read-first/current-work pointers and reference-set counts, without dumping every glob match. Agents run it before material work and rerun it whenever the goal, acceptance criteria, context pointers, artifact expectations, retry state, or next action becomes unclear, including after compaction, long pauses, or long-running task drift. On retries it starts with retry orientation and runtime-authored attempt memory: prior symptom, best resume point, restart boundary, workspace decision, preserved progress, discarded progress, required next action, validation gate, and do-not-redo guidance. If a managed pattern produced a structured runtime contract failure, orientation includes a compact managed-contract-failure table and an agent-facing `agent/managed-contract-failure.md` pointer.
- `af milestone add --title <text> --goal <text>`: declare a meaningful phase of work after orientation, including a planning/research milestone when discovery is substantial.
- `af milestone log <id> --kind finding|decision|validation --summary <text>`: attach audit evidence to a milestone. Validation logs also include `--command` and `--result pass|fail|blocked`.
- `af milestone complete <id> --evidence <text>` or `af milestone block <id> --blocked-on <text> --recoverable-by <text> --evidence <text>`: close the milestone with evidence or record a true external blocker.
- `af artifact write <name>`: publish declared artifact bytes from stdin to its declared destination.
- `af artifact write <name> --file <path>`: copy an existing workspace/output file, such as a screenshot, PDF, trace, or generated archive, into the declared artifact destination without decoding it as text.
- `af complete check`: build the runtime completion packet and report whether the current attempt is `ready_for_verification`, `incomplete`, or `blocked`.

`af --help` is intentionally narrow for normal agents. The runtime metadata carries an `af` command policy, and the generated wrapper plus parent broker enforce the same policy. Normal workers can use only `orient`, `milestone`, `artifact write`, and `complete check`. Recovery/debug/orchestration commands such as `af diagnose`, `af learn`, and `af spawn` require diagnostic or orchestrator authority; forged broker requests do not expand the policy. There is no standalone `af wait`; `af spawn ... --wait` is available only to runtime-authorized supervisor or managed-pattern orchestration.

Supervisor diagnostics include `af diagnose evidence-map --node <id> [--attempt latest|N] --json` and `af diagnose recovery-delta --case <case-file> --json`. Evidence maps connect failed requirements to available, missing, or conflicting evidence. Recovery deltas are advisory diagnostics; retries still require the engine to record a valid material delta in the recovery plan.

The runtime CLI is file-backed from Agentflow's point of view. The broker is an execution detail that prevents harness filesystem sandboxes from breaking runtime-owned writes; it validates `af` argv, ignores agent-supplied working-directory expansion, constrains stdin sidecar paths, and does not expose a general service or extra authority to the model.

Wait for each `af` command to finish before returning the final response. Agentflow begins collecting artifacts when the harness exits. Background commands can miss that collection. Final packet construction and publication share a lock with `af` artifact and milestone writes.

`af complete check` previews readiness. While the worker or helper is running, it can revise a declared artifact or add milestone evidence, then check again. After it returns, the runtime builds and persists `runtime/completion-packet.json` from the final evidence. Publishing that packet closes artifact and milestone writes for the attempt. The final packet governs readiness even if a preview was skipped or an earlier preview passed. Completion packets include orientation state, milestone summaries, validation evidence, blocked milestones, declared artifact state, content type/media metadata, binary-safe hashes, placeholder/empty/stale artifact findings, active live human observations, supervisor recovery requirements, managed-pattern summaries, managed contract findings, helper session evidence, and typed authority requests when a trusted runtime component produced one. Outcome verification only judges semantic correctness after this mechanical packet is ready. A `blocked` packet is valid only with a typed authority request; other blockers remain `incomplete`.

Managed-pattern internals use a shared runtime contract-failure model for machine-shaped artifacts such as work-list item results and deep-work scorecards. The runtime writes `runtime/managed-contract-failure.json` as the source of truth and `agent/managed-contract-failure.md` as the compact retry pointer. Findings identify the managed kind, phase, item id when applicable, artifact name/path, failure kind, expected contract, retry boundary, required next action, and evidence refs. Malformed item result artifacts are `artifact_contract_failure`, not context failures, so supervisor recovery can target the current item or phase instead of rebuilding unrelated context.

## Tool Invocation Evidence

Generated wrappers write paired invocation files under `human-debug/tools/`:

```text
human-debug/tools/
  index.jsonl
  0001-input.json
  0001-output.json
```

`index.jsonl` records include:

- run, graph, agent, execution, node, and compiled ids
- tool callable name and source
- redacted argv
- cwd
- exit code and duration
- input/output payload paths
- redaction note

Those records feed debugging and delivery evidence. They are not the main handoff; durable handoffs still belong in declared artifacts.

## Practical Consequences

- Adding a plugin tool to top-level `tools` registers it for reuse; granting it through agent `support.tools` or an agent capability is operator approval to expose that CLI to that agent node.
- The plugin manifest describes selection and auth/config needs; `--help` describes exact CLI usage.
- Local CLI commands such as `git`, `npm`, `rg`, `jq`, or `gh` are ambient shell usage. Add them as CLI hints when the prompt should name them, and wrap them as plugin tools only when reuse, credentials, config policy, or audit ledgers are needed.
- Config values are graph-provided defaults for the tool subprocess, not agent prompt variables.
- Credentials stay out of the harness context window and environment.
- Tool behavior is auditable through wrapper ledgers and paired input/output payloads.
