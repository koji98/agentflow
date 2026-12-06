// node semantics-witness.mjs /absolute/path/to/date-fns
// Requires the checkout's development dependencies. All compilation is in memory.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { isDeepStrictEqual } from "node:util";

const [checkout] = process.argv.slice(2);
if (process.argv.length !== 3 || !path.isAbsolute(checkout)) {
  throw new Error("Usage: node semantics-witness.mjs /absolute/path/to/date-fns");
}
const requireFromCheckout = createRequire(path.join(checkout, "package.json"));
const { buildSync } = requireFromCheckout("esbuild");
const helpers = ["addBusinessDays", "subBusinessDays", "differenceInBusinessDays"];
const bundle = buildSync({
  stdin: {
    contents: helpers.map(name => `export { ${name} } from "./src/${name}/index.ts";`).join("\n"),
    resolveDir: checkout,
  },
  write: false,
  bundle: true,
  format: "cjs",
  platform: "node",
});
const module = { exports: {} };
// Use the same native Date throughout, including instances passed into the bundle.
const context = vm.createContext({ module, exports: module.exports, Date, require: requireFromCheckout });
new vm.Script(bundle.outputFiles[0].text).runInContext(context);
const invoke = new vm.Script("module.exports[helper](...args)");
const timeoutMs = 750;
const cases = [];
let observedDays;
function observe(family, name, helper, args, expected, serialize = value => value) {
  context.helper = helper;
  context.args = args;
  let actual;
  try {
    actual = serialize(invoke.runInContext(context, { timeout: timeoutMs }));
  } catch (error) {
    actual = error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ? { timeoutMs } : { error: error.name, message: error.message };
  }
  cases.push({ family, name, helper, expected, actual, pass: isDeepStrictEqual(expected, actual) });
}

const two = n => String(n).padStart(2, "0");
function civilDate(date) {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
function stamp(date) {
  if (!(date instanceof Date) || !Number.isFinite(+date)) return "Invalid Date";
  return `${civilDate(date)}T${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, "0")}`;
}
// Independently enumerate representable local noons by stepping through real UTC
// instants. A civil date that never occurred has no matching noon. Both test zones
// have whole-hour offsets throughout these periods. Never step with setDate().
function noons(year, month, day) {
  const result = [];
  const center = Date.UTC(year, month - 1, day);
  const hour = 3_600_000;
  for (let t = center - 12 * 24 * hour; t <= center + 12 * 24 * hour; t += hour) {
    const date = new Date(t);
    if (date.getHours() === 12) result.push(date);
  }
  return result;
}
function difference(days, start, stop, weekends) {
  const sign = Math.sign(stop - start);
  let result = 0;
  for (let i = start; i !== stop; i += sign) {
    if (!weekends.includes(days[i].getDay())) result += sign;
  }
  return result;
}
function shift(days, start, delta, weekends) {
  const sign = Math.sign(delta);
  let remaining = Math.abs(delta);
  let i = start;
  while (remaining) {
    i += sign;
    assert.ok(days[i], "oracle range too short");
    if (!weekends.includes(days[i].getDay())) remaining--;
  }
  return days[i];
}
for (const [zone, start, end, label] of [
  ["Pacific/Apia", "2011-12-29", "2012-01-02", "apia-skip"],
  ["Pacific/Apia", "2012-01-05", "2012-01-09", "apia-ordinary"],
  ["UTC", "2011-12-29", "2012-01-02", "utc-control"],
]) {
  process.env.TZ = zone;
  const days = noons(...start.split("-").map(Number));
  const startIndex = days.findIndex(day => civilDate(day) === start);
  const endIndex = days.findIndex(day => civilDate(day) === end);
  assert.ok(startIndex >= 0 && endIndex > startIndex, "missing control endpoints");
  if (label === "apia-skip") {
    observedDays = days.slice(startIndex, endIndex + 1).map(civilDate);
    assert.deepEqual(observedDays, ["2011-12-29", "2011-12-31", "2012-01-01", "2012-01-02"],
      "runtime timezone data does not exhibit the expected Apia transition");
  }
  for (const [calendar, options] of [
    ["default", undefined],
    ["nonconsecutive", { weekendDays: [0, 3] }],
  ]) {
    const weekends = options?.weekendDays ?? [0, 6];
    const args = options ? [options] : [];
    const name = `${label}/${calendar}`;
    for (const [helper, amount, from, delta] of [
      ["addBusinessDays", 1, startIndex, 1],
      ["subBusinessDays", -1, startIndex, 1],
      ["addBusinessDays", -1, endIndex, -1],
      ["subBusinessDays", 1, endIndex, -1],
    ]) {
      observe(label, `${name}/amount=${amount}`, helper, [new Date(days[from]), amount, ...args],
        stamp(shift(days, from, delta, weekends)), stamp);
    }
    for (const [from, to] of [[startIndex, endIndex], [endIndex, startIndex]]) {
      observe(label, `${name}/${from < to ? "forward" : "reverse"}`, "differenceInBusinessDays",
        [new Date(days[to]), new Date(days[from]), ...args], difference(days, from, to, weekends));
    }
  }
}

process.env.TZ = "UTC";
class TaggedDate extends Date {}
const allDays = { weekendDays: [0, 1, 2, 3, 4, 5, 6] };
function dateFacts(value, input) {
  return {
    isDate: value instanceof Date,
    samePrototype: Object.getPrototypeOf(value) === Object.getPrototypeOf(input),
    clone: value !== input,
    localTime: stamp(value),
  };
}
for (const DateType of [Date, TaggedDate]) {
  for (const helper of ["addBusinessDays", "subBusinessDays"]) {
    for (const amount of [-1, 0, 1]) {
      const input = new DateType(Date.UTC(2012, 0, 2, 12));
      const expected = { isDate: true, samePrototype: true, clone: true,
        localTime: amount === 0 ? stamp(input) : "Invalid Date" };
      observe("all-seven", `${DateType.name}/amount=${amount}`, helper, [input, amount, allDays],
        expected, value => dateFacts(value, input));
    }
    // Existing invalid-amount path provides a seed control for preserving the extension.
    const input = new DateType(Date.UTC(2012, 0, 2, 12));
    observe("invalid-amount-control", DateType.name, helper, [input, NaN],
      { isDate: true, samePrototype: true, clone: true, localTime: "Invalid Date" },
      value => dateFacts(value, input));
  }
}

console.log(JSON.stringify({ checkout, timeoutMs, observedApiaNoons: observedDays,
  passed: cases.filter(c => c.pass).length, total: cases.length, cases }, null, 2));
