import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {rehearsalRowCount,runBookingFlow} from './bookingFlow.js';

const PARENT='507f1f77bcf86cd799439011';
async function fixture(t){
  const db=new PGlite();
  t.after(()=>db.close());
  for(const name of ['schema.sql','renewal-schema.sql']){
    await db.exec(await readFile(new URL(name,import.meta.url),'utf8'));
  }
  return db;
}
const EXIT=Symbol('rollback fixture');
async function rollback(db,callback){
  let result;
  try{
    await db.transaction(async client=>{result=await callback(client);throw EXIT;});
  } catch(e){if(e!==EXIT)throw e;}
  return result;
}

test('school monthly quote, driver assignment, simulator checkout, renewal and both receipts',async t=>{
  const db=await fixture(t);
  const report=await rollback(db,client=>runBookingFlow({db:client,parentId:PARENT}));
  assert.equal(report.scope,'school-monthly-only');
  assert.equal(report.gateway,'in-process-simulator');
  assert.equal(report.checks.length,9);
  assert.equal(await rehearsalRowCount(db),0);
});
test('unexpected checkout stage failure rolls back all fixture rows',async t=>{
  const db=await fixture(t);
  await assert.rejects(rollback(db,client=>runBookingFlow({db:client,parentId:PARENT,beforeRenew(){throw Error('simulated fixture interruption');}})),/simulated fixture interruption/);
  assert.equal(await rehearsalRowCount(db),0);
});
test('only the known fictional Parent accounts can run the flow',async t=>{
  const db=await fixture(t);
  await assert.rejects(rollback(db,client=>runBookingFlow({db:client,parentId:'ffffffffffffffffffffffff'})),e=>e.status===401);
  assert.equal(await rehearsalRowCount(db),0);
});
