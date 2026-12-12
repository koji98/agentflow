import { describe, expect, it } from "vitest";

import { parseOutcomeVerificationResponse } from "../../../src/runtime/verification/parser.js";

const criterion = "Negative inputs return zero.";
const witness = { criterion, input: "f(-2)", expected: "0", observed: "-1" };
const requirements = new Set([criterion]);
const parse = (raw: string) => parseOutcomeVerificationResponse(raw, requirements);

const passingFenced = "```json\n{\"passed\":true,\"summary\":\"Looks correct.\",\"findings\":[]}\n```";
const failingFenced = "```json\n" + JSON.stringify({
  passed: false,
  summary: "Function returns wrong value for negative inputs.",
  findings: [
    {
      severity: "blocker",
      category: "incorrect_output",
      witness,
      evidence: "agent-response.md says positive but code returns -1.",
      recommendation: "Return 0 for negative inputs."
    }
  ]
}) + "\n```";

describe("parseOutcomeVerificationResponse", () => {
  it("requires each approved project obligation exactly once with an existing source on a pass", () => {
    const contract = { requirements: { goal: "Fix the total", acceptance_1: criterion }, sources: { S1: "worker" }, repair_targets: [] };
    const row = { id: "goal", source: "S1", evidence: "Observed the signed total at the CLI." };
    const second = { ...row, id: "acceptance_1" };
    const verify = (coverage: unknown) => parseOutcomeVerificationResponse(
      JSON.stringify({ passed: true, summary: "OK", findings: [], coverage }), requirements, [], contract
    );
    for (const invalid of [undefined, [], [row], [row, row], [row, second, second], [row, { ...second, source: "S2" }],
      [row, { ...second, id: "invented" }], [row, { ...second, evidence: " " }]]) {
      expect(verify(invalid).ok).toBe(false);
    }
    expect(verify([second, row])).toMatchObject({ ok: true, data: { coverage: [second, row] } });
    expect(parseOutcomeVerificationResponse(failingFenced, requirements, [], contract).ok).toBe(true);
  });

  it("parses a strict fenced JSON pass response", () => {
    const result = parse(passingFenced);
    if (!result.ok) {
      throw new Error(`Expected ok, got error: ${result.error}`);
    }
    expect(result.mode).toBe("ok");
    expect(result.data.passed).toBe(true);
    expect(result.data.findings).toEqual([]);
    expect(result.data.summary).toBe("Looks correct.");
  });

  it("parses a fenced JSON failure with blocker findings", () => {
    const result = parse(failingFenced);
    if (!result.ok) {
      throw new Error(`Expected ok, got error: ${result.error}`);
    }
    expect(result.data.passed).toBe(false);
    expect(result.data.findings).toHaveLength(1);
    expect(result.data.blockers).toHaveLength(1);
    expect(result.data.findings[0]?.category).toBe("incorrect_output");
  });

  it("recovers when the model omits the fence but emits a top-level JSON object", () => {
    const raw = JSON.stringify({
      passed: true,
      summary: "Recovered",
      findings: [
        {
          severity: "high",
          category: "missing_test",
          evidence: "no tests added",
          recommendation: "add a regression test"
        }
      ]
    });
    const result = parse(raw);
    if (!result.ok) {
      throw new Error(`Expected ok, got error: ${result.error}`);
    }
    expect(result.mode).toBe("recovered");
    expect(result.data.passed).toBe(true);
    expect(result.data.findings[0]?.severity).toBe("high");
  });

  it("rejects prose-only responses", () => {
    const result = parse("Looks good to me.");
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected failure");
    }
    expect(result.error).toContain("did not contain a JSON object");
  });

  it("rejects payload missing passed boolean", () => {
    const raw = "```json\n{\"summary\":\"x\",\"findings\":[]}\n```";
    const result = parse(raw);
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected failure");
    }
    expect(result.error).toContain("passed");
  });

  it("rejects findings missing required fields", () => {
    const raw = "```json\n" + JSON.stringify({
      passed: false,
      summary: "bad",
      findings: [{ severity: "blocker" }]
    }) + "\n```";
    const result = parse(raw);
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected failure");
    }
    expect(result.error).toContain("findings[0]");
  });

  it("rejects findings with unknown severity", () => {
    const raw = "```json\n" + JSON.stringify({
      passed: false,
      summary: "bad",
      findings: [{
        severity: "critical",
        category: "x",
        evidence: "y",
        recommendation: "z"
      }]
    }) + "\n```";
    const result = parse(raw);
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected failure");
    }
    expect(result.error).toContain("severity");
  });

  it("rejects passed=true with a blocker finding", () => {
    const raw = "```json\n" + JSON.stringify({
      passed: true,
      summary: "ok?",
      findings: [{
        severity: "blocker",
        category: "x",
        evidence: "y",
        recommendation: "z"
      }]
    }) + "\n```";
    const result = parse(raw);
    expect(result.ok).toBe(false);
  });

  it("ignores commentary outside the fence", () => {
    const raw = `Here is my verdict.\n${passingFenced}\nThanks.`;
    const result = parse(raw);
    expect(result.ok).toBe(true);
  });
});

