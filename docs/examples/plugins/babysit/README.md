# Babysit Example Plugin

This is a small plugin used by `docs/examples/graphs/ship-feature.graph.json`.

The demo graph consumes its `poll` tool as `babysit-poll`. The tool returns simulated status locally and reports whether its subprocess received a sample credential. Configure the dedicated demo scope with a placeholder.

```bash
printf %s demo-only | agentflow auth set --scope babysit_demo --key token --secret --value-stdin
```

Agentflow stores the placeholder in macOS Keychain and injects it as `AGENTFLOW_CREDENTIAL_BABYSIT_DEMO_TOKEN` only into the plugin tool subprocess.

The executable supports credential-free `--help`, which is mandatory for plugin tools. The plugin manifest does not declare default CLI arguments. Agents see the short manifest description, then run `babysit-poll --help` for exact arguments, defaults, output shape, exit codes, examples, and safety notes.

The package also includes a `poll-pr` workflow export so plugin workflow authoring has a local example. Workflow nodes lower into normal graph nodes, and later consumers read only the stable artifacts declared by the workflow manifest.

## Layout

```text
agentflow.plugin.json
scripts/poll-pr.sh
workflows/poll-pr/workflow.json
workflows/poll-pr/workflow.graph.json
workflows/poll-pr/config.schema.json
```

## Trying It Locally

Run from the repository root:

```bash
agentflow plugin resolve --graph docs/examples/graphs/ship-feature.graph.json
agentflow validate --graph docs/examples/graphs/ship-feature.graph.json
```
