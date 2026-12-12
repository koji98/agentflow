import { describe, expect, it } from "vitest";

import {
  renderOutcomeVerificationPrompt,
  truncateForPrompt,
  type OutcomeVerificationPromptInput
} from "../../../src/runtime/verification/prompt.js";

function buildInput(overrides: Partial<OutcomeVerificationPromptInput> = {}): OutcomeVerificationPromptInput {
  return {
    graph_goal: "Make widgets pass acceptance.",
    graph_acceptance_criteria: ["All widget tests pass."],
    graph_constraints: ["No new dependencies."],
    node_authored_id: "implement_widget",
    node_compiled_id: "root__implement_widget",
    node_goal: "Implement the widget module.",
    node_acceptance_criteria: ["Module exports `widget` and tests pass."],
    node_constraints: ["Do not refactor unrelated modules."],
    agent_response_snippet: {
      name: "agent_response",
      description: "Agent's final response.",
      path: "/run/widget/agent-response.md",
      content: "Done.",
      byte_count: 4
    },
    declared_artifact_snippets: [
      {
        name: "patch_summary",
        description: "Summary of code changes.",
        path: "/run/widget/patch_summary.md",
        content: "Added widget module.",
        byte_count: 19
      }
    ],
    decision_log_entries: [
      {
        decision: "Use the existing widget module path",
        rationale: "The node contract asks for the focused widget module and no repo evidence points to a broader refactor.",
        contract_implication: "The implementation remains limited to the widget module.",
        evidence: [
          "Context manifest listed widget.ts as the relevant source file.",
          "Repository inspection found no alternate widget package."
        ],
        created_at: "2026-04-28T12:00:00.000Z",
        log_id: "log_decision_1"
      }
    ],
    execution_evidence: {
      stdout_path: "/run/widget/human-debug/harness/stdout.log",
      stderr_path: "/run/widget/human-debug/harness/stderr.log",
      excerpt: "/bin/zsh -lc 'npm test' succeeded in 1s:\nwidget tests passed\n",
      truncated: false
    },
    workspace_diff_snippet: {
      status: "captured",
      changed_file_count: 1,
      diff_path: "/run/widget/workspace-changes/diff.patch",
      status_path: "/run/widget/workspace-changes/status.txt",
      changed_files_path: "/run/widget/workspace-changes/changed-files.json",
      diff_excerpt: "diff --git a/widget.ts b/widget.ts\n+export const widget = 1;",
      diff_truncated: false
    },
    workspace_path: "/repo",
    completion_packet: {
      completion_status: "ready_for_verification",
      ready_for_verification: true,
      blocking_reasons: [],
      missing_artifacts: [],
      packet_path: "/run/widget/completion-packet.json"
    },
    attempt: {
      execution_id: "exec__implement_widget__attempt_1",
      attempt_index: 1
    },
    ...overrides
  };
}

