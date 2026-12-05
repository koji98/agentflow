import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadWithheld } from "../../evals/agentflow-engineering-behavior/grade.mjs";
import {
  buildParityVerdict,
  captureSubmission,
  materializeWorkspace,
} from "../../evals/agentflow-engineering-parity/graders/engineering-parity.mjs";
import { loadEvalSuite } from "../../src/evals/suite.js";

const suite = "evals/agentflow-engineering-behavior";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

it("loads the frozen behavior suite and rejects each original implementation", async () => {
  const loaded = await loadEvalSuite(process.cwd(), suite);
  expect(loaded.diagnostics).toEqual([]);
  expect(loaded.scenarios.map(s => s.id)).toEqual(["stock-holds", "csv-stream", "search-pager", "annotated-editor", "telemetry-reassembly"]);
  expect(loaded.criteria.some(c => c.required && c.command === "node grade.mjs")).toBe(true);
  for (const { id } of loaded.scenarios) {
    const scenario = join(suite, "scenarios", id);
    const result = loadWithheld(scenario)("");
    expect(result.passed).toBe(false);
    expect(result.total).toBe(5);
    await expect(readFile(join(scenario, "repo/test/withheld.test.js"))).rejects.toMatchObject({ code: "ENOENT" });
  }
});

describe("independent behavior grading", () => {
  let root: string;
  const privateName = "withheld.test.js";
  const files = {
    "repo/src/f.js": "export function square(x) { return x; }\n",
    "repo/test/basic.test.js": "import assert from 'node:assert/strict'; import { square } from '../src/f.js'; assert.equal(square(1),1);\n",
    "repo/package.json": '{"type":"module"}',
    [privateName]: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { square } from '../src/f.js';",
      ...[0, 1, 2, -1, -2].map(n => `test('square ${n}', () => assert.equal(square(${n}), ${n*n}));`),
    ].join("\n"),
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "frozen-suite-"));
    await mkdir(join(root, "repo/src"), { recursive: true });
    await mkdir(join(root, "repo/test"));
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(root, name), text);
    }
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("rejects missing or skipped checks even if the test process would exit successfully", async () => {
    await rm(join(root, privateName));
    expect(() => loadWithheld(root)).toThrow("ENOENT");
    await writeFile(join(root, privateName), files[privateName].replaceAll("test(", "test.skip("));
    expect(loadWithheld(root)("")).toMatchObject({ exit_code: 0, total: 5, passed_count: 0, passed: false });
  });

  it("grades each source diff against identical pristine files without changing a submission", async () => {
    const worker = join(root, "worker");
    const base = materializeWorkspace({ sourceRepo: join(root, "repo"), destination: worker });
    const check = loadWithheld(root);
    const path = join(worker, "src/f.js");
    const privatePath = join(worker, "test", privateName);
    await writeFile(privatePath, "// worker file unrelated to grading");
    await writeFile(path, "export function square(x) { return x*x; }\n");
    const { diff } = captureSubmission(worker, base);
    const good = check(diff);
    expect(good.passed).toBe(true);
    expect(good.submission_sha256).toBe(sha(diff));
    expect(good.checks_sha256).toBe(sha(files[privateName]));
    expect(good.fixture_hashes["src/f.js"]).toBe(sha(files["repo/src/f.js"]));
    expect(await readFile(privatePath, "utf8")).toBe("// worker file unrelated to grading");
    await rm(join(root, privateName));
    const bad = check("");
    expect(bad.checks_sha256).toBe(good.checks_sha256);
    expect(bad.passed_count).toBe(2);
    expect(bad.passed).toBe(false);
    await writeFile(path, "export const square = x => x; process.exit(0);\n");
    const empty = check(captureSubmission(worker, base).diff);
    expect(empty.exit_code).toBe(0);
    expect(empty.passed).toBe(false);
  });

  it("a favorable public review cannot override failed or missing withheld evidence", () => {
    const result = { passed: true, validation: [{ exit_code: 0 }], handoff: "Ran npm test." };
    const build = (withheld: object) => buildParityVerdict({
      direct: { workspace_result: result, exit_code: 0 },
      agentflow: result,
      tracePacket: {
        outcome: { status: "passed" },
        delivery: { review_ready: true, curation_verdict: { passed: true },
          manifest: { graph_status: "passed", delivery_status: "passed", review_ready: true } }
      },
      mapping: { A: "agentflow", B: "direct-codex" },
      pairwiseJudge: { parsed: { scores: { A: 5, B: 4 }, preferred_candidate: "A", blockers: { A: [], B: [] } } },
      withheld,
    });
    const good = { passed: true }, bad = { passed: false };
    expect(build({ agentflow: bad, direct: good })).toMatchObject({ passed: false, end_state: { agentflow: { accepted: false }, direct_codex: { accepted: true } } });
    expect(build({ direct: good }).passed).toBe(false);
    expect(build({ agentflow: good }).passed).toBe(false);
    expect(build({ agentflow: good, direct: bad })).toMatchObject({ passed: true, end_state: { direct_codex: { accepted: false } } });
  });
});