describe("original failure witnesses", () => {
  const original = { ...witness, id: "W1", input: "--from --help" };
  const check = { id: "W1", input: original.input, status: "satisfied", observed: "literal selected", evidence: "cli.test.ts case 9" };
  const retry = (rechecks: unknown) => parseOutcomeVerificationResponse(
    JSON.stringify({ passed: true, summary: "Repair tested.", findings: [], rechecks }), requirements, [original]
  );
  const blocker = { severity: "blocker", category: "incorrect_output", evidence: "f(-2) returned -1.",
    recommendation: "Return zero for negative inputs.", witness };
  const rejection = { passed: false, summary: "Negative input still fails.", findings: [blocker] };

  it("records rejection findings independently of any reported rechecks", () => {
    const second = { ...original, id: "W2", input: String.raw`foo\bar` };
    const mistyped = { ...check, id: second.id, input: String.raw`foo\\bar` };
    for (const rechecks of [[check], [check, mistyped], [check, check], { W1: check }]) {
      const raw = ["```json", JSON.stringify({ ...rejection, rechecks }), "```"].join("\n");
      expect(parseOutcomeVerificationResponse(raw, requirements, [original, second])).toEqual({
        ok: true, mode: "ok", data: { ...rejection, blockers: [blocker] }
      });
    }
  });

  it("retains a blocker when an advisory finding includes an extraneous witness", () => {
    const advisory = { severity: "low", category: "missing_test", evidence: "The zero case lacks a test.",
      recommendation: "Add a zero-input test." };
    for (const extra of [witness, { input: "f(0)" }]) {
      const raw = JSON.stringify({ ...rejection, findings: [blocker, { ...advisory, witness: extra }] });
      const result = parse(raw);
      if (!result.ok) throw new Error(result.error);
      expect(result.data).toEqual({ ...rejection, blockers: [blocker], findings: [blocker, advisory] });
    }
  });

  it("requires a consistent verdict and valid findings even when rechecks are malformed", () => {
    for (const verdict of [
      { ...rejection, findings: [] }, { ...rejection, findings: [blocker, { ...blocker, evidence: "" }] },
      { ...rejection, findings: [{ ...blocker, witness: { ...witness, criterion: "New rule." } }] },
      { ...rejection, passed: true }
    ]) {
      const raw = JSON.stringify({ ...verdict, rechecks: "invalid" });
      expect(parseOutcomeVerificationResponse(raw, requirements, [original]).ok).toBe(false);
    }
  });

  it("requires a concrete blocker tied to an existing requirement", () => {
    for (const bad of [undefined, { ...witness, criterion: "A newly suggested improvement." }, { ...witness, observed: "" }]) {
      expect(parse(JSON.stringify({ passed: false, summary: "Rejected", findings: [{
        severity: "blocker", category: "incorrect_output", evidence: "probe", recommendation: "repair", witness: bad
      }] })).ok).toBe(false);
    }
    expect(parse(JSON.stringify({ passed: false, summary: "Rejected", findings: [] })).ok).toBe(false);
  });

  it("preserves literal delimiters and whitespace inside an exact input", () => {
    const input = "  \n```csv\n0,0\n```  ";
    const verdict = { passed: true, summary: "Whitespace preserved.", findings: [], rechecks: [{ ...check, input }] };
    const raw = ["```json", JSON.stringify(verdict, null, 2), "```"].join("\r\n");
    expect(parseOutcomeVerificationResponse(raw, requirements, [{ ...original, input }]))
      .toMatchObject({ ok: true, data: { rechecks: [{ input }] } });
  });

  it("rejects a missing, duplicated, substituted or unsupported recheck", () => {
    for (const invalid of [undefined, [check, check], [{ ...check, id: "W2" }], [{ ...check, status: "still_failing" }],
      [{ ...check, input: "--from=--help" }], [{ ...check, input: original.input + " " }], [{ ...check, evidence: " " }]]) {
      expect(retry(invalid).ok).toBe(false);
    }
  });

  it("rejects a passing recheck when there are no outstanding witnesses", () => {
    const verdict = { passed: true, summary: "Verified.", findings: [] };
    expect(parse(JSON.stringify({ ...verdict, rechecks: [check] })).ok).toBe(false);
  });

  it("persists an exact recheck or a sourced correction of an invalid expectation", () => {
    expect(retry([check])).toMatchObject({ ok: true, data: { rechecks: [check] } });
    const correction = { ...check, status: "out_of_scope", observed: "literal rejected", evidence: "The public grammar in api.md:19 excludes option-like literals." };
    expect(retry([correction])).toMatchObject({ ok: true, data: { rechecks: [correction] } });
  });
});
