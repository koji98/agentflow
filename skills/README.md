# Agentflow Skills

This repository ships installable skills under `skills/`.

Use the skills and CLI from the same Agentflow checkout. To use a skill in another repository, symlink its directory into that repository’s `.agents/skills/`. Use `~/.agents/skills/` to share it across projects. If you copy the directory, refresh the copy when updating the CLI and include `references/` with `SKILL.md`.

Open `/skills` in Codex or mention `$agentflow-authoring` when requesting a graph. The CLI supplies a runnable starter with `agentflow graph-help --example`. [Codex skill discovery](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

Included skills:

- `agentflow-intake`: clarify an Agentflow idea before graph authoring; produce a workflow brief with outcome, scope, authority, evidence, assurance profile, and open questions.
- `agentflow-authoring`: convert a workflow brief into an Agentflow graph contract with outcome-sized nodes, artifacts, checks, managed patterns, and authority boundaries.
- `agentflow-plan-review`: review draft graphs before launch for over-specificity, brittle checks, weak artifacts, poor context, authority gaps, and validation readiness.
- `agentflow-operations`: validate, resolve plugins, launch, inspect, resume, apply, debug, and review Agentflow delivery packages.
- `agentflow-run-review`: review completed runs to extract graph lessons, plugin opportunities, eval scenarios, docs updates, and skill improvements.
- `agentflow-evals`: workflow eval suites, scenarios, variants, criteria, environment simulation, trajectory checks, trace packets, scorecards, benchmark reports, prompt-pack comparisons, and dogfood/capability evals.
- `agentflow-plugins`: Git or local plugin workflows, plugin-bundled CLI tools, and secure plugin auth.

The repository `docs/` remain the canonical human-facing docs. The skill references are packaged agent-facing guidance for installed use and mirror the supervised v1 contract.
