import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {fixture,fixtureId,createPaymentSwitch} from './paymentSwitch.js';
import {assertNeonTarget,createHostedStorage,testHost,testRole,testDB,table} from './hostedNeonStore.js';

const owner={_id:'507f1f77bcf86cd799439011',email:'parent.one@example.test'};
const other={_id:'507f1f77bcf86cd799439022',email:'parent.two@example.test'};
async function setup(t){
  const sql=new PGlite();
  t.after(()=>sql.close());
  await sql.exec('CREATE SCHEMA renewal_payment_probe; CREATE TABLE '+table+' (run_id text PRIMARY KEY, rev integer NOT NULL, snapshot jsonb NOT NULL)');
  let enabled=true;
  const command=createHostedStorage({query:(s,p)=>sql.query(s,p),allow:()=>enabled});
  const runId=fixtureId();
  const call=async (action,rest={},sample=owner,id=runId)=>command(sample,{action,runId:id,...rest});
  const exported={load:async()=> (await call('load')).body.data,
    save:async(previous,row)=> assert.equal((await call('save',{previous,row})).status,200),
  };
  let row=fixture(runId), order, captured=false;
  const baseline={load:async()=>structuredClone(row),save:async(prev,next)=>{assert.equal(prev,row.rev);row=structuredClone(next);}};
  const gateway={create:async(amount)=>order={id:'order_QATEST',currency:'INR',amount,status:'created'},
    fetchStatus:async()=>({order:captured?{...order,status:'paid'}:order,
      attempts:captured?[{id:'pay_QATEST',order_id:order.id,status:'captured',currency:'INR',amount:order.amount}]:[]})};
  return {runId, call, sql, baseline, disable:()=>{enabled=false;}, capture:()=>{captured=true;},
    flow:createPaymentSwitch({mongo:baseline,postgres:exported,gateway,now:()=>new Date('2026-12-11T12:00:00.000Z')})};
}

test('Dedicated database pin rejects other hosts, databases, roles and non-verifying TLS',()=>{
  const uri='postgresql://'+testRole+':fake-password@'+testHost+'/'+testDB+'?sslmode=verify-full';
  assert.equal(assertNeonTarget(uri).ssl.rejectUnauthorized,true);
  for(const bad of [uri.replace(testHost,'example.com'),uri.replace(testRole,'owner'),uri.replace(testDB,'asan_migration'),uri.replace('verify-full','require'),uri+'&options=demo'])assert.throws(()=>assertNeonTarget(bad));
});

test('Existing parent gate: wrong account and disabled route perform no writes',async t=>{
  const x=await setup(t);
  assert.equal((await x.call('load',{},other)).status,404);
  assert.equal((await x.call('save',{previous:null,row:fixture(x.runId)},other)).status,404);
  x.disable();
  assert.equal((await x.call('counts')).status,404);
  assert.equal((await x.sql.query('SELECT run_id FROM '+table)).rows.length,0);
});

test('Provider recovery, retry, safe rollback and row cleanup with hosted storage contract',async t=>{
  const x=await setup(t);
  await x.flow.beginCheckout();
  await x.flow.switchTo('postgres');
  assert.deepEqual((await x.call('counts')).body.data,{bookings:1,payments:1,receipts:0});
  assert.equal((await x.call('load',{},owner,fixtureId())).body.data,null);
  const pending=(await x.call('load')).body.data;
  const replay=await x.call('save',{previous:null,row:pending});
  assert.equal(replay.status,409);
  assert.equal((await x.call('save',{previous:1,row:{...pending,personalData:'not allowed'}})).status,400);
  x.capture();
  const [first,retry]=await Promise.all([x.flow.recover(),x.flow.recover()]);
  assert.deepEqual(first,retry);
  assert.deepEqual((await x.call('counts')).body.data,{bookings:1,payments:1,receipts:1});
  assert.equal((await x.baseline.load()).payment.status,'ACTIVE');
  await x.flow.switchTo('mongo');
  assert.deepEqual(await x.baseline.load(),first);
  assert.equal((await x.call('cleanup')).status,200);
  assert.deepEqual((await x.call('counts')).body.data,{bookings:0,payments:0,receipts:0});
});