describe("renderOutcomeVerificationPrompt", () => {
  it("frames verifier work without runtime product branding", () => {
    const prompt = renderOutcomeVerificationPrompt(buildInput());
    expect(prompt).toContain("You are an external outcome verifier.");
    expect(prompt).toContain("Judge this node's authored criteria and constraints at this stage.");
    expect(prompt).not.toContain("Agentflow");
  });

  it("renders graph and node intent including acceptance criteria and constraints", () => {
    const prompt = renderOutcomeVerificationPrompt(buildInput());
    expect(prompt).toContain("Make widgets pass acceptance.");
    expect(prompt).toContain("All widget tests pass.");
    expect(prompt).toContain("No new dependencies.");
    expect(prompt).toContain("Implement the widget module.");
    expect(prompt).toContain("Module exports `widget` and tests pass.");
    expect(prompt).toContain("Do not refactor unrelated modules.");
  });

    it("includes the agent response snippet, declared artifacts, runtime decision evidence, and workspace diff paths", () => {
        const prompt = renderOutcomeVerificationPrompt(buildInput());
        expect(prompt).toContain("Done.");
        expect(prompt).toContain("Added widget module.");
    expect(prompt).toContain("Use the existing widget module path");
    expect(prompt).toContain("The node contract asks for the focused widget module");
    expect(prompt).toContain("The implementation remains limited to the widget module.");
    expect(prompt).toContain("Context manifest listed widget.ts as the relevant source file.");
        expect(prompt).toContain("## Captured Execution Evidence");
        expect(prompt).toContain("/bin/zsh -lc 'npm test' succeeded in 1s");
        expect(prompt).not.toContain("stdout log:");
        expect(prompt).not.toContain("stderr log:");
        expect(prompt).not.toContain("/run/widget/human-debug/harness/stdout.log");
        expect(prompt).not.toContain("/run/widget/human-debug/harness/stderr.log");
	    expect(prompt).toContain("/run/widget/workspace-changes/diff.patch");
        expect(prompt).toContain("concurrent edits can overlap");
        expect(prompt).not.toContain("export const widget = 1;");
    });
    it("does not expose compiled ids or raw execution ids in the verifier prompt", () => {
        const prompt = renderOutcomeVerificationPrompt(buildInput());

        expect(prompt).toContain("Node: implement_widget");
        expect(prompt).toContain("Attempt: 1");
        expect(prompt).not.toContain("Compiled id:");
        expect(prompt).not.toContain("Execution id:");
        expect(prompt).not.toContain("root__implement_widget");
        expect(prompt).not.toContain("exec__implement_widget__attempt_1");
    });

  it("treats inlined declared artifacts as authoritative presence evidence", () => {
    const prompt = renderOutcomeVerificationPrompt(buildInput());

    expect(prompt).toContain("### Mechanical Readiness");
    expect(prompt).toContain("### Artifact Judgment");
    expect(prompt).toContain("Declared artifact snippets are authoritative for artifact presence.");
    expect(prompt).toContain("### Evidence Precedence");
    expect(prompt).toContain("Reuse captured evidence for behavior it demonstrates.");
    expect(prompt).toContain("### Blocker Standard");
    expect(prompt).toContain("Set passed=false only when there is strong, concrete, actionable blocker evidence");
  });

  it("renders completion packet facts before artifact snippets", () => {
    const prompt = renderOutcomeVerificationPrompt(
      buildInput({
        completion_packet: {
          completion_status: "incomplete",
          ready_for_verification: false,
          blocking_reasons: ["Missing expected artifact: patch_summary"],
          missing_artifacts: ["patch_summary"],
          declared_artifacts: [{
            name: "patch_summary",
            status: "missing",
            current_attempt: false
          }],
          artifact_findings: [{
            artifact: "patch_summary",
            kind: "missing",
            summary: "Missing expected artifact: patch_summary"
          }],
          packet_path: "/run/widget/completion-packet.json"
        }
      })
    );

    expect(prompt).toContain("## Completion Packet");
    expect(prompt).toContain("- Status: incomplete");
    expect(prompt).toContain("- Ready for verification: false");
    expect(prompt).toContain("- Packet: /run/widget/completion-packet.json");
    expect(prompt).toContain("- Missing expected artifact: patch_summary");
    expect(prompt).toContain("- patch_summary: missing; current_attempt=false");
    expect(prompt).toContain("- patch_summary:missing: Missing expected artifact: patch_summary");
    expect(prompt.indexOf("## Completion Packet")).toBeLessThan(prompt.indexOf("## Declared Artifacts"));
  });

  it("notes when an artifact was truncated", () => {
    const prompt = renderOutcomeVerificationPrompt(
      buildInput({
        agent_response_snippet: {
          name: "agent_response",
          description: "Agent's final response.",
          path: "/run/widget/agent-response.md",
          content: "Done. ...",
          truncated: true,
          byte_count: 1024
        }
      })
    );
    expect(prompt).toContain("(truncated)");
    expect(prompt).toContain("Read the full file from the path above before judging.");
  });
  it("renders binary artifact metadata without inlining corrupted text", () => {
    const prompt = renderOutcomeVerificationPrompt(
      buildInput({
        declared_artifact_snippets: [
          {
            name: "settings_screenshot",
            description: "Rendered settings screenshot.",
            path: "/run/widget/artifacts/screens/settings.png",
            byte_count: 33,
            content_type: "image/png",
            detected_content_type: "image/png",
            media_kind: "image",
            encoding: "binary",
            sha256: "abc123",
            preview: {
              kind: "image",
              width: 2,
              height: 3
            }
          }
        ]
      })
    );
    expect(prompt).toContain("### `settings_screenshot`");
    expect(prompt).toContain("Content type: image/png");
    expect(prompt).toContain("Media kind: image");
    expect(prompt).toContain("Encoding: binary");
    expect(prompt).toContain("SHA-256: abc123");
    expect(prompt).toContain("Preview: image; width=2; height=3");
    expect(prompt).toContain("This non-text artifact is not inlined");
    expect(prompt).not.toContain("�PNG");
  });

  it("tells verifiers to prefer the final completion packet over stale embedded check output", () => {
    const prompt = renderOutcomeVerificationPrompt(buildInput());

    expect(prompt).toContain("An earlier incomplete `af complete check` quoted in an artifact");
    expect(prompt).toContain("when the final packet is ready and has no matching finding");
  });

  it("flags missing diff capture in degraded mode", () => {
    const prompt = renderOutcomeVerificationPrompt(
      buildInput({
        workspace_diff_snippet: {
          status: "degraded",
          changed_file_count: 0,
          capture_error: "git failed"
        }
      })
    );
    expect(prompt).toContain("- Status: degraded");
    expect(prompt).toContain("Capture error: git failed");
  });

  it("notes when workspace diff is absent", () => {
    const overrides: Partial<OutcomeVerificationPromptInput> = {};
    delete (overrides as { workspace_diff_snippet?: unknown }).workspace_diff_snippet;
    const input = buildInput(overrides);
    delete (input as { workspace_diff_snippet?: unknown }).workspace_diff_snippet;
    const prompt = renderOutcomeVerificationPrompt(input);
    expect(prompt).toContain("No per-node workspace diff was captured");
  });

  it("keeps the original criteria in scope when rechecking a repair", () => {
    const input = buildInput();
    const first = renderOutcomeVerificationPrompt(input);
    const retry = renderOutcomeVerificationPrompt({
      ...input, attempt: { ...input.attempt, attempt_index: 2 },
      prior_witnesses: [{ id: "W1", criterion: input.node_goal, input: "widget()", expected: "42", observed: "0" }]
    });
    for (const prompt of [first, retry]) {
      for (const criterion of input.node_acceptance_criteria) expect(prompt).toContain(criterion);
      expect(prompt).toContain("compare it with what the consumer receives");
    }
    expect(first).not.toContain("Check any requested repair");
    expect(retry).toContain("Check any requested repair and reassess the other required outcomes");
    expect(first).not.toContain('"rechecks"');
    expect(retry).toContain('"status": "satisfied" | "out_of_scope"');
    expect(retry).toContain("If a prior case still fails, reuse its exact criterion, input, and expected result.");
  });

  it("omits absent context, decision logs and transcripts", () => {
    const input = buildInput({ decision_log_entries: [] });
    delete (input as { execution_evidence?: unknown }).execution_evidence;

    const prompt = renderOutcomeVerificationPrompt(input);

    expect(prompt).not.toContain("## Runtime Decision Evidence");
    expect(prompt).not.toContain("## Captured Execution Evidence");
    expect(prompt).not.toContain("Node context index");
    expect(renderOutcomeVerificationPrompt({
      ...input, execution_evidence: { read_error: "unreadable" }
    })).toContain("Read error: unreadable");
  });

  it("instructs the model to respond with a single fenced JSON block", () => {
    const prompt = renderOutcomeVerificationPrompt(buildInput());
    expect(prompt).toContain("Respond with exactly one fenced ```json``` block");
    expect(prompt).toContain('"passed": boolean');
    expect(prompt).toContain('"severity": "blocker" | "high" | "medium" | "low"');
  });
});

describe("truncateForPrompt", () => {
  it("returns the original when within budget", () => {
    const result = truncateForPrompt("hello", 100);
    expect(result.content).toBe("hello");
    expect(result.truncated).toBe(false);
  });

  it("truncates and appends a marker when over budget", () => {
    const long = "a".repeat(500);
    const result = truncateForPrompt(long, 100);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(100);
    expect(result.content).toContain("[truncated for verifier prompt]");
  });
});
