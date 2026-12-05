import test from 'node:test';
import assert from 'node:assert/strict';
import {createPager} from '../src/pager.js';
const item = (id,label=id) => ({id,label});

test('new search replaces the displayed query and loads pages by cursor', async () => {
  const calls=[];
  const p=createPager(async (q,cursor)=>{
    calls.push([q,cursor]);
    return cursor===null ? {items:[item('a')],next:'p2'} : {items:[item('a','new'),item('b')],next:null};
  });
  assert.equal(p.snapshot().status,'idle');
  const pending=p.search('desk');
  assert.equal(p.snapshot().status,'loading');
  await pending;
  await p.more();
  await p.more();
  assert.deepEqual(calls,[['desk',null],['desk','p2']]);
  assert.deepEqual(p.snapshot().items.map(x=>x.label),['new','b']);
});

test('retry can recover a failed search', async () => {
  let tries=0;
  const p=createPager(async () => {
    if(!tries++) throw Error('offline');
    return {items:[],next:null};
  });
  await p.search('pen');
  assert.equal(p.snapshot().error,'offline');
  await p.retry();
  assert.equal(p.snapshot().status,'ready');
  assert.equal(p.snapshot().error,null);
});

test('late first page cannot replace a newer search', async () => {
  const pending=[];
  const p=createPager(()=>new Promise(r=>pending.push(r)));
  const a=p.search('a'), b=p.search('b');
  pending[1]({items:[item('b')],next:null});
  await b;
  pending[0]({items:[item('a')],next:null});
  await a;
  assert.equal(p.snapshot().items[0].id,'b');
});
