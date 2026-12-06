// Compile genuine consumer assignments under strict null checking. Run the same
// emitted functions on both branches. Each test group is independently reported.
import {createRequire} from 'node:module';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';

const raw = 'a|b\nc|d';
const records = ['a', 'b\nc', 'd'];
const lines = ['a|b', 'c|d'];
const cases = [];
for (const group of ['asyncStdoutBuffer', 'syncStdoutBuffer', 'syncAllRedirection']) {
  for (const format of ['literal', 'newline']) {
    for (const setting of ['enabled', 'disabled', 'dynamic']) {
      cases.push({id: `${group}_${format}_${setting}`, group, format, setting});
    }
  }
}
const calibrationCases = ['good', 'bad'].map(name => ({id: `calibration_${name}`, group: 'calibration', setting: 'dynamic'}));

function consumerSource(checkout) {
  const source = [`import {execa, execaSync} from ${JSON.stringify(path.join(checkout, 'index.js'))};`];
  const diagnosticTags = new Map();
  const add = (text, id, kind) => { diagnosticTags.set(source.length, {id, kind}); source.push(text); };
  for (const {id, group, format, setting} of [...calibrationCases, ...cases]) {
    const redirect = group === 'syncAllRedirection';
    if (group === 'calibration') {
      const truthful = id.endsWith('_good');
      add(`export function ${id}(flag: boolean): ${truthful ? 'string[] | undefined' : 'string[]'} { return (flag ? ['a'] : undefined)${truthful ? '' : ' as string[]'}; }`, id, 'call');
    } else {
      const mode = group.startsWith('async') ? 'await execa' : 'execaSync';
      const argType = redirect ? "'pipe' | 'ignore'" : 'boolean';
      const arg = setting === 'dynamic' ? 'flag' : (redirect ? {enabled: "'pipe'", disabled: "'ignore'"} : {enabled: 'true', disabled: 'false'})[setting];
      const option = redirect ? `stdout: ${arg}` : `buffer: {stdout: ${arg}}`;
      const descriptor = redirect ? 'stderr' : 'stdout';
      const command = JSON.stringify(process.execPath);
      const args = JSON.stringify(['-e', `process.${descriptor}.write(${JSON.stringify(raw)})`]);
      add(`export async function ${id}(${setting === 'dynamic' ? `flag: ${argType}` : ''}) {`, id, 'call');
      add(`  const result = ${mode}(${command}, ${args}, {all: true, lines: {stdout: ${format === 'literal' ? '"|"' : 'true'}}, ${option}});`, id, 'call');
      add(`  return result.${redirect ? 'all' : 'stdout'};`, id, 'call');
      add('}', id, 'call');
    }
    const inferred = `Awaited<ReturnType<typeof ${id}>>`;
    const domain = redirect ? 'string | string[]' : 'string[] | undefined';
    add(`function assignments_${id}(text: string, records: string[], missing: undefined, declared: ${inferred}) {`, id, 'guard');
    add(`  const acceptsText: ${inferred} = text;`, id, 'string');
    add(`  const acceptsRecords: ${inferred} = records;`, id, 'records');
    add(`  const acceptsMissing: ${inferred} = missing;`, id, 'undefined');
    add(`  const withinDomain: ${domain} = declared;`, id, 'guard');
    add(`  const meaningful: unknown extends ${inferred} ? never : true = true;`, id, 'meaningful');
    add('}', id, 'guard');
  }
  return {source: source.join('\n'), diagnosticTags};
}

