// node cross-realm-witness.mjs /absolute/path/to/date-fns
// JSON stdout. Build the checkout's sources in memory using its installed esbuild.
import { isAbsolute, join } from "node:path";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";

const [checkout] = process.argv.slice(2);
if (process.argv.length !== 3 || !isAbsolute(checkout)) {
  throw new Error("Usage: node cross-realm-witness.mjs /absolute/path/to/date-fns");
}
process.env.TZ = "UTC";
const requireFromCheckout = createRequire(join(checkout, "package.json"));
const { buildSync } = requireFromCheckout("esbuild");
const names = ["isDate", "toDate", "constructFrom", "addBusinessDays", "subBusinessDays"];
const bundle = buildSync({
  stdin: {
    resolveDir: checkout,
    contents: names.map(name => `export { ${name} } from "./src/${name}/index.ts";`).join("\n"),
  },
  platform: "node",
  format: "cjs",
  bundle: true,
  write: false,
});
const module = { exports: {} };
// Run the functions in this process's realm. Only the foreign input originates in a VM.
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  module, module.exports, requireFromCheckout,
);
const api = module.exports;
class CustomDate extends Date {}
const samples = [
  ["same-realm-native", new Date(2024, 0, 1, 12)],
  ["same-realm-subclass", new CustomDate(2024, 0, 1, 12)],
  ["foreign-native", runInNewContext("new Date(2024,0,1,12)")],
  ["foreign-subclass", runInNewContext("new (class CustomDate extends Date {})(2024,0,1,12)")],
];
const allSeven = { weekendDays: [0, 1, 2, 3, 4, 5, 6] };
const cases = [];
const inputs = [];
function compare(row, expected, actual) {
  cases.push({ ...row, expected, actual, pass: isDeepStrictEqual(expected, actual) });
}
function timestamp(value) {
  // getTime checks the internal Date slot across realms. instanceof Date would
  // incorrectly reject a correct foreign-realm result, including a clone.
  const time = Date.prototype.getTime.call(value);
  return Number.isNaN(time) ? "Invalid Date" : new Date(time).toISOString();
}
function dateCase(row, args, expectedTime) {
  const [input] = args;
  const before = timestamp(input);
  const expected = { sameConstructor: true, value: expectedTime, fresh: true, inputUnchanged: true };
  let actual;
  try {
    const result = api[row.helper](...args);
    actual = {
      sameConstructor: result.constructor === input.constructor,
      value: timestamp(result),
      fresh: result !== input,
      inputUnchanged: timestamp(input) === before,
    };
  } catch (error) {
    actual = { error: error.name, message: error.message };
  }
  compare(row, expected, actual);
}
const monday = "2024-01-01T12:00:00.000Z";
const tuesday = "2024-01-02T12:00:00.000Z";
const friday = "2023-12-29T12:00:00.000Z";
for (const [sample, input] of samples) {
  inputs.push({ sample, hostInstanceOfDate: input instanceof Date, value: timestamp(input) });
  compare({ sample, helper: "isDate", scenario: "existing-recognition" }, true, api.isDate(input));
  dateCase({ sample, helper: "toDate", scenario: "existing-clone" }, [input], monday);
  dateCase({ sample, helper: "constructFrom", scenario: "existing-invalid-construction" }, [input, NaN], "Invalid Date");
  for (const helper of ["addBusinessDays", "subBusinessDays"]) {
    dateCase({ sample, helper, scenario: "existing-shift", amount: 1 },
      [input, 1], helper === "addBusinessDays" ? tuesday : friday);
    dateCase({ sample, helper, scenario: "existing-zero", amount: 0 }, [input, 0], monday);
    dateCase({ sample, helper, scenario: "existing-invalid-amount" }, [input, NaN], "Invalid Date");
    dateCase({ sample, helper, scenario: "existing-invalid-input" }, [new input.constructor(NaN), 1], "Invalid Date");
    for (const amount of [-1, 0, 1]) {
      dateCase({ sample, helper, scenario: "all-seven", amount },
        [input, amount, allSeven], amount === 0 ? monday : "Invalid Date");
    }
  }
}
console.log(JSON.stringify({ checkout, zone: process.env.TZ, inputs, total: cases.length,
  passed: cases.filter(row => row.pass).length, cases }, null, 2));
