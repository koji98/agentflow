import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';

const target = resolve(process.argv[2]);
const {execa, execaSync} = await import(pathToFileURL(join(target, 'index.js')));
const checks = [];
async function check(id, fn) {
  try { await fn(); checks.push({id, passed: true}); }
  catch (error) { checks.push({id, passed: false, detail: String(error.message).slice(0, 1600)}); }
}
const run = (method, js, options = {}) => method(process.execPath, ['-e', js], options);
const emit = text => 'process.stdout.write(' + JSON.stringify(text) + ')';
const both = [execa, execaSync];
async function collect(iterable) {
  const records = [];
  for await (const record of iterable) records.push(record);
  return records;
}

await check('buffered-async-literal', async () => {
  const text = '.*|.*|a\r\nb .*|c.*|';
  assert.deepEqual((await run(execa, emit(text), {lines: '.*|'})).stdout, ['', '', 'a\r\nb ', 'c']);
});
await check('buffered-sync-literal', async () => {
  const result = run(execaSync, emit('aaababa\nbab'), {lines: 'aba'});
  assert.deepEqual(result.stdout, ['aa', 'ba\nbab']);
});
await check('edge-records', async () => {
  for (const method of both) {
    for (const [input, records] of [['', []], ['::::', ['', '']], [':', [':']], ['v::u:', ['v', 'u:']]]) {
      assert.deepEqual((await run(method, emit(input), {lines: '::'})).stdout, records);
    }
  }
});
await check('preserve-terminated-records', async () => {
  for (const method of both) {
    assert.deepEqual((await run(method, emit('|;x|; y\n'), {lines: '|;', stripFinalNewline: false})).stdout, ['|;', 'x|;', ' y\n']);
  }
});
await check('independent-descriptors', async () => {
  for (const method of both) {
    const js = "const fs=require('node:fs'); fs.writeSync(1,'a::b');fs.writeSync(2,'leave::alone');fs.writeSync(3,'s%s%%');";
    const result = await run(method, js, {stdio: ['ignore','pipe','pipe','pipe'], lines: {stdout:'::',fd3:'%'}});
    assert.deepEqual(result.stdout, ['a', 'b']);
    assert.equal(result.stderr, 'leave::alone');
    assert.deepEqual(result.stdio[3], ['s','s','']);
  }
});
await check('merged-output-selection', async () => {
  const js = "process.stderr.write('left!mid,right!')";
  const first = await run(execa, js, {all:true, lines:{stdout:'!',stderr:','}});
  assert.deepEqual(first.all, ['left','mid,right']);
  assert.deepEqual(first.stderr, ['left!mid','right!']);
  const second = await run(execa, js, {all:true, lines:{stderr:','}});
  assert.deepEqual(second.all, ['left!mid','right!']);
});
await check('failed-child-output', async () => {
  for (const method of both) {
    const js = "process.stderr.write('error|detail|'); process.exitCode=4";
    let error;
    try { await run(method, js, {lines: {stderr: '|'}}); } catch (caught) { error = caught; }
    assert.equal(error?.exitCode, 4);
    assert.deepEqual(error.stderr, ['error','detail']);
    const result = await run(method, js, {lines: {stderr: '|'}, reject:false});
    assert.deepEqual(result.stderr, ['error','detail']);
  }
});
await check('streaming-unicode-chunk-boundaries', async () => {
  const delim = '🧭-🧭';
  const text = 'one'+delim+delim+'\ntwo'+delim+'tail🧭-';
  const js = "(async()=>{ for (const b of Buffer.from("+JSON.stringify(text)+")) { process.stdout.write(Buffer.from([b])); await new Promise(r=>setTimeout(r,12)); } })()";
  const sub = run(execa, js, {lines:delim});
  const [records, result] = await Promise.all([collect(sub.iterable({delimiter:delim})),sub]);
  assert.deepEqual(records, ['one','','\ntwo','tail🧭-']);
  assert.deepEqual(result.stdout, records);
});
await check('emits-record-before-producer-exits', async () => {
  const js = "process.stdout.write('ready!end!');process.stdin.once('data',()=>{process.stdout.write('done');process.stdin.destroy()})";
  const sub = run(execa, js, {timeout:7000, reject:false});
  const iterator = sub.iterable({delimiter:'!end!'});
  try {
    const first = await iterator.next();
    assert.deepEqual(first, {value:'ready',done:false});
    sub.stdin.end('ack');
    assert.deepEqual(await collect(iterator), ['done']);
    assert.equal((await sub).exitCode, 0);
  } finally {
    if (sub.exitCode === null && !sub.killed) sub.kill();
    await sub;
  }
});
await check('independent-live-consumers', async () => {
  const js = 'process.stderr.write(' + JSON.stringify('p%q%\nr%') + ')';
  const sub = run(execa, js);
  const [custom, normal, result] = await Promise.all([
    collect(sub.iterable({from:'stderr',delimiter:'%',preserveNewlines:true})),
    collect(sub.iterable({from:'stderr'})),
    sub,
  ]);
  assert.deepEqual(custom, ['p%','q%','\nr%']);
  assert.deepEqual(normal, ['p%q%','r%']);
  assert.equal(result.stderr, 'p%q%\nr%');
});
await check('raw-stream-and-transform-framing', async () => {
  const inputs = [];
  const sub = run(execa, emit('a|b\nc|d\n'), {lines:'|', *stdout(line) { inputs.push(line); yield line; }});
  const chunks = [];
  sub.stdout.on('data', chunk=>chunks.push(Buffer.from(chunk)));
  const result = await sub;
  assert.deepEqual(inputs, ['a|b','c|d']);
  assert.equal(Buffer.concat(chunks).toString(), 'a|b\nc|d\n');
  assert.deepEqual(result.stdout, ['a', 'b\nc','d\n']);
});
await check('invalid-empty-delimiter', async () => {
  for (const method of both) for (const lines of ['', {stderr:''}]) {
    await assert.rejects(async () => { await run(method, emit(''), {lines}); }, TypeError);
  }
  const sub = run(execa, emit('x'));
  try {
    await assert.rejects(async () => { await collect(sub.iterable({delimiter:''})); }, TypeError);
  } finally { await sub; }
});
await check('boolean-and-binary-controls', async () => {
  for (const method of both) {
    const text = 'a\r\nb\n';
    assert.deepEqual((await run(method, emit(text), {lines:true})).stdout, ['a','b']);
    assert.equal((await run(method, emit(text), {lines:false})).stdout, 'a\r\nb');
    assert.deepEqual((await run(method, emit(text), {lines:'|',encoding:'buffer',stripFinalNewline:false})).stdout, new Uint8Array(Buffer.from(text)));
  }
});
await check('typescript-public-interface', async () => {
  const dir = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), 'types-'));
  try {
    const source = [
      'import {execa, execaSync} from '+JSON.stringify(join(target,'index.js'))+';',
      'const one = await execa("n", {all:true, lines:{stdout:"||"}});',
      'const stdout: string[] = one.stdout; const stderr: string = one.stderr; const all: string[] = one.all;',
      'const second = await execa("n", {all:true,lines:{stderr:"!"}});',
      'const merged: string[] = second.all; const plain: string = second.stdout;',
      'const sync: string[] = execaSync("n", {lines:";"}).stdout;',
      'const binary: Uint8Array = execaSync("n", {lines:";",encoding:"buffer"}).stdout;',
      'const consumer: AsyncIterable<string> = execa("n").iterable({delimiter:";",preserveNewlines:true});',
      '// @ts-expect-error a delimiter is not numeric',
      'execa("n").iterable({delimiter:3});',
      '// @ts-expect-error independently framed text is an array',
      'const wrong: string = one.stdout;',
    ].join('\n');
    const file = join(dir, 'probe.mts');
    await writeFile(file, source);
    const result = spawnSync(join(target,'node_modules','.bin','tsc'), ['--strict','--skipLibCheck','--noEmit','--target','ES2022','--module','NodeNext','--moduleResolution','NodeNext',file], {cwd:target,encoding:'utf8',timeout:60000});
    assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  } finally { await rm(dir, {recursive:true,force:true}); }
});
console.log(JSON.stringify({checks}, null, 2));
