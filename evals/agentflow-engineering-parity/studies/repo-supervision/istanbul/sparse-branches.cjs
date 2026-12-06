'use strict';

// Run: node sparse-branches.cjs <istanbuljs-checkout>
// Prints a JSON diagnostic. Exit 1 means the mapped reports inflated the counters.
// The seed lacks remapPaths, so it prints its same-path merge controls instead.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

if (!process.argv[2]) throw new Error('Supply the IstanbulJS checkout path');
const root = fs.realpathSync(process.argv[2]);
const loadHere = Module.createRequire(path.join(root, 'package.json'));
// An archived tree may share node_modules with another checkout. Keep the
// two Istanbul package aliases used by these reporters on the supplied tree.
const packagesDir = path.join(root, 'packages') + path.sep;
const originalLoad = Module._load;
Module._load = function (id, parent, ...args) {
    if (parent && parent.filename.startsWith(packagesDir) &&
        ['istanbul-lib-coverage', 'istanbul-lib-report'].includes(id)) {
        return loadHere('./packages/' + id);
    }
    return originalLoad.call(this, id, parent, ...args);
};

const coverage = loadHere('./packages/istanbul-lib-coverage');
const logical = '/ci/app.js';
const rules = [{ from: 'C:/ci', to: '/ci' }];
const expected = { total: 4, covered: 2, pct: 50 };
const location = (a, b) => ({ start: { line: 1, column: a }, end: { line: 1, column: b } });

function record(windows) {
    const [outer, inner] = windows ? [7, 8] : [1, 2];
    const hits = windows ? 5 : 2;
    return {
        path: windows ? 'C:/ci/app.js' : logical,
        statementMap: {}, fnMap: {}, s: {}, f: {},
        branchMap: {
            [outer]: { type: 'binary-expr', line: 1, loc: location(0, 20),
                locations: [location(0, 10), location(11, 20)] },
            [inner]: { type: 'binary-expr', line: 1, loc: location(1, 6),
                locations: [location(1, 2), location(4, 6)] }
        },
        b: { [outer]: [hits, hits], [inner]: [hits, hits] },
        // The metadata matches by location. Each input tracks exactly one
        // branch's truthiness, and only the outer branch was truthy.
        bT: windows ? { [inner]: [0, 0] } : { [outer]: [2, 2] }
    };
}

function stats({ total, covered, pct }) {
    return { total, covered, pct };
}

function samePathMerge(order) {
    const [a, b] = order.map(windows => coverage.createFileCoverage({
        ...record(windows), path: logical
    }));
    try {
        a.merge(b);
        return { bT: a.bT, summary: stats(a.toSummary().branchesTrue) };
    } catch (error) {
        return { error: error.message };
    }
}

function mappedReport(order) {
    const files = order.map(record);
    const map = coverage.createCoverageMap(Object.fromEntries(files.map(f => [f.path, f])));
    const merged = map.remapPaths(rules).fileCoverageFor(logical);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'istanbul-branches-'));
    try {
        const reporting = loadHere('./packages/istanbul-lib-report');
        const reports = loadHere('./packages/istanbul-reports');
        const context = reporting.createContext({ coverageMap: map, pathMappings: rules, dir });
        reports.create('json-summary', { file: 'summary.json' }).execute(context);
        const report = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
        return { bT: merged.bT, file: stats(report[logical].branchesTrue),
            aggregate: stats(report.total.branchesTrue) };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const hasRemapPaths = typeof coverage.createCoverageMap().remapPaths === 'function';
const outcomes = {};
for (const [key, order] of Object.entries({ linuxFirst: [false, true], windowsFirst: [true, false] })) {
    if (hasRemapPaths) {
        const observed = mappedReport(order);
        outcomes[key] = observed;
        if (![observed.file, observed.aggregate].every(s =>
            s.total === expected.total && s.covered === expected.covered && s.pct === expected.pct
        )) process.exitCode = 1;
    } else {
        outcomes[key] = samePathMerge(order);
    }
}
console.log(JSON.stringify({ expected, mode: hasRemapPaths ? 'remapPaths' : 'samePathMerge', outcomes }));
