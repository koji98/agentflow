// node calendar-work.mjs /absolute/path/to/date-fns
// Uses the checkout's installed esbuild. Does not write to the checkout.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import vm from "node:vm";

const [checkout] = process.argv.slice(2);
if (process.argv.length !== 3 || !isAbsolute(checkout)) {
  throw new Error("Usage: node calendar-work.mjs /absolute/path/to/date-fns");
}
const requireFromCheckout = createRequire(join(checkout, "package.json"));
const names = ["addBusinessDays", "subBusinessDays", "differenceInBusinessDays", "eachWeekendOfInterval"];
const { buildSync } = requireFromCheckout("esbuild");
const bundle = buildSync({
  stdin: { resolveDir: checkout, contents: names.map(n => `export { ${n} } from "./src/${n}/index.ts";`).join("\n") },
  bundle: true, write: false, format: "cjs", platform: "node",
});
const module = { exports: {} };
const context = vm.createContext({ module, exports: module.exports, require: requireFromCheckout, Date });
new vm.Script(bundle.outputFiles[0].text).runInContext(context);
const invoke = new vm.Script("module.exports[helper](...args)");
function call(helper, args) {
  context.helper = helper;
  context.args = args;
  return invoke.runInContext(context, { timeout: 5000 });
}

const pad = (n, length = 2) => String(n).padStart(length, "0");
const key = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const clock = d => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
const stamp = d => `${key(d)}T${clock(d)}`;
const dayMs = 86400000;
const behavior = [];
const transitions = [];
const failures = error => ({ error: error.name, message: error.message });

for (const [zone, anchor, tag] of [
  ["America/Toronto", 29, "transition"], ["America/Toronto", 22, "ordinary-week"],
  ["UTC", 29, "utc-control"],
]) {
  process.env.TZ = zone;
  // Enumerate instants by minute and group by observed local date. All queried
  // wall clocks have zero seconds/milliseconds; tzdata is minute-aligned here.
  const center = Date.UTC(1919, 2, anchor, 12);
  const unique = new Map();
  let prevOffset;
  for (let t = center - 5 * dayMs; t <= center + 6 * dayMs; t += 60000) {
    const d = new Date(t);
    const offset = d.getTimezoneOffset();
    if (prevOffset !== undefined && prevOffset !== offset) {
      transitions.push({ zone, tag, before: stamp(new Date(t - 1)), after: stamp(d), instant: d.toISOString() });
    }
    prevOffset = offset;
    const civil = key(d);
    if (!unique.has(civil)) unique.set(civil, { civil, weekday: d.getDay(), first: d, times: new Map() });
    unique.get(civil).times.set(clock(d), d);
  }
  const days = [...unique.values()];
  const start = days.findIndex(day => day.civil === `1919-03-${anchor}`);
  const late = "23:45:00.000";
  const midnight = "00:00:00.000";
  const saturday = days[start], sunday = days[start + 1], monday = days[start + 2];
  assert.equal(saturday.weekday, 6);
  if (tag === "transition") {
    assert.equal(sunday.times.has(late), false, "missing Toronto Sunday transition");
    assert.equal(clock(monday.first), "00:30:00.000", "missing Toronto midnight transition");
  }
  function wanted(day, time) {
    return { civil: day.civil, clock: day.times.has(time) ? time : null };
  }
  function matches(d, expected) {
    return Number.isFinite(d?.getTime()) && key(d) === expected.civil && (expected.clock === null || clock(d) === expected.clock);
  }
  for (const [calendar, weekends, options] of [
    ["empty", [], [{ weekendDays: [] }]], ["default", [0, 6], []],
  ]) {
    for (const [direction, from, sign] of [["forward", start, 1], ["back", start + 2, -1]]) {
      for (const magnitude of [1, 2]) {
        let target = from, remaining = magnitude;
        while (remaining) {
          target += sign;
          if (!weekends.includes(days[target].weekday)) remaining--;
        }
        const input = days[from].times.get(late);
        const expected = wanted(days[target], late);
        for (const helper of ["addBusinessDays", "subBusinessDays"]) {
          const amount = (helper === "addBusinessDays" ? sign : -sign) * magnitude;
          let actual, pass = false;
          try {
            const value = call(helper, [new Date(+input), amount, ...options]);
            actual = stamp(value);
            pass = matches(value, expected);
          } catch (error) { actual = failures(error); }
          behavior.push({ zone, tag, calendar, helper, direction, amount, input: stamp(input), expected, actual, pass });
        }
      }
    }
  }
  for (const [fixture, low, high] of [
    ["end-at-first-instant", saturday.times.get(late), monday.first],
    ["singleton-first-instant", monday.first, monday.first],
    ["end-at-0045", sunday.times.get("12:00:00.000"), monday.times.get("00:45:00.000")],
    ["end-at-noon", saturday.times.get(late), monday.times.get("12:00:00.000")],
  ]) {
    for (const direction of (low === high ? ["forward"] : ["forward", "back"])) {
      const dates = days.filter(day => day.civil >= key(low) && day.civil <= key(high));
      if (direction === "back") dates.reverse();
      for (const [calendar, weekends, options] of [
        ["all-seven", [0, 1, 2, 3, 4, 5, 6], [{ weekendDays: [0, 1, 2, 3, 4, 5, 6] }]],
        ["default", [0, 6], []],
      ]) {
        const expected = dates.filter(day => weekends.includes(day.weekday)).map(day => wanted(day, midnight));
        const interval = direction === "back" ? { start: high, end: low } : { start: low, end: high };
        let actual, pass = false;
        try {
          const listed = call("eachWeekendOfInterval", [interval, ...options]);
          actual = Array.from(listed, stamp);
          pass = listed.length === expected.length && expected.every((v, i) => matches(listed[i], v));
        } catch (error) { actual = failures(error); }
        behavior.push({ zone, tag, calendar, helper: "eachWeekendOfInterval", direction, fixture,
          input: [stamp(interval.start), stamp(interval.end)], expected, actual, pass });
      }
    }
  }
}

