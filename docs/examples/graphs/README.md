# Graph Examples

These graphs demonstrate the supervised v1 contract. Each example includes top-level `intent`, executable node `intent`, and explicit `supervision.profile` plus a bounded intervention budget.

The examples live under `docs/examples/graphs/`, so graphs that target this repository use:

```json
{
  "repos": {
    "main": {
      "path": "../../.."
    }
  }
}
```

Included examples:

- `fake-plan.json`: small read-only primitive graph.
- `feature-showcase.json`: primitive graph covering profiles, parallelism, repeat, checks, artifacts, and delivery.
- `pattern-deep-research-showcase.json`: explicit research angles plus downstream handoff.
- `pattern-deep-work-showcase.json`: completion criteria, scorecard loop, and downstream handoff.
- `pattern-work-list-showcase.json`: a bounded documentation audit with a frozen work list and a stable output.
- `ship-feature.graph.json`: Codex/Cursor-compatible plugin tool example using the local babysit plugin.

The two primitive examples check the package name and operator scripts using `check-package.mjs`. The script writes `verification.json` under the check's output directory, where the runtime evaluates its `passed` field.

The plugin demo returns simulated status locally. Configure a placeholder in its dedicated credential scope before validation or launch.

```bash
printf %s demo-only | agentflow auth set --scope babysit_demo --key token --secret --value-stdin
agentflow plugin resolve --graph docs/examples/graphs/ship-feature.graph.json
agentflow validate --strict --graph docs/examples/graphs/ship-feature.graph.json --show-compiled
agentflow validate --graph docs/examples/graphs/feature-showcase.json
agentflow validate --graph docs/examples/graphs/feature-showcase.json --show-compiled
```

Run only after confirming the selected harness and workspace backend are appropriate for your machine:

```bash
agentflow run --graph docs/examples/graphs/feature-showcase.json
```
