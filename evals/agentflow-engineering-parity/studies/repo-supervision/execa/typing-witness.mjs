// Run with Node 22+ and an absolute, dependency-prepared Execa checkout.
// A temporary TypeScript consumer is both type-checked and executed as emitted.
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

const raw = 'a|b\nc|d';
const literals = ['a', 'b\nc', 'd'];
const newlines = ['a|b', 'c|d'];
const modes = ['async', 'sync'];
const formats = ['literal', 'newline'];
const flags = ['enabled', 'disabled', 'dynamic'];

function makeConsumer(checkout) {
  const index = JSON.stringify(path.join(checkout, 'index.js'));
  const command = JSON.stringify(process.execPath);
  const args = JSON.stringify(['-e', `process.stderr.write(${JSON.stringify(raw)})`]);
  const source = [
    `import {execa, execaSync} from ${index};`,
    'type Text = string;',
    'type Records = string[];',
    'type Both = Text | Records;',
    'export function calibration(flag: boolean): Both { return flag ? ["record"] : "raw"; }',
    'export function unsoundCalibration(flag: boolean): Records { return calibration(flag) as Records; }',
  ];
  const cases = [];
  for (const mode of modes) {
    for (const format of formats) {
      for (const flag of flags) {
        const id = [mode, format, flag].join('_');
        const lines = format === 'literal' ? '"|"' : 'true';
        const buffer = {enabled: 'true', disabled: 'false', dynamic: 'flag'}[flag];
        const method = mode === 'async' ? 'await execa' : 'execaSync';
        source.push(`export async function ${id}(${flag === 'dynamic' ? 'flag: boolean' : ''}) {`);
        const callLine = source.length;
        source.push(`  const result = ${method}(${command}, ${args}, {all: true, lines: {stdout: ${lines}}, buffer: {stdout: ${buffer}}});`);
        source.push('  return {all: result.all, stdout: result.stdout, stderr: result.stderr};', '}');
        cases.push({mode, format, flag, id, callLine});
      }
    }
  }
  return {source: source.join('\n'), cases};
}

async function measure(checkout, directory) {
  const ts = createRequire(path.join(checkout, 'package.json'))('typescript');
  const input = path.join(directory, 'consumer.mts');
  const {source, cases} = makeConsumer(checkout);
  await writeFile(input, source);
  const program = ts.createProgram([input], {
    strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, skipLibCheck: false,
    typeRoots: [path.join(checkout, 'node_modules/@types')], types: ['node'],
  });
  const checker = program.getTypeChecker();
  const unit = program.getSourceFile(input);
  const nodes = new Map(unit.statements.filter(node => node.name).map(node => [node.name.text, node]));
  const aliases = Object.fromEntries(['Text', 'Records', 'Both'].map(name => [name, checker.getTypeFromTypeNode(nodes.get(name).type)]));
  const returnType = name => checker.getAwaitedType(checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(nodes.get(name))));
  const describe = type => ({
    type: checker.typeToString(type),
    admitsString: checker.isTypeAssignableTo(aliases.Text, type),
    admitsArray: checker.isTypeAssignableTo(aliases.Records, type),
    restrictedToText: !(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) && checker.isTypeAssignableTo(type, aliases.Both),
  });
  const diagnostics = ts.getPreEmitDiagnostics(program).map(d => ({
    file: d.file?.fileName, line: d.file?.getLineAndCharacterOfPosition(d.start ?? 0).line,
    code: d.code, message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  }));
  const setupErrors = diagnostics.filter(d => d.file !== input || !cases.some(entry => d.line >= entry.callLine - 1 && d.line <= entry.callLine + 2));
  if (program.emit().emitSkipped) throw new Error('TypeScript skipped JavaScript emission');
  const consumer = await import(pathToFileURL(path.join(directory, 'consumer.mjs')));
  const admits = (type, result) => type.restrictedToText && (typeof result === 'string' ? type.admitsString : Array.isArray(result) && result.every(record => typeof record === 'string') && type.admitsArray);
  const calibration = Object.fromEntries(['calibration', 'unsoundCalibration'].map(name => {
    const type = describe(returnType(name));
    const matches = [true, false].map(flag => admits(type, consumer[name](flag)));
    return [name, {type, matches}];
  }));
  const calibrated = isDeepStrictEqual(calibration.calibration.matches, [true, true]) && isDeepStrictEqual(calibration.unsoundCalibration.matches, [true, false]);

  const observations = [];
  for (const {mode, format, flag, id, callLine} of cases) {
    const type = describe(checker.getTypeOfPropertyOfType(returnType(id), 'all'));
    const typeErrors = diagnostics.filter(d => d.file === input && d.line >= callLine - 1 && d.line <= callLine + 2).map(({code, message}) => ({code, message}));
    const runtime = [];
    for (const enabled of flag === 'dynamic' ? [true, false] : [flag === 'enabled']) {
      try {
        const {all, stderr, stdout} = await consumer[id](enabled);
        const framed = format === 'literal' ? literals : newlines;
        let allowedAll;
        if (mode === 'async') {
          // The brief leaves room for two readings of whether framing on the
          // unbuffered stdout is enabled. Accept both, checking actual types.
          allowedAll = enabled ? [framed] : format === 'literal' ? [raw, framed] : [raw];
        } else if (format === 'newline') {
          allowedAll = enabled ? [[raw]] : [raw];
        } else {
          // Sync has a supported `all`, but the brief specifies precedence for
          // async only. Accept per-descriptor assembly and merged framing.
          allowedAll = [raw, [raw], framed];
        }
        const payloadMatches = allowedAll.some(value => isDeepStrictEqual(all, value)) && stderr === raw && isDeepStrictEqual(stdout, enabled ? [] : undefined);
        runtime.push({enabled, stdout: stdout === undefined ? {absent: true} : stdout, stderr, all, payloadMatches, admittedByType: admits(type, all)});
      } catch (error) {
        runtime.push({enabled, error: String(error), payloadMatches: false, admittedByType: false});
      }
    }
    observations.push({id, type, typeErrors, runtime, sound: typeErrors.length === 0 && runtime.every(row => row.admittedByType), validPayload: runtime.every(row => row.payloadMatches)});
  }
  const passes = mode => observations.filter(item => item.id.startsWith(`${mode}_literal_`)).every(item => item.sound && item.validPayload);
  const baselineRuntimeControls = observations.filter(item => item.id.includes('_newline_')).every(item => item.validPayload && item.typeErrors.length === 0);
  // Historical boolean declaration mismatches are displayed as baseline evidence.
  // Correcting pre-existing imprecision for boolean framing is outside this check.
  const asyncPass = passes('async');
  const syncPass = passes('sync');
  return {node: process.version, typescript: ts.version, setupErrors, calibrated, calibration, baselineRuntimeControls, asyncPass, syncPass, pass: calibrated && !setupErrors.length && baselineRuntimeControls && asyncPass && syncPass, observations};
}

let directory;
try {
  const checkout = process.argv[2];
  if (!checkout || !path.isAbsolute(checkout)) throw new Error('Pass an absolute path to a dependency-prepared Execa checkout');
  directory = await mkdtemp(path.join(tmpdir(), 'execa-typing-witness-'));
  const report = await measure(checkout, directory);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.pass ? 0 : 1;
} catch (error) {
  console.log(JSON.stringify({setupFailure: String(error)}, null, 2));
  process.exitCode = 2;
} finally {
  if (directory) await rm(directory, {recursive: true, force: true});
}
