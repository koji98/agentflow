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

import fs from 'node:fs';
import os from 'node:os';
const fc = (file, id, hits) => ({
  path: file, statementMap:{[id]:{start:{line:7,column:1},end:{line:7,column:6}}},
  fnMap:{}, branchMap:{}, s:{[id]:hits}, f:{}, b:{},
});
const coverageLib = () => requireHere('./packages/istanbul-lib-coverage');
function report(map, rules, kinds) {
  const lib = requireHere('./packages/istanbul-lib-report');
  const reports = requireHere('./packages/istanbul-reports');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'neutral-coverage-'));
  try {
    const context = lib.createContext({coverageMap:map, dir, ...(rules && {pathMappings:rules})});
    return kinds.map(kind => {
      reports.create(kind, {file:kind+'.json'}).execute(context);
      return JSON.parse(fs.readFileSync(path.join(dir,kind+'.json'),'utf8'));
    });
  } finally { fs.rmSync(dir, {force:true,recursive:true}); }
}
await run({
  control() {
    const file='/standard/a.js', lib=coverageLib();
    const map=lib.createCoverageMap({[file]:fc(file,2,1)});
    map.addFileCoverage(fc(file,8,3));
    const [json]=report(map, undefined, ['json']);
    assert.deepEqual(Object.keys(json), [file]);
    assert.deepEqual(Object.values(json[file].s), [4]);
    assert.equal(map.getCoverageSummary().statements.total,1);
  },
  'coverage-unc-collision'() {
    const file='//SERVER/Share/../../Build/src/Keep.JS', target='/logical/Keep.JS';
    const map=coverageLib().createCoverageMap({[file]:fc(file,2,1),[target]:fc(target,8,3)});
    const result=map.remapPaths([
      {from:'//server/share/build',to:'/broad'},
      {from:'\\\\SERVER\\share\\BUILD\\.\\src',to:'/logical'},
      {from:'//server/share/build/src/',to:'/later'},
    ]);
    assert.deepEqual(result.files(),[target]);
    const out=result.fileCoverageFor(target);
    assert.equal(out.path,target);
    assert.deepEqual(Object.values(out.s),[4]);
    assert.equal(result.getCoverageSummary().statements.total,1);
    const original = map.fileCoverageFor(file).statementMap[2];
    const originalTarget = map.fileCoverageFor(target).statementMap[8];
    const site=Object.values(out.statementMap)[0];
    original.start.line=99;
    originalTarget.start.line=88;
    assert.equal(site.start.line,7);
    site.end.column=123;
    assert.equal(original.end.column,6);
    assert.equal(originalTarget.end.column,6);
  },
  'coverage-context-backslash'() {
    const one='/wk/repo/dirs\\m.js', two='/wk/repo/dirs/m.js';
    const outOne='/logical/dirs\\m.js', outTwo='/logical/dirs/m.js';
    const map=coverageLib().createCoverageMap({[one]:fc(one,1,0), [two]:fc(two,1,5)});
    const [json,summary]=report(map,[{from:'/wk/repo',to:'/logical'}],['json','json-summary']);
    assert.deepEqual(Object.keys(json).sort(), [outOne,outTwo].sort());
    assert.deepEqual(Object.keys(summary).sort(), [outOne,outTwo,'total'].sort());
    for (const [key,hits] of [[outOne,0],[outTwo,5]]) {
      assert.equal(json[key].path,key);
      assert.deepEqual(Object.values(json[key].s),[hits]);
      assert.equal(summary[key].statements.covered,Number(hits>0));
    }
    assert.equal(summary.total.statements.total,2);
    assert.equal(summary.total.statements.covered,1);
    assert.deepEqual(map.files().sort(),[one,two].sort());
  },
});