// Instrument only while the candidate runs. Capture Date operations performed
// on a CountingDate as well as operations on plain Dates constructed internally.
class CountingDate extends Date {}
const cost = [];
function counters() {
  return { getTimezoneOffset: 0, getDay: 0, setDate: 0, setUTCDate: 0,
    oneDayDateSets: 0, multidayDateSets: 0, setTime: 0, offsetDates: new Set() };
}
function summarize(c) {
  const ordered = [...c.offsetDates].sort((a, b) => a - b);
  const strideCounts = {};
  for (let i = 1; i < ordered.length; i++) {
    const stride = ordered[i] - ordered[i - 1];
    strideCounts[stride] = (strideCounts[stride] || 0) + 1;
  }
  const { offsetDates, ...counts } = c;
  return { ...counts, distinctOffsetSampleDates: ordered.length, offsetSampleDaySpacings: strideCounts };
}
function instrument(helper, args) {
  const all = counters(), subclass = counters();
  const methods = ["getTimezoneOffset", "getDay", "setDate", "setUTCDate", "setTime"];
  const originals = new Map(methods.map(n => [n, Date.prototype[n]]));
  let value, err;
  try {
    for (const [name, original] of originals) {
      Date.prototype[name] = function(...args) {
        const lists = this instanceof CountingDate ? [all, subclass] : [all];
        for (const c of lists) {
          c[name]++;
          if (name === "setDate" || name === "setUTCDate") {
            const oldDay = name === "setDate" ? this.getDate() : this.getUTCDate();
            const delta = Math.abs(args[0] - oldDay);
            if (delta === 1) c.oneDayDateSets++;
            if (delta > 1) c.multidayDateSets++;
          }
          if (name === "getTimezoneOffset") {
            const ordinal = Math.floor(Date.UTC(this.getFullYear(), this.getMonth(), this.getDate()) / dayMs);
            if (Number.isFinite(ordinal)) c.offsetDates.add(ordinal);
          }
        }
        return original.apply(this, args);
      };
    }
    value = call(helper, args);
  } catch (error) { err = failures(error); }
  finally { for (const [name, original] of originals) Date.prototype[name] = original; }
  return { actual: err ?? (value instanceof Date ? stamp(value) : value), all: summarize(all), subclass: summarize(subclass) };
}
for (const zone of ["America/New_York", "UTC"]) {
  process.env.TZ = zone;
  for (const weeks of [1, 100, 10000]) {
    const start = new CountingDate(2000, 0, 3, 12); // Monday
    const end = new CountingDate(2000, 0, 3 + 7 * weeks, 12);
    assert.equal(end.getDay(), 1);
    for (const [calendar, options] of [["default", []], ["nonconsecutive", [{ weekendDays: [0, 3] }]]]) {
      for (const [helper, args, expected] of [
        ["addBusinessDays", [start, 5 * weeks], stamp(end)],
        ["differenceInBusinessDays", [end, start], 5 * weeks],
      ]) {
        const measured = instrument(helper, [...args, ...options]);
        cost.push({ zone, weeks, calendar, helper, expected, correct: measured.actual === expected, ...measured });
      }
    }
  }
}
console.log(JSON.stringify({ checkout, transitions, behavior, cost }, null, 2));
