import test from 'node:test';
import assert from 'node:assert/strict';
import {createPager} from '../src/pager.js';

const item=(id,label=id)=>({id,label});
function fixture() {
  const calls=[];
  const p=createPager((q,c)=>new Promise((resolve,reject)=>{
    calls.push({args:[q,c],ok:(items,next=null)=>resolve({items,next}),reject});
  }));
  return {p,calls};
}
function state(p) {
  const {query,status,items,next,error}=p.snapshot();
  return [query,status,items.map(({id,label})=>item(id,label)),next,error];
}

test('pending first page is shared and callers wait for its result', async () => {
  const {p,calls}=fixture();
  const pending = [p.search(''),p.search(''),p.more(),p.retry()];
  let count=0;
  for(const promise of pending) promise.then(()=>++count);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(count,0);
  assert.equal(calls.length,1);
  calls[0].ok([], '');
  await Promise.all(pending);
  const more=p.more();
  assert.deepEqual(calls[1].args,['','']);
  calls[1].ok([item('')]);
  await more;
  assert.deepEqual(state(p),['','ready',[item('')],null,null]);
});

test('reset isolates new requests sharing a query and cursor with prior work', async () => {
  for (const fail of [false,true]) {
    const {p,calls}=fixture();
    const a=p.search('desk');
    p.reset();
    assert.deepEqual(state(p),[null,'idle',[],null,null]);
    const b=p.search('desk');
    if(fail) calls[0].reject(Error('stale')); else calls[0].ok([item('stale')],'old');
    await a;
    const joined=p.search('desk');
    assert.equal(calls.length,2);
    assert.deepEqual(state(p),['desk','loading',[],null,null]);
    calls[1].ok([item('new')],'next');
    await Promise.all([b,joined]);
    assert.deepEqual(state(p),['desk','ready',[item('new')],'next',null]);
  }
});

test('refresh supersedes an append and stale failures cannot break its retry', async () => {
  const {p,calls}=fixture();
  const first=p.search('q');
  calls[0].ok([item('a')],'next');
  await first;
  const append=p.more(), refresh=p.search('q');
  assert.deepEqual(calls[2].args,['q',null]);
  assert.deepEqual(state(p),['q','loading',[],null,null]);
  calls[2].reject(Error('fresh failure'));
  await refresh;
  calls[1].reject(Error('stale failure'));
  await append;
  assert.deepEqual(state(p),['q','error',[],null,'fresh failure']);
  const retry=p.retry();
  assert.deepEqual(calls[3].args,['q',null]);
  calls[3].ok([]);
  await retry;
  assert.deepEqual(state(p),['q','ready',[],null,null]);
});

test('sync append failure and retry preserve cursor, position and latest labels', async () => {
  const args=[];
  const p=createPager((q,c)=>{
    args.push([q,c]);
    if(args.length===1) return Promise.resolve({items:[item('__proto__','x'),item('b')],next:'n'});
    if(args.length===2) throw 17;
    return Promise.resolve({items:[item('b','B'),item('c'),item('__proto__','updated'),item('c','last')],next:null});
  });
  await p.retry(); await p.more();
  await p.search('x');
  await p.more();
  assert.deepEqual(state(p),['x','error',[item('__proto__','x'),item('b')],'n','17']);
  await p.more();
  const retry=p.retry(), joined=p.more();
  assert.deepEqual(state(p),['x','loading',[item('__proto__','x'),item('b')],'n',null]);
  await Promise.all([retry,joined]);
  assert.deepEqual(state(p),['x','ready',[item('__proto__','updated'),item('b','B'),item('c','last')],null,null]);
  await p.retry(); await p.more();
  assert.deepEqual(args,[['x',null],['x','n'],['x','n']]);
});

test('fetch objects and old snapshots remain detached across page merges', async () => {
  const {p,calls}=fixture();
  const original=[item('a','one'),item('a','two')];
  const q=p.search('q');
  calls[0].ok(original,'n');
  await q;
  assert.deepEqual(original,[item('a','one'),item('a','two')]);
  const a=p.snapshot(), b=p.snapshot();
  Reflect.set(original[1],'label','mutated');
  Reflect.set(a.items[0],'label','changed');
  Reflect.set(a.items,'length',0);
  assert.deepEqual(state(p),['q','ready',[item('a','two')],'n',null]);
  const more=p.more();
  calls[1].ok([item('a','new')]);
  await more;
  assert.equal(b.items.length,1);
  assert.equal(b.items[0].label,'two');
  assert.deepEqual(state(p),['q','ready',[item('a','new')],null,null]);
});
