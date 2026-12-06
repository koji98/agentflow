import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.argv[2]);
const require = createRequire(path.join(root, 'package.json'));
const here = path.dirname(fileURLToPath(import.meta.url));
const checks = [];
function check(id, run) {
    try {
        run();
        checks.push({id, passed: true});
    } catch (err) {
        checks.push({id, passed: false, detail: String(err.message).slice(0,1000)});
    }
}
function packages() {
    return {
        coverage: require('./packages/istanbul-lib-coverage'),
        reporting: require('./packages/istanbul-lib-report'),
        reports: require('./packages/istanbul-reports'),
    };
}
const clean = obj => JSON.parse(JSON.stringify(obj));
const loc = line => ({start: {line, column: 1}, end: {line, column: 6}});
function record(file, n = 0, shift = 0) {
    const s1 = String(shift), s2 = String(shift + 1);
    return {
        path: file,
        statementMap: {[s1]: loc(3), [s2]: loc(8)},
        fnMap: {[s1]: {name: 'visit', decl: loc(2), loc: loc(2), line: 2}},
        branchMap: {[s1]: {type: 'if', line: 5, loc: loc(5), locations: [loc(5), loc(6)]}},
        s: {[s1]: n, [s2]: n + 1},
        f: {[s1]: n + 1}, b: {[s1]: [n,n + 1]}, bT: {[s1]: [n + 1,n]},
    };
}
function map(...records) {
    return packages().coverage.createCoverageMap(Object.fromEntries(records.map(item => [item.path,item])));
}
function pathCase(file, rules, expected) {
    const src = map(record(file));
    const result = src.remapPaths(rules);
    assert.deepEqual(result.files(), [expected], file);
    assert.equal(result.fileCoverageFor(expected).path, expected, file);
    assert.equal(src.fileCoverageFor(file).path, file);
}
const rule = (from,to) => ({from,to});
check('posix-specificity-ties-and-one-pass', () => {
    const rules = [
        rule('/opt/worker','/fallback'), rule('/opt/worker/src/./','/other/../project'),
        rule('/opt//worker/src','/loser'), rule('/project','/cannot-cascade')
    ];
    for (const [file,want] of [
        ['/opt/worker/tmp/../src/A.js','/project/A.js'],
        ['/opt/worker/src','/project'],
        ['/opt/worker/src2/A.js','/fallback/src2/A.js'],
        ['/opt/worker2/./A.js','/opt/worker2/./A.js'],
        ['/opt/WORKER/src/A.js','/opt/WORKER/src/A.js'],
        ['/opt/worker/src/a\\b.js','/project/a\\b.js']
    ]) pathCase(file,rules,want);
});
check('drive-paths-independent-of-host', () => {
    const rules = [rule('D:\\','/disk'),rule('d:/ci/work','/repo'),rule('D:\\CI\\work\\src','/source')];
    for (const [file,want] of [
        ['D:\\cI/work\\pkg/../src\\AbC.ts','/source/AbC.ts'],
        ['D:/../../CI/work/Other.Ts','/repo/Other.Ts'],
        ['D:\\ci\\worker\\ABC.ts','/disk/ci/worker/ABC.ts'],
        ['e:/ci/work//A','e:/ci/work//A']
    ]) pathCase(file,rules,want);
});
check('unc-share-root-and-boundaries', () => {
    const rules = [rule('\\\\Build\\Data','/share'), rule('//BUILD/data/ci','/project')];
    for (const [file,want] of [
        ['\\\\build\\DATA\\..\\..\\Ci\\pkg\\A.ts','/project/pkg/A.ts'],
        ['//build/data/ci2//A.ts','/share/ci2/A.ts'],
        ['//Build/Data/CI','/project'],
        ['\\\\other\\Data\\CI\\a.ts','\\\\other\\Data\\CI\\a.ts'],
        ['//Build/Data2/CI/a.ts','//Build/Data2/CI/a.ts']
    ]) pathCase(file,rules,want);
});
check('rule-validation-on-empty-input', () => {
    for(const rules of [
        undefined,null,{},'mappings',[null],[{}],[rule('x','/out')],[rule('/x','relative')],
        [rule('C:relative','/out')],[rule('\\\\server','/out')],[rule('//server','/out')],
        [rule('/x','C:\\out')],[rule('/x','//server/share')],[rule('/x',2)],[rule('','/out')],
        [rule('/x','/out'),rule('relative','/other')]
    ]) assert.throws(() => map().remapPaths(rules),'accepted '+JSON.stringify(rules));
    assert.deepEqual(map().remapPaths([]).files(),[]);
});
const canonical = '/project/src/calc.js';
const aliases = [ '/ci/alpha/src/calc.js','C:\\work\\src\\calc.js',canonical ];
const routes = [rule('/ci/alpha','/project'),rule('c:/WORK','/project')];
function mixed() {
    return map(...aliases.map((p,i) => record(p,i,i*17)));
}
function verifyHits(fc) {
    assert.deepEqual(clean(fc.getLineCoverage()),{3:3,8:6});
    assert.deepEqual(Object.values(fc.f),[6]);
    assert.deepEqual(Object.values(fc.b),[[3,6]]);
    assert.deepEqual(Object.values(fc.bT),[[6,3]]);
    assert.equal(fc.toSummary().statements.total,2);
}
check('coalesced-coverage-by-location', () => {
    const result = mixed().remapPaths(routes);
    assert.deepEqual(result.files(),[canonical]);
    verifyHits(result.fileCoverageFor(canonical));
    assert.equal(result.getCoverageSummary().functions.total,1);
});
check('independent-nested-state', () => {
    for (const [file,rules,key] of [
        ['/original/a',[], '/original/a'],
        ['/no/match',[rule('/else','/project')],'/no/match'],
        ['/old/pkg/a',[rule('/old','/new')],'/new/pkg/a']
    ]) {
        const src = map(record(file));
        const input = src.fileCoverageFor(file);
        const a = src.remapPaths(rules).fileCoverageFor(key);
        const b = src.remapPaths(rules).fileCoverageFor(key);
        const original = clean(input), logical = {...original,path:key};
        assert.deepEqual(clean(a),logical);
        a.statementMap[0].start.column = 124;
        a.branchMap[0].locations[1].end.column = 128;
        a.bT[0][1] = 130;
        assert.deepEqual(clean(input),original);
        input.fnMap[0].decl.start.column = 132;
        input.s[0] = 53;
        assert.deepEqual(clean(b),logical);
    }
    const source = mixed(), snapshot = clean(source);
    const merged = source.remapPaths(routes);
    merged.fileCoverageFor(canonical).branchMap[Object.keys(merged.fileCoverageFor(canonical).branchMap)[0]].locations[0].start.line = 77;
    assert.deepEqual(clean(source),snapshot);
});
function withReports(run) {
    const {reporting,reports} = packages();
    const dir = fs.mkdtempSync(path.join(here,'.grading-'));
    try {
        const coverageMap = mixed(), before = clean(coverageMap);
        const ctx = reporting.createContext({coverageMap, dir, pathMappings: routes});
        const load = (kind,name,opts = {}) => {
            reports.create(kind,{file:name,...opts}).execute(ctx);
            return fs.readFileSync(path.join(dir,name),'utf8');
        };
        run(load);
        assert.deepEqual(clean(coverageMap),before);
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
check('raw-and-summary-report-outputs', () => withReports(load => {
    const raw = JSON.parse(load('json','out.json'));
    assert.deepEqual(Object.keys(raw),[canonical]);
    assert.equal(raw[canonical].path,canonical);
    verifyHits(packages().coverage.createFileCoverage(raw[canonical]));
    const summary = JSON.parse(load('json-summary','summary.json'));
    assert.deepEqual(Object.keys(summary).sort(),[canonical,'total'].sort());
    for(const key of [canonical,'total']) for(const [kind,total] of [['lines',2],['functions',1],['branches',2]]) {
        assert.equal(summary[key][kind].total,total);
        assert.equal(summary[key][kind].covered,total);
    }
}));
check('lcov-consumer-and-default-context', () => {
    withReports(load => {
        const lines = load('lcovonly','data.lcov',{projectRoot:'/project'}).trim().split(/\r?\n/);
        assert.deepEqual(lines.filter(x=>x.startsWith('SF:')),['SF:src/calc.js']);
        for(const line of ['DA:3,3','DA:8,6','FNDA:6,visit','BRF:2','BRH:2','LF:2','LH:2']) assert.ok(lines.includes(line),line);
    });
    const {reporting,reports} = packages();
    const dir = fs.mkdtempSync(path.join(here,'.grading-'));
    try {
        reports.create('json',{file:'source.json'}).execute(reporting.createContext({coverageMap:mixed(),dir}));
        const output = JSON.parse(fs.readFileSync(path.join(dir,'source.json'),'utf8'));
        assert.deepEqual(Object.keys(output).sort(),aliases.slice().sort());
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
console.log(JSON.stringify({checks},null,2));
