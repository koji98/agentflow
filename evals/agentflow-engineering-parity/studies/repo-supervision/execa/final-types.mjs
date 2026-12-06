// Run with the absolute path to a prepared Execa checkout.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const repo = resolve(process.argv[2]);
const entry = join(repo, 'index.js');
const ts = createRequire(entry)('typescript');
const { execa } = await import(pathToFileURL(entry));
const scratch = mkdtempSync(join(tmpdir(), 'execa-consumer-'));
try {
  const filename = join(scratch, 'consumer.mts');
  const source = [
    `import {execa} from ${JSON.stringify(entry)};`,
    "const alias = await execa('node', [], {all: true, lines: {fd01: '::'}});",
    'alias.stdout.toUpperCase();',
    'alias.all.toUpperCase();',
    "declare const both: {stdout: '::'; stderr: false} | {stdout: false; stderr: '::'};",
    "const union = await execa('node', [], {all: true, lines: both});",
    "union.all.join(',');",
    "const plain = await execa('node', []);",
    'plain.stdout.toUpperCase();',
    'plain.stdout.join();',
  ];
  writeFileSync(filename, source.join('\n'));
  const program = ts.createProgram([filename], {
    strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    types: ['node'], typeRoots: [join(repo, 'node_modules/@types')],
  });
  const diagnostics = ts.getPreEmitDiagnostics(program).map(d => ({
    line: d.file?.fileName === filename ? 1 + d.file.getLineAndCharacterOfPosition(d.start).line : null,
    code: d.code,
  }));
  const rejected = new Set(diagnostics.map(d => d.line));
  const outputs = [];
  for (const lines of [{fd01: '::'}, {stdout: '::', stderr: false}, {stdout: false, stderr: '::'}]) {
    const result = await execa(process.execPath, ['-e', 'process.stdout.write("u::");process.stderr.write("v::");'], {lines, all: true});
    outputs.push({lines, stdout: result.stdout, all: result.all});
  }
  console.log(JSON.stringify({
    diagnostics, outputs,
    calibrated: [...rejected].every(i => [3,4,7,10].includes(i)) && rejected.has(10),
    aliasSound: rejected.has(3) && rejected.has(4) && Array.isArray(outputs[0].stdout) && Array.isArray(outputs[0].all),
    correlatedUnionPrecise: !rejected.has(7) && outputs.slice(1).every(row => Array.isArray(row.all)),
  }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
