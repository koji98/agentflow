import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { ArtifactWriter } from "../../src/artifacts/writer.js";
import { compileAuthoredGraph } from "../../src/graph/compile.js";
import { normalizeAuthoredGraphDocument } from "../../src/graph/normalize.js";
import { resolveLaunchConfig } from "../../src/graph/profiles.js";
import { closeNodeAttempt, createAttemptRegistry, openNodeAttempt } from "../../src/runtime/attempts.js";
import { appendOperatorObservation, createOperatorObservation } from "../../src/runtime/observations/index.js";
import { createRuntimeSession, finalizeExecutionSummary, openRepeatIteration, registerActiveExecution } from "../../src/runtime/session.js";
import { writeProjectState } from "../../src/supervisor/project_state.js";
import { withNodeIntentDefaults } from "../helpers/graph.js";

it("reconstructs project progress, failed repairs and remaining obligations from selected evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentflow-project-state-"));
  try {
    const normalized = normalizeAuthoredGraphDocument(withNodeIntentDefaults({
      version: "1", graph_id: "report",
      intent: {
        goal: "Deliver the report. ".repeat(150), acceptance_criteria: ["Contains both sections."],
        constraints: ["Do not publish."]
      },
      graph: { type: "sequence", id: "root", steps: [
        { type: "agent", id: "draft" },
        { type: "repeat", id: "retry", max_attempts: 2, until: { node: "verify" },
          body: { type: "sequence", id: "body", steps: [
            { type: "agent", id: "integrate" },
            { type: "check", id: "verify", check_kind: "deterministic", command: "verify", env: { API_KEY: "private-env" } }
          ] } },
        { type: "agent", id: "deliver" }
      ] }
    }));
    expect(normalized.diagnostics).toEqual([]);
    const { compiled_graph: graph } = compileAuthoredGraph(normalized.document!, resolveLaunchConfig(normalized.document!));
    const [draft, integrate, verify, deliver] = graph!.nodes;
    integrate!.managed_prompt = { phase: "execute", task: "Combine approved sections.", sections: [] };
    const attempts = createAttemptRegistry();
    const session = createRuntimeSession("run", root, graph!, attempts, {
      main: { repo_alias: "main", source_path: "/source", workspace_path: "/workspace", backend: "worktree" }
    });
    const first = openNodeAttempt(attempts, draft!, join(root, "a"));
    const second = openNodeAttempt(attempts, draft!, join(root, "b"));
    const final = openNodeAttempt(attempts, draft!, join(root, "c"));
    final.prompt_path = "/draft/prompt.md";
    for (const a of [first, second, final]) {
      const status = a === final ? "passed" : "failed";
      closeNodeAttempt(attempts, a.execution_id, {
        status, outcome: status, result_path: join(a.execution_dir, "result.json"), stdout_log_path: "/stdout",
        artifacts: { report: join(a.execution_dir, "report") },
        metadata: { outcome_verification: { raw_response_excerpt: "private-model" }, completion: {} }
      });
      finalizeExecutionSummary(session, a);
    }
    const scope = integrate!.repeat_scope_id!;
    openRepeatIteration(session, scope);
    const active = openNodeAttempt(attempts, integrate!, join(root, "active"), { repeat_scope_id: scope, iteration_index: 1 });
    registerActiveExecution(session, active);
    attempts.repair_witnesses.set(integrate!.compiled_id, {
      execution_id: active.execution_id, witnesses: [{
        id: "W1", criterion: "Contains both sections.", input: "report", expected: "Both", observed: "Only one"
      }]
    });
    const decision = {
      decision_id: "d1", kind: "intervention", classification: "semantic_misalignment", action: "retry_with_guidance",
      target_compiled_id: draft!.compiled_id, target_execution_id: first.execution_id, reason: "private-transcript",
      budget_cost: { total: 1 }, created_at: first.ended_at!
    } as const;
    session.supervisor.timeline.push(decision);
    session.supervisor.intervention_count = 1;
    session.supervisor.budget_remaining.max_total_interventions = 2;
    const writer = new ArtifactWriter(root);
    await writer.initializeSupervisorLedger();
    await writer.appendSupervisorIntervention({
      ...decision, intervention_id: "i1", status: "passed", started_at: first.ended_at!, ended_at: first.ended_at!,
      evidence: { text: "private-evidence" }, artifact_paths: { recovery_plan_json: "/plan" }
    });
    for (const message of ["Ensure appendix is present.", "token=private-token", "resolved-note"]) {
      const observation = createOperatorObservation({ author: "human", kind: "blocker", severity: "error", message });
      if (message === "resolved-note") observation.status = "resolved";
      await appendOperatorObservation(root, observation);
    }
    const path = join(root, "review", "sources.json");
    const state = await writeProjectState(session, path, { trees: { main: "tree" } });
    expect(state.sources).toEqual({ S1: final.execution_id });
    expect(state.summary.length).toBeLessThanOrEqual(1800);
    expect(state.summary).toContain("next execution failed");
    const text = await readFile(path, "utf8");
    expect(text).not.toMatch(/private-|resolved-note/u);
    const index = JSON.parse(text);
    expect(index.intent).toEqual(graph!.intent);
    expect(index.nodes).toHaveLength(4);
    expect(index.nodes[1].managed).toMatchObject({ phase: "execute", task: "Combine approved sections." });
    expect(index.nodes[3]).toMatchObject({ id: deliver!.compiled_id, deps: [verify!.compiled_id], status: "pending" });
    expect(index.attempts[0]).toMatchObject({
      source: "S1", artifacts: { report: final.artifacts.report }, stdout: "/stdout", prompt: "/draft/prompt.md",
      verifier: expect.stringContaining("/c/runtime/verifier.json"), milestones: expect.stringContaining(final.execution_id)
    });
    expect(index.active_executions[0].execution_id).toBe(active.execution_id);
    expect(index.repeat_scopes[0]).toMatchObject({ active_iteration_index: 1, max_attempts: 2 });
    expect(index.supervisor.timeline[0]).toMatchObject({
      intervention_status: "passed", recovery_plan: "/plan", next_execution: { status: "failed", result: second.result_path }
    });
    expect(index.repair_witnesses[integrate!.compiled_id].witnesses[0].observed).toBe("Only one");
    expect(index.operator.observations[0].message).toBe("Ensure appendix is present.");
    expect(index.trees).toEqual({ main: "tree" });
    await writeProjectState(session, path, { trees: { main: "tree" } });
    expect(await readFile(path, "utf8")).toEqual(text);
    attempts.by_compiled_id.delete(draft!.compiled_id);
    await expect(writeProjectState(session, path)).rejects.toThrow("Missing project evidence for draft");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("distinguishes a locally successful repair from the first failed recheck of its original symptom", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentflow-project-recovery-"));
  try {
    const normalized = normalizeAuthoredGraphDocument(withNodeIntentDefaults({
      version: "1", graph_id: "checkout",
      graph: { type: "sequence", id: "root", steps: [
        { type: "agent", id: "owner" },
        { type: "check", id: "gate", check_kind: "deterministic", command: "exercise-checkout" }
      ] }
    }));
    const { compiled_graph: graph } = compileAuthoredGraph(normalized.document!, resolveLaunchConfig(normalized.document!));
    const [owner, gate] = graph!.nodes;
    const session = createRuntimeSession("run", root, graph!, createAttemptRegistry(), {});
    const finish = (node: typeof owner, outcome: "passed" | "failed") => {
      const a = openNodeAttempt(session.attempts, node!, root);
      closeNodeAttempt(session.attempts, a.execution_id, { status: outcome, outcome });
      finalizeExecutionSummary(session, a);
      return a.execution_id;
    };
    const prior = finish(owner, "passed");
    const failed = finish(gate, "failed");
    session.supervisor.timeline.push({
      decision_id: "diagnosis", kind: "diagnosis_finding", classification: "diagnostic_needed",
      target_compiled_id: owner!.compiled_id, target_execution_id: prior, reason: "Check failure",
      action: "run_diagnostic", budget_cost: { total: 1 }, created_at: session.started_at,
      evidence: {
        symptom_compiled_id: gate!.compiled_id, symptom_execution_id: failed,
        project: { path: "/prior/index.json", decision: {
          action: "repair", diagnosis: "Checkout drops tax.", evidence: [failed, prior],
          repair: { target_execution_id: prior, next_step: "Include tax.", validation: "Run checkout." }
        } }
      }
    });
    const fixed = finish(owner, "passed");
    const stillBroken = finish(gate, "failed");
    const final = finish(gate, "passed");
    const state = await writeProjectState(session, join(root, "state.json"));
    expect(state.sources).toEqual({ S1: fixed, S2: final });
    expect(state.summary).toContain(`Original symptom ${gate!.compiled_id}: failed.`);
    const index = JSON.parse(await readFile(state.path, "utf8"));
    expect(index.supervisor.timeline[0]).toMatchObject({
      diagnosis: { finding: "Checkout drops tax.", next_step: "Include tax.", validation: "Run checkout." },
      next_execution: { execution_id: fixed, status: "passed" },
      symptom: { id: gate!.compiled_id, failed, next_execution: { execution_id: stillBroken, status: "failed" } }
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
