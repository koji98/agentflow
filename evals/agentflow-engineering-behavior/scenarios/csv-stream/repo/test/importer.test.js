import test from 'node:test';
import assert from 'node:assert/strict';
import {createImporter} from '../src/importer.js';

test('import a header and a quoted product description across chunks', () => {
  const reader = createImporter();
  const [header] = reader.push('sku,name\nA,"Extra,');
  assert.equal(header.type,'header');
  assert.deepEqual(header.fields,['sku','name']);
  const [row] = reader.push(' large"\n');
  assert.equal(row.type,'row');
  assert.equal(row.record,2);
  assert.deepEqual({...row.values},{sku:'A',name:'Extra, large'});
  assert.deepEqual(reader.finish(),[]);
});

test('width errors leave later products readable', () => {
  const r = createImporter();
  const events = r.push('sku,price\nB\nC,2');
  assert.equal(events[1].code,'width');
  const [row] = r.finish();
  assert.equal(row.record,3);
  assert.equal(row.values.price,'2');
});

test('an unfinished quoted record fails when the stream ends', () => {
  const r = createImporter();
  assert.equal(r.push('item\n"large').length,1);
  assert.equal(r.finish()[0].code,'unclosed');
});
