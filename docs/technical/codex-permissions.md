# Codex CLI models and permissions

Codex runs in Agentflow have network access by default. Workers, AI judges, and helper agents can reach the internet and start local test servers. You do not need to change your graph to enable this.

File access is a separate choice. A `read-only` judge can run a test server but cannot edit app files. Tests that need to write app files may still fail in a read-only run.

## Turn network access off

Add this setting to the graph profile used by the run or node:

```json
{
  "harness_config": {
    "codex": {
      "config": {
        "permissions.agentflow_judge_permissions.network.enabled": false
      }
    }
  }
}
```

The value must be `true` or `false`. Leaving it out means `true`. AI judges keep this setting even though their other Codex settings are isolated. Helpers inherit the network choice from the parent that starts them.

Network-off requires `read-only` or `workspace-write`. Codex's `danger-full-access` mode has no network sandbox, so Agentflow rejects network-off with that mode before launch.

## How it works

Agentflow uses Codex permission profiles. The graph's `sandbox` chooses its file rules:

| Graph sandbox | Codex base profile | File access |
| --- | --- | --- |
| `read-only` | `:read-only` | Read app files. |
| `workspace-write` | `:workspace` | Read and write within the allowed workspace. |
| `danger-full-access` | `:danger-full-access` (selected directly) | No file or network sandbox. |

For read-only and workspace runs, Agentflow extends the base with a named profile, `agentflow_judge_permissions`, and sets the network choice there. Full-access runs select the built-in profile directly because Codex does not allow extending it. Agentflow does not also pass the older Codex `--sandbox` flag or write older sandbox settings into its temporary config.

Read-only workers send `af` commands through an attempt-specific requests directory. Codex grants writes to that directory. The host writes broker responses. Read-only graph nodes return findings in their final response. Read-only investigation helpers publish their assigned report through `af artifact write` using the same channel. Source files and the shared runtime remain read-only inside the sandbox.

Normal workers still inherit the user's other Codex settings. AI judges, outcome verifiers, evidence checks, and delivery reviews still use an isolated Codex config. They keep only the graph profile's network choice from the supplied native config.

The launch code is in `src/runtime/harness/codex_permissions.ts` and `codex_cli.ts`. Direct helper launches use the same permission builder in `src/af/index.ts`. Cursor settings are unchanged.

## Test a handoff

With a supported model selected, run `npm run validate:real-harness -- --harness codex-cli --scenario project-recovery`. This opt-in test uses the real CLI and a disposable Git repository. The first check observes a correct ledger sum and then deliberately breaks the implementation. The test requires a rejected project review, a supervisor retry, a fresh successful check and review, and additional probes against the applied patch. This exercises recovery in minutes. It does not measure multi-day reliability.

## Models and CLI support

Set `model` to `"auto"` to let the installed CLI and account select the model. Pin a supported model ID on the worker and supervisor profiles when you need comparable benchmark runs. GPT-6.2 Sol (`gpt-6.2-sol`) and Astra (`gpt-6.2-astra`) are current Codex examples. Use `/model` in the CLI to check account availability. [OpenAI model guide](https://learn.chatgpt.com/docs/models)

The graph’s typed `reasoning_effort` values are `none`, `low`, `medium`, `high`, and `xhigh`. Omit the field to use the CLI or model default.

Check the full Agentflow launch path through a one-node graph and a fresh verifier. Set `AGENTFLOW_CODEX_CLI_BIN` to select a specific CLI installation.

```bash
npm run build
AGENTFLOW_CODEX_MODEL=gpt-6.2-sol npm run validate:real-harness -- --harness codex-cli
AGENTFLOW_CODEX_MODEL=gpt-6.2-astra npm run validate:real-harness -- --harness codex-cli --scenario supervisor-recovery
```

The CLI must support named permission profiles, `exec --ignore-user-config`, and `--ignore-rules`. Isolated invocations use a temporary Codex home and leave workspace configuration untrusted. Host or organization rules can further limit network access. [OpenAI permissions guide](https://learn.chatgpt.com/docs/permissions) and [non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)
