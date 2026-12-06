import assert from 'node:assert/strict';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';

const [checkout, id] = process.argv.slice(2);
if (!checkout || !path.isAbsolute(checkout)) throw Error('Pass an absolute checkout path.');
const requireHere = createRequire(path.join(checkout, 'package.json'));

function run(cases) {
  if (id) return cases[id]();
  const results = {};
  for (const key of Object.keys(cases)) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), checkout, key], {
      cwd: checkout, env: {...process.env, TZ: 'America/New_York'}, encoding: 'utf8',
      timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
    });
    results[key] = child.status === 0;
    if (!results[key] && process.env.NEUTRAL_DEBUG) {
      process.stderr.write(key + ': ' + (child.stderr || child.error || child.signal) + '\n');
    }
  }
  const {control, ...challenge} = results;
  console.log(JSON.stringify({control, cases: challenge}));
}

function functionsFromBarrels() {
  const esbuild = requireHere('esbuild');
  const {outputFiles} = esbuild.buildSync({
    absWorkingDir: checkout, stdin: {
      contents: "import * as dates from './src/index.ts'; import * as fp from './src/fp/index.ts'; export {dates, fp};",
      resolveDir: checkout, loader: 'ts',
    }, platform: 'node', bundle: true, write: false, format: 'cjs', logLevel: 'silent',
  });
  const mod = {exports: {}};
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, requireHere);
  return mod.exports;
}

class LocalDate extends Date {}
const wall = (date) => [date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds()];
await run({
  control() {
    const {dates, fp} = functionsFromBarrels();
    const fri = new LocalDate(2024, 2, 8, 2, 36, 41, 7);
    const tue = fp.addBusinessDays(2)(fri);
    assert.equal(dates.isWeekend(fri), false);
    assert.deepEqual(wall(tue), [2024, 2, 12, 2, 36, 41, 7]);
    assert.notEqual(fri.getTimezoneOffset(), tue.getTimezoneOffset());
  },
  'date-dst-week'() {
    const {dates} = functionsFromBarrels();
    dates.setDefaultOptions({weekendDays:[3, 0, 4, 3]});
    const start = new LocalDate(2024, 2, 7, 2, 36, 41, 7);
    const end = dates.addBusinessDays(start, 4);
    assert.ok(end instanceof LocalDate);
    assert.deepEqual(wall(end), [2024, 2, 12, 2, 36, 41, 7]);
    assert.equal(dates.differenceInBusinessDays(end, start), 3);
    assert.equal(dates.differenceInBusinessDays(start, end), -4);
  },
  'date-fp-reversed'() {
    const {dates, fp} = functionsFromBarrels();
    dates.setDefaultOptions({weekendDays:[2]});
    const start = new LocalDate(2024, 0, 5, 5);
    const end = new LocalDate(2024, 0, 1, 22);
    const datesOff = fp.eachWeekendOfIntervalWithOptions({weekendDays:[5,1,5]})({start, end});
    assert.deepEqual(datesOff.map(wall), [[2024,0,5,0,0,0,0],[2024,0,1,0,0,0,0]]);
    assert.ok(datesOff.every(date => date instanceof LocalDate));
    assert.equal(dates.isWeekend(new LocalDate(2024,0,2)), true);
    assert.equal(dates.isWeekend(start), false);
  },
});