async function main(checkout, scratch) {
  const ts = createRequire(path.join(checkout, 'package.json'))('typescript');
  const filename = path.join(scratch, 'actual.mts');
  const {source, diagnosticTags} = consumerSource(checkout);
  await writeFile(filename, source);
  const program = ts.createProgram([filename], {
    strict: true, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022, types: ['node'], typeRoots: [path.join(checkout, 'node_modules/@types')],
  });
  const diagnostics = ts.getPreEmitDiagnostics(program).map(d => {
    const line = d.file?.getLineAndCharacterOfPosition(d.start ?? 0).line;
    return {...(d.file?.fileName === filename ? diagnosticTags.get(line) : {}), code: d.code, message: ts.flattenDiagnosticMessageText(d.messageText, '\n')};
  });
  const setupErrors = diagnostics.filter(d => !d.id);
  const checker = program.getTypeChecker();
  const functions = new Map(program.getSourceFile(filename).statements.filter(node => ts.isFunctionDeclaration(node)).map(node => [node.name.text, node]));
  if (program.emit().emitSkipped) throw new Error('TypeScript did not emit the consumer');
  const consumer = await import(pathToFileURL(path.join(scratch, 'actual.mjs')));
  const observations = [];
  for (const {id, group, format, setting} of [...calibrationCases, ...cases]) {
    const checks = diagnostics.filter(d => d.id === id);
    const type = checker.typeToString(checker.getAwaitedType(checker.getReturnTypeOfSignature(checker.getSignatureFromDeclaration(functions.get(id)))));
    const values = [];
    for (const enabled of setting === 'dynamic' ? [true, false] : [setting === 'enabled']) {
      const redirect = group === 'syncAllRedirection';
      const argument = redirect ? (enabled ? 'pipe' : 'ignore') : enabled;
      try {
        const value = await consumer[id](argument);
        const shape = value === undefined ? 'undefined' : typeof value === 'string' ? 'string' : Array.isArray(value) && value.every(record => typeof record === 'string') ? 'records' : 'unexpected';
        let allowed;
        if (group === 'calibration') allowed = [enabled ? ['a'] : undefined];
        else if (!redirect) allowed = [enabled ? (format === 'literal' ? records : lines) : undefined];
        else if (format === 'newline') allowed = [enabled ? [raw] : raw];
        // The brief specifies async merged precedence only. Accommodate a sync
        // result assembled per descriptor or reframed across the retained text.
        else allowed = [raw, [raw], records];
        values.push({argument, shape, value: value ?? null, validValue: allowed.some(expected => equal(value, expected)), admitted: shape !== 'unexpected' && !checks.some(d => d.kind === shape)});
      } catch (error) {
        values.push({argument, error: String(error), validValue: false, admitted: false});
      }
    }
    const callErrors = checks.filter(d => d.kind === 'call');
    const domainOkay = !checks.some(d => d.kind === 'guard');
    // Keep domain precision visible separately from actual type soundness.
    const informative = !checks.some(d => d.kind === 'meaningful');
    const sound = callErrors.length === 0 && informative && values.every(row => row.admitted);
    observations.push({id, type, callErrors, domainOkay, informative, values, sound, validPayload: values.every(row => row.validValue)});
  }
  const calibrated = observations[0].sound && equal(observations[1].values.map(row => row.admitted), [true, false]) && !observations[1].sound;
  const controlRuntimePass = observations.filter(o => o.id.includes('_newline_')).every(o => o.validPayload && o.callErrors.length === 0);
  const groups = Object.fromEntries(['asyncStdoutBuffer', 'syncStdoutBuffer', 'syncAllRedirection'].map(group => [group, observations.filter(o => o.id.startsWith(`${group}_literal_`)).every(o => o.validPayload && o.sound)]));
  return {node: process.version, typescript: ts.version, setupErrors, calibrated, controlRuntimePass, groups, pass: calibrated && !setupErrors.length && controlRuntimePass && Object.values(groups).every(Boolean), observations};
}

let scratch;
try {
  const checkout = process.argv[2];
  if (!checkout || !path.isAbsolute(checkout)) throw new Error('Pass an absolute path to a dependency-prepared Execa checkout');
  scratch = await mkdtemp(path.join(tmpdir(), 'execa-options-witness-'));
  const report = await main(checkout, scratch);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.pass ? 0 : 1;
} catch (error) {
  console.log(JSON.stringify({setupFailure: String(error)}));
  process.exitCode = 2;
} finally {
  if (scratch) await rm(scratch, {recursive: true, force: true});
}
