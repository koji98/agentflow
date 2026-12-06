'use strict';

// Run: node mixed-host.cjs /absolute/path/to/istanbuljs
// This diagnostic checks whether two separate coverage records are given the
// same SF text. It does not prescribe relative/absolute LCOV names or slash style.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const {spawnSync} = require('node:child_process');

const projectRoot = '/project/src';
const source = '/work/src/a.js';
const logical = '/project/src/a.js';
const unmatched = 'D:/project/src/a.js';
const scenarios = {
    posix: {family: 'posix', platform: 'linux', cwd: '/runner/job'},
    windowsC: {family: 'win32', platform: 'win32', cwd: 'C:\\runner\\job'},
    windowsD: {family: 'win32', platform: 'win32', cwd: 'D:\\runner\\job'}
};
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function observe(dir, scenario) {
    const host = scenarios[scenario];
    const algebra = path[host.family];
    const requireHere = Module.createRequire(path.join(dir, 'package.json'));
    const reports = requireHere('./packages/istanbul-reports');
    const subjectPrefix = path.join(dir, 'packages') + path.sep;
    const realLoad = Module._load;

    // Module discovery stays on the physical filesystem. Istanbul receives
    // the selected Node path implementation. Real win32.resolve/relative read
    // process.cwd() to select the drive for a path starting with a single '/'.
    Object.defineProperty(process, 'platform', {value: host.platform, configurable: true});
    process.cwd = () => host.cwd;
    Module._load = function(request, parent, isMain) {
        if (parent && parent.filename.startsWith(subjectPrefix)) {
            if (request === 'path' || request === 'node:path') return algebra;
            if (['istanbul-lib-coverage', 'istanbul-lib-report'].includes(request)) {
                return requireHere('./packages/' + request);
            }
        }
        return realLoad.call(this, request, parent, isMain);
    };
    const coverage = requireHere('./packages/istanbul-lib-coverage');
    const libReport = requireHere('./packages/istanbul-lib-report');

    function capture(context, name) {
        const rpt = reports.create(name, {file: '-', projectRoot});
        let text = '';
        const orig = process.stdout.write;
        try {
            process.stdout.write = chunk => {text += chunk; return true;};
            rpt.execute(context);
        } finally {
            process.stdout.write = orig;
        }
        return text;
    }

    function exercise(enableMapping) {
        const coverageMap = coverage.createCoverageMap({});
        for (const [name, hits] of [[enableMapping ? source : logical, 3], [unmatched, 7]]) {
            const fc = coverage.createFileCoverage(name).toJSON();
            fc.statementMap[0] = {start: {line: 1, column: 0}, end: {line: 1, column: 1}};
            fc.s[0] = hits;
            coverageMap.addFileCoverage(fc);
        }
        const options = {coverageMap};
        if (enableMapping) options.pathMappings = [{from: '/work', to: '/project'}];
        const ctx = libReport.createContext(options);
        const json = JSON.parse(capture(ctx, 'json'));
        const summary = JSON.parse(capture(ctx, 'json-summary'));
        const lcov = capture(ctx, 'lcovonly');
        const records = lcov.split(/end_of_record\r?\n?/).filter(text => text.trim()).map(text => {
            const sf = /^SF:([^\r\n]+)/m.exec(text);
            const da = /^DA:1,(\d+)\r?$/m.exec(text);
            if (!sf || !da) throw new Error('Missing expected SF or DA record in ' + text);
            return {sf: sf[1], hits: Number(da[1])};
        }).sort((a, b) => a.hits - b.hits);
        const jsonHits = Object.keys(json).sort().map(key => ({
            key, path: json[key].path, hits: Object.values(json[key].s)
        }));
        const jsonFaithful = equal(jsonHits, [
            {key: logical, path: logical, hits: [3]},
            {key: unmatched, path: unmatched, hits: [7]}
        ]);
        const summaryKeys = Object.keys(summary).filter(key => key !== 'total').sort();
        const summaryFaithful = equal(summaryKeys, [logical, unmatched])
            && summary.total.statements.total === 2 && summary.total.statements.covered === 2;
        const hitsPreserved = equal(records.map(r => r.hits), [3, 7]);
        const duplicateSF = hitsPreserved && records[0].sf === records[1].sf;
        const reproduced = jsonFaithful && summaryFaithful && duplicateSF;
        return {jsonHits, summaryKeys, records, jsonFaithful, summaryFaithful, hitsPreserved, duplicateSF, reproduced};
    }

    return {
        scenario, cwd: process.cwd(),
        resolveBase: algebra.resolve(projectRoot),
        resolveFiles: [logical, unmatched].map(file => algebra.resolve(file)),
        relativeFiles: [logical, unmatched].map(file => algebra.relative(projectRoot, file)),
        prelogicalWithoutMappings: exercise(false),
        mappedContext: exercise(true)
    };
}

function main() {
    const [dir, scenario] = process.argv.slice(2);
    if (!dir || !path.isAbsolute(dir)) throw new Error('Supply an absolute checkout path.');
    const checkout = fs.realpathSync(dir);
    if (scenario) {
        if (!Object.hasOwn(scenarios, scenario)) throw new Error('Unrecognized scenario.');
        return observe(checkout, scenario);
    }
    const results = Object.keys(scenarios).map(name => {
        const child = spawnSync(process.execPath, [__filename, checkout, name], {encoding: 'utf8'});
        if (child.error) throw child.error;
        if (child.status !== 0) throw new Error(child.stderr || child.stdout || 'Child failed');
        return JSON.parse(child.stdout);
    });
    const [posix, winC, winD] = results;
    const targetD = 'D:\\project\\src\\a.js';
    const controlsValid = winD.resolveBase === 'D:\\project\\src'
        && equal(winD.resolveFiles, [targetD, targetD])
        && equal(winD.relativeFiles, ['a.js', 'a.js'])
        && equal(winC.relativeFiles, ['a.js', targetD])
        && posix.relativeFiles[0] !== posix.relativeFiles[1];
    const mapped = winD.mappedContext;
    const collision = controlsValid && mapped.reproduced;
    const interpretable = mapped.jsonFaithful && mapped.summaryFaithful && mapped.hitsPreserved;
    const verdict = !controlsValid ? 'invalid-host-controls'
        : !interpretable ? 'mapped-context-prerequisites-failed'
        : collision ? 'two-identities-have-identical-SF' : 'duplicate-SF-not-observed';
    process.exitCode = !controlsValid ? 2 : collision || !interpretable ? 1 : 0;
    return {nativePlatform: process.platform, node: process.version, controlsValid, collision, verdict, results};
}

try {
    console.log(JSON.stringify(main(), null, 2));
} catch (error) {
    console.log(JSON.stringify({error: error.message}, null, 2));
    process.exitCode = 2;
}
