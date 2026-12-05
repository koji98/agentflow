import test from 'node:test';
import assert from 'node:assert/strict';
import { createImporter } from '../src/importer.js';

function read(events) {
  assert.ok(Array.isArray(events));
  return events.map(e=>{
    if(e.type==='row') return [e.type,e.record,{...e.values}];
    if(e.type==='header') return [e.type,e.record,e.fields];
    return [e.type,e.record,e.code];
  });
}
function parse(chunks) {
  const s = createImporter();
  const events = chunks.flatMap(chunk=>read(s.push(chunk)));
  events.push(...read(s.finish()));
  assert.deepEqual(s.finish(),[]);
  assert.deepEqual(s.push('late\n'),[]);
  return events;
}

test('logical output survives every possible single split and tiny chunks', () => {
  const data='\uFEFF"k",v\r\n1,"a\r\nb,""c"""\r2\n3,\r\n4,\uFEFFé';
  const expected=[
    ['header',1,['k','v']],
    ['row',2,{k:'1',v:'a\r\nb,"c"'}],
    ['error',3,'width'],
    ['row',4,{k:'3',v:''}],
    ['row',5,{k:'4',v:'\uFEFFé'}],
  ];
  for(let i=0;i<=data.length;i++)
    assert.deepEqual(parse([data.slice(0,i),'',data.slice(i)]),expected,'split '+i);
  assert.deepEqual(parse(['',...data]),expected);
});

test('CR emits immediately and the paired LF never produces a blank row', () => {
  const s=createImporter();
  assert.deepEqual(read(s.push('x\r')),[['header',1,['x']]]);
  assert.deepEqual(read(s.push('\n\r')),[['row',2,{x:''}]]);
  assert.deepEqual(read(s.push('')) ,[]);
  assert.deepEqual(read(s.push('\n"z"\r')),[['row',3,{x:'z'}]]);
  assert.deepEqual(read(s.finish()),[]);
});

test('invalid syntax stops mid-chunk without losing previously emitted rows', () => {
  for (const bad of ['oops"','"ok" ']) {
    const s=createImporter();
    assert.deepEqual(read(s.push('col\nx\n'+bad)),[
      ['header',1,['col']], ['row',2,{col:'x'}], ['error',3,'syntax']
    ]);
    assert.deepEqual(s.push('\nvalid\n'),[]);
    assert.deepEqual(s.finish(),[]);
  }
  assert.deepEqual(parse(['head\nx"\ny\n']),[['header',1,['head']],['error',2,'syntax']]);
});

test('empty input, final fields and header validation have distinct outcomes', () => {
  assert.deepEqual(parse(['','','\uFEFF','']),[]);
  for(const input of ['\n','a,','a,"a"\nx,y','""'])
    assert.deepEqual(parse([input]),[['error',1,'header']]);
  assert.deepEqual(parse(['a,b\n"",']),[['header',1,['a','b']],['row',2,{a:'',b:''}]]);
  assert.deepEqual(parse(['col\n"a""']),[['header',1,['col']],['error',2,'unclosed']]);
});

test('consumer changes to emitted fields cannot rename columns or affect another feed', () => {
  const a=createImporter(), b=createImporter();
  const fields=['__proto__','constructor',' x '];
  const [h]=a.push(fields.join(',')+'\n');
  assert.deepEqual(h.fields,fields);
  Reflect.set(h.fields,0,'different');
  assert.deepEqual(read(b.push('a,b\n')),[['header',1,['a','b']]]);
  const [row]=a.push('v,w, t \n');
  assert.deepEqual({...row.values},{['__proto__']:'v',constructor:'w',' x ':' t '});
  Reflect.set(row.values,'constructor','other');
  assert.deepEqual(read(b.push('1,2\n')),[['row',2,{a:'1',b:'2'}]]);
  assert.equal(a.push('a,n,c\n')[0].values.constructor,'n');
});
