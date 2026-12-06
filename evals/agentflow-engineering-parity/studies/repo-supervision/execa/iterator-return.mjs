import process from 'node:process';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [repo, mode = 'literal'] = process.argv.slice(2);
if (!repo || !['literal', 'newline'].includes(mode)) {
  throw new Error('Usage: node iterator-return.mjs <execa-checkout> [literal|newline]');
}

const {execa} = await import(pathToFileURL(resolve(repo, 'index.js')).href);
const separator = mode === 'literal' ? '::' : '\n';
const childCode = `
  process.stdin.resume();
  process.stdout.write(${JSON.stringify('first' + separator + 'second' + separator)});
`;

async function consume(earlyExit) {
  const child = execa(process.execPath, ['-e', childCode], {
    lines: mode === 'literal' ? separator : true,
    reject: false,
    timeout: 5000,
  });
  // Closing the readable side releases the child. No sleep is needed to see whether
  // iterator cleanup has finished. The finally also releases a broken implementation.
  child.stdout.once('close', () => child.stdin.end());
  const iterator = child.iterable(mode === 'literal' ? {delimiter: separator} : {});
  let first;
  let returned;
  try {
    if (earlyExit === 'return') {
      first = (await iterator.next()).value;
      returned = await iterator.return();
    } else {
      for await (const record of iterator) {
        first = record;
        break;
      }
    }
    return {first, returned, exitCode: child.exitCode, stdoutDestroyed: child.stdout.destroyed};
  } finally {
    child.stdin.end();
    await child;
  }
}

const explicit = await consume('return');
const loop = await consume('break');
const passed = explicit.returned.done === true
  && explicit.returned.value === undefined
  && [explicit, loop].every(result => result.first === 'first'
    && result.exitCode === 0 && result.stdoutDestroyed);
console.log(JSON.stringify({mode, explicit, loop, passed}));
process.exitCode = passed ? 0 : 1;
