import { deepStrictEqual, ok } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function assertProjectReview(runRoot, state) {
  const review = state.supervisor.project_review;
  ok(review?.passed, "The runtime must accept the integrated project.");
  const { intent } = JSON.parse(await readFile(join(runRoot, "compiled_graph.json"), "utf8"));
  deepStrictEqual(Object.values(review.contract.requirements), [
    intent.goal, ...intent.acceptance_criteria, ...intent.constraints
  ]);
  deepStrictEqual(review.coverage.map(row => row.id).sort(), Object.keys(review.contract.requirements).sort());
  for (const row of review.coverage) {
    ok(review.contract.sources[row.source] && row.evidence.trim(), "Each requirement needs evidence from a selected execution.");
  }
  const ledger = JSON.parse(await readFile(join(runRoot, "delivery/evidence/validation-ledger.json"), "utf8"));
  deepStrictEqual(ledger.project_review, review);
}
