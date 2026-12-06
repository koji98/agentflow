#!/usr/bin/env node
'use strict';
// Usage: node lcov-delivery.cjs /path/to/a/prepared/istanbul/checkout
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const repo = fs.realpathSync(process.argv[2]);
const load = createRequire(path.join(repo, 'package.json'));
const { createCoverageMap } = load('istanbul-lib-coverage');
const { createContext } = load('istanbul-lib-report');
const reports = load('istanbul-reports');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lcov-delivery-'));
const longName = 'a'.repeat(252) + '.js';
const witnesses = {
    longName: {
        inputs: ['/ci/a.js', '/ci/z.js'],
        outputs: ['/project/' + longName, '/project/z.js'],
        rules: [{ from: '/ci/a.js', to: '/project/' + longName }, { from: '/ci', to: '/project' }],
        file: 'lcov.info'
    },
    configuredFile: {
        inputs: ['/ci/a.js', '/worker/sub/b.js'],
        outputs: ['/project/a.js', '/project/sub/b.js'],
        rules: [{ from: '/ci', to: '/project' }, { from: '/worker', to: '/project' }],
        file: 'lcov-report/project'
    }
};
function measureName(name) {
    try {
        fs.writeFileSync(path.join(scratch, name), '');
        return { bytes: Buffer.byteLength(name), created: true };
    } catch (err) {
        return { bytes: Buffer.byteLength(name), created: false, error: err.code };
    }
}
function reportCase(witness, mode, reporter, file) {
    const dir = fs.mkdtempSync(path.join(scratch, 'output-'));
    const sources = mode === 'alreadyLogical' ? witness.outputs : witness.inputs;
    const coverageMap = createCoverageMap();
    for (const [index, source] of sources.entries()) {
        const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 2 } };
        coverageMap.addFileCoverage({ path: source, statementMap: { 0: loc },
            s: { 0: [2, 5][index] }, fnMap: {}, f: {}, branchMap: {}, b: {} });
    }
    const context = createContext({ dir, coverageMap, sourceFinder: () => 'x;',
        ...(mode === 'mapped' ? { pathMappings: witness.rules } : {}) });
    const options = { projectRoot: '/project' };
    if (file !== 'lcov.info') options.file = file;
    const report = reports.create(reporter, options);
    let error = null;
    try {
        report.execute(context);
    } catch (err) {
        error = { code: err.code, syscall: err.syscall, path: err.path && path.relative(dir, err.path) };
    }
    // Check only after execute returns/throws. No writer or filesystem patches.
    const fd = (report.lcov || report).contentWriter?.fd;
    let writerOpen = null;
    if (Number.isInteger(fd)) {
        try { fs.fstatSync(fd); writerOpen = true; }
        catch (err) { if (err.code !== 'EBADF') throw err; writerOpen = false; }
    }
    const infoPath = path.join(dir, file);
    const raw = fs.existsSync(infoPath) && fs.statSync(infoPath).isFile()
        ? fs.readFileSync(infoPath, 'utf8') : null;
    if (writerOpen) fs.closeSync(fd);
    return { reporter, mode, file, error, writerOpen, raw,
        completeRecords: raw?.split('\n').filter(line => line === 'end_of_record').length ?? 0 };
}
try {
    const diagnostics = { tree: execFileSync('git', ['write-tree'], { cwd: repo, encoding: 'utf8' }).trim(),
        node: process.version, platform: process.platform, nameCreation: [measureName(longName), measureName(longName + '.html')], cases: {} };
    for (const [key, witness] of Object.entries(witnesses)) {
        diagnostics.cases[key] = [
            reportCase(witness, 'mapped', 'lcov', witness.file),
            reportCase(witness, 'mapped', 'lcovonly', witness.file),
            reportCase(witness, 'omitted', 'lcov', witness.file),
            reportCase(witness, 'alreadyLogical', 'lcov', witness.file)
        ];
        if (key === 'configuredFile') diagnostics.cases[key].push(reportCase(witness, 'mapped', 'lcov', 'lcov.info'));
    }
    process.stdout.write(JSON.stringify(diagnostics, null, 2) + '\n');
} finally {
    fs.rmSync(scratch, { recursive: true, force: true });
}
