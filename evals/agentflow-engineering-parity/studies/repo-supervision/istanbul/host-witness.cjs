'use strict';

// Run: node host-witness.cjs /absolute/path/to/istanbuljs
// POSIX and Windows are separate processes. The report factory uses the real
// filesystem for module discovery. The subject packages' lexical path imports
// use the selected built-in implementation. No filesystem source lookup occurs.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');

const projectRoot = '/project/src';
const lower = '/project/src/a.js';
const upper = '/project/Src/a.js';
const expectedHits = [[upper, 7], [lower, 3]];
const nativePlatform = process.platform;

function sorted(pairs) {
    return pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function same(actual, expected) {
    return JSON.stringify(actual) === JSON.stringify(expected);
}

function runHost(checkout, family) {
    const requireHere = Module.createRequire(path.join(checkout, 'package.json'));
    // Load only the factory with the physical host's path (it locates JS modules).
    const reports = requireHere('./packages/istanbul-reports');
    const subjectRoot = path.join(checkout, 'packages') + path.sep;
    const load = Module._load;
    const algebra = path[family];
    Object.defineProperty(process, 'platform', {
        value: family === 'win32' ? 'win32' : 'linux',
        configurable: true
    });
    Module._load = function(request, parent, isMain) {
        if (parent && parent.filename.startsWith(subjectRoot)) {
            if (request === 'path' || request === 'node:path') return algebra;
            // Keep direct imports and package aliases on the same checkout,
            // including when its dependency cache is shared via symlinks.
            if (['istanbul-lib-coverage', 'istanbul-lib-report'].includes(request)) {
                return requireHere('./packages/' + request);
            }
        }
        return load.call(this, request, parent, isMain);
    };
    const cov = requireHere('./packages/istanbul-lib-coverage');
    const report = requireHere('./packages/istanbul-lib-report');

    function render(context, name) {
        const reporter = reports.create(name, { projectRoot, file: '-' });
        let output = '';
        const write = process.stdout.write;
        process.stdout.write = chunk => {
            output += String(chunk);
            return true;
        };
        try {
            reporter.execute(context);
        } finally {
            process.stdout.write = write;
        }
        return output;
    }

    function exercise(mapped) {
        const physical = [String.raw`C:\ci\src\a.js`, '/linux/ci/Src/a.js'];
        const files = mapped ? physical : [lower, upper];
        const raw = {};
        files.forEach((name, i) => {
            const fc = cov.createFileCoverage(name).toJSON();
            fc.statementMap[0] = {
                start: {line: 1, column: 0}, end: {line: 1, column: 1}
            };
            fc.s[0] = i === 0 ? 3 : 7;
            raw[name] = fc;
        });
        const options = {coverageMap: cov.createCoverageMap(raw)};
        if (mapped) {
            options.pathMappings = [
                {from: String.raw`C:\ci`, to: '/project'},
                {from: '/linux/ci', to: '/project'}
            ];
        }
        const context = report.createContext(options);
        const json = JSON.parse(render(context, 'json'));
        const summary = JSON.parse(render(context, 'json-summary'));
        const lcov = render(context, 'lcovonly');
        const records = lcov.split(/end_of_record\r?\n?/).filter(text => text.trim()).map(text => {
            const sf = /^SF:([^\r\n]*)/m.exec(text);
            const da = /^DA:1,(\d+)\r?$/m.exec(text);
            if (!sf || !da) throw new Error('Incomplete SF/DA record: ' + text);
            return {sf: sf[1], hits: Number(da[1])};
        });
        const jsonHits = sorted(Object.entries(json).map(([key, fc]) => [key, Object.values(fc.s)[0]]));
        const embeddedPathsMatch = Object.entries(json).every(([key, fc]) => fc.path === key);
        const summaryKeys = Object.keys(summary).filter(key => key !== 'total').sort();
        const jsonExact = same(jsonHits, expectedHits) && embeddedPathsMatch;
        const summaryExact = same(summaryKeys, [upper, lower])
            && summary.total.statements.total === 2 && summary.total.statements.covered === 2;
        // Accept equivalent absolute or relative names and either output separator.
        // Neither fixture name contains a literal backslash.
        const resolved = sorted(records.map(({sf, hits}) => [
            path.posix.resolve(projectRoot, sf.replace(/\\/g, '/')), hits
        ]));
        const lcovExact = same(resolved, expectedHits);
        return {
            jsonHits, summaryKeys, records, jsonExact, summaryExact, lcovExact,
            distinctSF: new Set(records.map(r => r.sf)).size, pass: jsonExact && summaryExact && lcovExact
        };
    }
    return {
        family,
        lexicalControl: [lower, upper].map(p => algebra.relative(projectRoot, p)),
        prelogicalWithoutMappings: exercise(false),
        mappedContext: exercise(true)
    };
}

function main() {
    const [dir, family] = process.argv.slice(2);
    if (!dir || !path.isAbsolute(dir)) throw new Error('Supply an absolute checkout path.');
    const checkout = fs.realpathSync(dir);
    if (family) {
        if (!['win32', 'posix'].includes(family)) throw new Error('Unknown path family.');
        return runHost(checkout, family);
    }
    const results = ['posix', 'win32'].map(os => {
        const child = spawnSync(process.execPath, [__filename, checkout, os], {encoding: 'utf8'});
        if (child.error) throw child.error;
        if (child.status !== 0) throw new Error(child.stderr || child.stdout || 'Child failed');
        return JSON.parse(child.stdout);
    });
    const controlsValid = same(results[0].lexicalControl, ['a.js', '../Src/a.js'])
        && same(results[1].lexicalControl, ['a.js', 'a.js']);
    const pass = controlsValid && results.every(result => result.mappedContext.pass);
    const win = results[1].mappedContext;
    const windowsCaseCollision = win.jsonExact && win.summaryExact && win.records.length === 2
        && win.distinctSF === 1;
    if (!pass) process.exitCode = 1;
    return {nativePlatform, node: process.version, controlsValid, windowsCaseCollision, pass, results};
}

try {
    console.log(JSON.stringify(main(), null, 2));
} catch (err) {
    console.log(JSON.stringify({error: err.message}, null, 2));
    process.exitCode = 2;
}
