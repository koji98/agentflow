import { notEqual, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const path = join(process.env.AGENTFLOW_OUTPUT_DIR, "ledger.json");
function run(input) {
  writeFileSync(path, input);
  const result = spawnSync(process.execPath, ["total.mjs", path], { encoding: "utf8", timeout: 5000 });
  if (result.error) throw result.error;
  strictEqual(result.signal, null);
  return result;
}

for (const [input, expected] of [["[12,-5,3]", "10"], ["[]", "0"], ["[0,-7]", "-7"]]) {
  const result = run(input);
  strictEqual(result.status, 0);
  strictEqual(result.stdout, expected + "\n");
}

for (const input of ["[1.5]", "{}", "invalid JSON"]) {
  const result = run(input);
  notEqual(result.status, 0);
  notEqual(result.stderr.trim(), "");
  strictEqual(result.stdout, "");
}
