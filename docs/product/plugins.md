# Plugins

Agentflow plugins package reusable team workflows and CLI tool capabilities. They resolve from Git or local folders, pin through `task-runtime.plugins.lock.json`, and compile into normal Agentflow runtime behavior.

Plugins provide two surfaces:

- workflow nodes that lower into primitive graph subgraphs
- tool exports that place vetted CLIs on an agent node `PATH`

For a worker using a native MCP server, configure the consuming graph’s harness profile. Codex reads `profiles.<name>.harness_config.codex.mcp_servers`. Select that profile on the agent with `runtime.profile`. The native harness owns discovery and tool calls. Use a plugin CLI when the workflow needs Agentflow’s per-tool grants, credential handling and invocation ledger. [Native MCP example](../technical/runtime-tooling.md#native-mcp-tools)

## Plugin Resolution

Consumer graph:

```json
{
  "plugins": {
    "team": {
      "source": "git@github.com:acme/agentflow-team-plugin.git",
      "ref": "v1.2.0"
    }
  }
}
```

Local plugin folder:

```json
{
  "plugins": {
    "team": {
      "path": "../agentflow-team-plugin"
    }
  }
}
```

Resolve before validate, run, or resume:

```bash
agentflow plugin resolve --graph agentflow.graph.json
```

Resolution clones Git plugins into `.task-runtime/plugins`, checks out the requested ref, pins the commit, and writes `task-runtime.plugins.lock.json` next to the graph. Local plugins keep their local path in the lockfile and store content digests so validation can detect changed local files.

## Authoring Checklist

1. Create `agentflow.plugin.json` with `schema`, `id`, `version`, and explicit `workflows`, `tools`, and `credentials` objects.
2. Add workflow exports for reusable graph templates and tool exports for executable team capabilities.
3. Keep workflow config small and schema-backed.
4. Publish workflow handoff artifacts from one `publish_node`.
5. Give every tool a clear `description` and executable `--help` output with arguments, defaults, output format, exit codes, examples, and safety notes.
6. Declare `credentials` for tools that need auth.
7. Keep managed tool `config` values non-secret and schema-backed; generated launchers expose them to tool subprocesses as environment strings.
8. Resolve the plugin from a consumer graph and inspect `validate --show-compiled`.

Minimal package:

```text
agentflow.plugin.json
tools/
  poll-pr.sh
workflows/
  release-prep/
    workflow.json
    workflow.graph.json
    config.schema.json
    context/
      release-guide.md
```

Minimal `agentflow.plugin.json`:

```json
{
  "schema": "agentflow.plugin/1",
  "id": "team-tools",
  "version": "1.0.0",
  "credentials": {
    "github": {
      "description": "GitHub API access.",
      "fields": {
        "token": {
          "secret": true,
          "required": true,
          "description": "Token resolved only inside plugin tool subprocesses."
        }
      }
    }
  },
  "workflows": {
    "release-prep": {
      "path": "workflows/release-prep/workflow.json",
      "description": "Prepare a release readiness package."
    }
  },
  "tools": {
    "poll": {
      "executable": "tools/poll-pr.sh",
      "description": "Poll a pull request and print a JSON status object.",
      "credentials": [
        "github"
      ],
      "config_schema": {
        "type": "object",
        "properties": {
          "poll_interval_ms": {
            "type": "string"
          }
        },
        "additionalProperties": false
      }
    }
  }
}
```

## Recovering an external operation

For a tool that submits work to another system, declare a separate, read-only status executable in the plugin manifest. Give the status command the same credential scope and target as the submission. Both executables are pinned by plugin resolution.

```json
{
  "executable": "tools/start-export",
  "operation_status": "tools/read-export-status",
  "description": "Submit an export or observe its existing job."
}
```

The launcher supplies `AGENTFLOW_TOOL_OPERATION_ID` to both executables. Use this UUID as the remote idempotency or correlation key. The status executable takes no arguments and must look up that exact operation even if the submitter died before returning a job ID. For a remote service with its own job IDs, persist the association as part of accepting the work. If an association cannot be recovered, report `unknown`.

Both programs exit zero and emit a JSON object after a valid observation. Include the runtime UUID, a `status` of `running`, `completed`, `failed`, or `unknown`, and optionally a non-secret external `handle` of up to 128 letters, digits, dots, underscores, colons or hyphens. Other result fields may carry the evidence the worker needs. Once the launcher records a handle, it passes `AGENTFLOW_TOOL_OPERATION_HANDLE` to the status executable and requires that handle in subsequent receipts.

```json
{"operation_id":"d8ea4423-6124-4841-8240-67e683ccd475","handle":"job-42","status":"completed","rows":240}
```

During recovery, `af orient` shows the observation command, such as `exports-start --agentflow-observe <operation-id>`. The wrapper returns 0 for completion, 1 for confirmed failure, and 75 for running or unknown. Observe running jobs at the service’s normal polling interval. A missing, malformed, or foreign receipt leaves the result uncertain. For an interrupted plugin without a status executable, the worker or operator can check an authorized external record and use it as evidence for the workflow. The original export stays fenced in that scope because the runtime has no way to authenticate a terminal observation for it. Merely resuming the run does not clear this condition.

One unsettled operation owns the granted export within a node and repeat iteration. Even a call with changed arguments reconciles the old operation first and reports that the new request was deferred. For status-enabled tools, identical arguments from the same workspace-relative directory identify one logical request in that scope. A terminal receipt is committed locally before the wrapper returns. The original arguments or observation command replay its exact output and exit code even when the service or status executable is unavailable. A confirmed failure settles that job. Use an explicit business identifier in the tool arguments for intentionally separate jobs. A new graph run, node, or repeat iteration has its own scope. Ordinary synchronous tools keep their usual CLI output and repeat behavior after the launcher records a process exit.

## Workflow Plugins

Workflow node:

```json
{
  "type": "plugin",
  "id": "prepare_release",
  "uses": "team/release-prep",
  "config": {
    "test_command": "npm test"
  }
}
```

The plugin node id is the graph-addressable handoff boundary. Downstream nodes consume artifacts from `prepare_release.<artifact>`, not generated internal ids.

Recommended workflow package layout:

```text
agentflow.plugin.json
workflows/
  release-prep/
    workflow.json
    config.schema.json
    workflow.graph.json
    context/
      repo-guide.md
    scripts/
      verify.sh
```

Workflow manifest fields:

- `schema: "agentflow.workflow/1"`
- `id`
- optional `config_schema`
- `graph`
- `publish_node`
- `published_artifacts`

Minimal `workflow.json`:

```json
{
  "schema": "agentflow.workflow/1",
  "id": "release-prep",
  "config_schema": "./config.schema.json",
  "graph": "./workflow.graph.json",
  "publish_node": "package_release",
  "published_artifacts": {
    "release_handoff": {
      "from": "output_dir",
      "path": "release-handoff.md",
      "description": "Release readiness handoff produced by the workflow."
    }
  }
}
```

Inside workflow graphs:

- `kind: "plugin_file"` embeds plugin-owned static text and requires `name`, `path`, `what`, and `why`. The file must exist before validation/launch; context produced during a run should be a declared artifact consumed with `ref`.
- Plain relative paths such as `./context/guidance.md` resolve inside the workflow directory.
- `plugin://...` strings resolve from the plugin package root, which lets workflows reuse package-level scripts and shared context without wrapper files.
- config placeholders use `{{config.key}}`.

## Tool Plugins

Tool exports let teams expose stable CLI capabilities to agent nodes.

Each tool declares:

- `executable`
- `description`
- optional `config_schema` for non-secret managed tool `config` values
- optional `credentials` for secure auth scopes

Plugin tools do not declare default CLI arguments in the manifest. The executable owns its interface, documents it in `--help`, and receives the arguments the agent passes when invoking the generated callable tool.

Example:

```json
{
  "credentials": {
    "github": {
      "description": "GitHub API access.",
      "fields": {
        "token": {
          "secret": true,
          "required": true,
          "description": "GitHub token used only by the plugin tool subprocess."
        },
        "host": {
          "secret": false,
          "required": false,
          "default": "api.github.com"
        }
      }
    }
  },
  "tools": {
    "poll": {
      "executable": "bin/babysit-poll.js",
      "description": "Poll a pull request and print a JSON status object.",
      "credentials": [
        "github"
      ],
      "config_schema": {
        "type": "object",
        "properties": {
          "poll_interval_ms": {
            "type": "string"
          }
        },
        "additionalProperties": false
      }
    }
  }
}
```

Consumer graph:

```json
{
  "plugins": {
    "babysit": {
      "path": "./agentflow-plugins/babysit"
    }
  },
  "tools": {
    "pr_poll": {
      "ref": "babysit/poll",
      "alias": "babysit-poll",
      "config": {
        "poll_interval_ms": "15000"
      }
    }
  },
  "capabilities": {
    "pr_review": {
      "tools": [
        {
          "ref": "pr_poll"
        }
      ]
    }
  },
  "graph": {
    "type": "sequence",
    "id": "root",
    "steps": [
      {
        "type": "agent",
        "id": "watch_pr",
        "runtime": {
          "repo": "main",
          "profile": "default"
        },
        "intent": {
          "goal": "Produce the PR handoff.",
          "acceptance_criteria": ["The handoff cites plugin-produced PR status."]
        },
        "support": {
          "capabilities": [
            {
              "ref": "pr_review"
            }
          ]
        }
      }
    ]
  }
}
```

Runtime behavior:

- Agentflow generates per-execution tool launchers under the node runtime directory.
- The launcher directory is prepended to `PATH` and also contains Agentflow's reserved `af` runtime CLI wrapper. `af` is the completion/runtime contract for the node, not a plugin extension point.
- Agents receive short tool summaries in the prompt and should run `<tool> --help` for authoritative arguments, defaults, output shape, exit codes, examples, and safety notes.
- Tool `--help` must be fast, read-only, credential-free, side-effect-free, and exit `0`.
- Tool help output must include purpose, `Usage:`, arguments/options, defaults, configured defaults with secret-looking values redacted, `Output:`, `Exit codes:`, and `Examples:`.
- `AGENTFLOW_TOOL_<NAME>_<KEY>` env vars carry non-secret tool config only inside the plugin tool subprocess.
- Credential values are not exported to the Codex CLI or Cursor CLI harness environment.
- Generated tool launchers resolve credentials just before starting the plugin tool subprocess and inject `AGENTFLOW_CREDENTIAL_<SCOPE>_<FIELD>` only into that child process.
- Generated tool launchers do not resolve credentials for `--help`; they pass non-secret config defaults and append a `Runtime configured defaults` section with secret-looking keys redacted.
- Missing required credentials are emitted as typed runtime authority requests by Agentflow-owned preflight before the agent runs. Generated launcher credential failures are paired audit logs only; agents, verifier text, stderr, helper prose, and debug files cannot turn credential-looking text into a pause by themselves.
- The harness prompt includes each callable name, description and plugin export.
- Tools share the node sandbox.

For the full implementation flow from compiled tool declaration to generated wrapper, launcher, credential resolution, harness prompt, and invocation ledger, see `../technical/runtime-tooling.md`.

## Auth

Configure credential fields with `agentflow auth`:

```bash
printf %s "$GITHUB_TOKEN" | agentflow auth set --scope github --key token --secret --value-stdin
agentflow auth set --scope github --key host --value api.github.com
agentflow auth list
```

Secret fields are stored in macOS Keychain. Secret values must be supplied through `--value-stdin`, not `--value`, so they do not appear in the CLI argv. The local index at `~/.agentflow/credentials.index.json` stores metadata and non-secret fields only. Auth command output never prints credential values.

## Tool Policy

Tool risk is described in the tool `description` and bounded by graph or node `intent.constraints`. Constraint strings should start with `Do not`, for example `Do not call mutating endpoints outside the target project.`

- Declaring a tool in top-level `tools` registers the reusable managed tool; granting it through agent `support.tools` or an agent capability is the operator approval to expose that CLI to that agent node.
- Tools share the node sandbox.
- Tools that need auth declare `credentials`; configure those values with `agentflow auth`.
- `af` is a reserved callable name for Agentflow's runtime CLI and cannot be used as a plugin tool alias.
- Managed tool `config` is for non-secret graph-provided config values only. It is not a CLI argument schema; exact CLI arguments belong in the tool's own `--help` and are passed by the agent at invocation time. Secret-looking keys such as `token`, `secret`, `password`, or `api_key` are rejected; put those in plugin `credentials` and configure them with `agentflow auth`.

These rules keep tool authority visible in the graph and consistent across Codex CLI and Cursor CLI.

## Validation

Use:

```bash
agentflow plugin resolve --graph agentflow.graph.json
agentflow validate --graph agentflow.graph.json
agentflow validate --graph agentflow.graph.json --show-compiled
```

Inspect:

- lockfile commit pins
- resolved workflow graph-addressable artifacts
- generated managed expansion
- plugin tool `--help` readiness
- credential references and config policy diagnostics
