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

const api = () => import(pathToFileURL(path.join(checkout, 'index.js')).href);
const collect = async it => { const values = []; for await (const item of it) values.push(item); return values; };
const source = (js) => ['-e', js];
await run({
  async control() {
    const {execa, execaSync} = await api();
    assert.equal((await execa(process.execPath, source("process.stdout.write('one\\ntwo')"))).stdout, 'one\ntwo');
    let error;
    try {
      execaSync(process.execPath, source("process.stderr.write('one\\ntwo\\n');process.exitCode=3"), {lines:{stderr:true}});
    } catch (cause) { error = cause; }
    assert.equal(error.exitCode, 3);
    assert.deepEqual(error.stderr, ['one','two']);
  },
  async 'execa-local-live'() {
    const {execa} = await api();
    const childCode = "const deadline = setTimeout(() => process.exit(12), 5500); process.stdin.once('data', () => { clearTimeout(deadline); process.stdin.destroy(); process.stderr.write('??Q|:X'); }); process.stderr.write('L|:R');";
    const proc = execa(process.execPath, source(childCode), {stdin:'pipe', all:true, lines:{stderr:'?'}});
    const outcome = proc.then(value => ({value}), error => ({error}));
    try {
      const a = proc.iterable({from:'stderr', delimiter:'|:'})[Symbol.asyncIterator]();
      const b = proc.iterable({from:'stderr', delimiter:':', preserveNewlines:true})[Symbol.asyncIterator]();
      const first = await Promise.all([a.next(), b.next()]);
      assert.deepEqual(first.map(item => [item.done,item.value]), [[false,'L'],[false,'L|:']]);
      proc.stdin.end('ok');
      const [remainingA, remainingB, result] = await Promise.all([collect(a),collect(b),outcome]);
      if (result.error) throw result.error;
      assert.deepEqual(remainingA, ['R??Q','X']);
      assert.deepEqual(remainingB, ['R??Q|:','X']);
      assert.deepEqual(result.value.stderr, ['L|:R','','Q|:X']);
      assert.deepEqual(result.value.all, result.value.stderr);
      assert.equal(result.value.stdout, '');
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
      await outcome;
    }
  },
  async 'execa-sync-error'() {
    const {execaSync} = await api();
    let error;
    try {
      execaSync(process.execPath, source("process.stdout.write('raw\\n'); process.stderr.write('ababa\\nabaabaX'); process.exitCode = 3"), {
        lines:{stderr:'aba'}, stripFinalNewline:false,
      });
    } catch (cause) { error = cause; }
    assert.equal(error.exitCode, 3);
    assert.equal(error.stdout, 'raw\n');
    assert.deepEqual(error.stderr, ['aba','ba\naba','aba','X']);
  },
});
