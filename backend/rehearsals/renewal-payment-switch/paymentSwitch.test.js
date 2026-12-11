import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openMongo,openPg} from './fixtureStores.js';
import {fixture,fixtureId,createPaymentSwitch,razorpayTestProvider} from './paymentSwitch.js';

const binary=process.env.ASAN_TEST_MONGOD;
const settledAt='2026-12-31T08:14:11.000Z';
async function setup(t){
  const id=fixtureId();
  const pg=await openPg(id);
  t.after(()=>pg.close());
  const mongo=await openMongo(id,binary);
  t.after(()=>mongo.close());
  await mongo.save(null,fixture(id));
  let paid=false,conflict=false,order,captures=0,orders=0;
  const gateway={
    async create(amount){orders++;return order={id:'order_QARENEWAL',amount,currency:'INR',status:'created'};},
    async fetchStatus(id){
      assert.equal(id,order.id);
      if(!paid)return {order,attempts:[]};
      captures++;
      return {order:{...order,status:'paid'},attempts:[{id:'pay_QARENTEST',order_id:id,currency:'INR',amount:order.amount+(conflict?100:0),status:'captured'}]};
    }
  };
  return {mongo,pg,gateway,simulateCapture:()=>{paid=true;},wrongAmount:()=>{conflict=true;},
    counts:()=>({orders,captures}),flow:createPaymentSwitch({mongo,postgres:pg,gateway,now:()=>new Date(settledAt)})};
}

test('One checkout starts on scratch Mongo; captured status appears on PostgreSQL and survives reconciled rollback', {skip:!binary,timeout:90000},async t=>{
  const x=await setup(t);
  const before=await x.flow.beginCheckout();
  const repeat=await x.flow.beginCheckout();
  assert.deepEqual(before,repeat);assert.equal(x.counts().orders,1);
  assert.deepEqual(await x.mongo.rowCounts(),{bookings:1,payments:1,receipts:0});
  assert.equal(await x.flow.switchTo('postgres'),'postgres');
  assert.equal((await x.flow.recover()).booking.status,'awaiting_payment');
  x.simulateCapture(); // This local unit test is not a Razorpay sandbox payment.
  const recovered=await Promise.all(Array.from({length:8},()=>x.flow.recover()));
  recovered.forEach(state=>assert.deepEqual(state,recovered[0]));
  const active=recovered[0];
  assert.equal(active.booking.status,'active');assert.equal(active.payment.status,'PAID');assert.equal(active.receipt.paidAt,settledAt);
  assert.equal(active.booking.serviceEndsAt,'2027-01-31T08:14:11.000Z');
  assert.equal(x.counts().captures,1);
  assert.deepEqual(await x.pg.rowCounts(),{bookings:1,payments:1,receipts:1});
  assert.equal((await x.mongo.load()).payment.status,'ACTIVE','an app rollback alone would leave the old database unpaid');
  assert.equal(await x.flow.switchTo('mongo'),'mongo');
  assert.deepEqual(await x.mongo.load(),active);
  assert.deepEqual((await x.flow.recover()).receipt,active.receipt);
  assert.deepEqual(await x.mongo.rowCounts(),{bookings:1,payments:1,receipts:1});
  assert.equal(x.counts().captures,1);
});

test('The rollback pauses instead of overwriting a destination with an independent change', {skip:!binary,timeout:90000},async t=>{
  const x=await setup(t);
  await x.flow.beginCheckout();await x.flow.switchTo('postgres');
  x.simulateCapture();await x.flow.recover();
  const copy=await x.mongo.load();
  await x.mongo.save(copy.rev,{...copy,rev:copy.rev+1});
  await assert.rejects(x.flow.switchTo('mongo'),/Unexpected destination changes/);
  assert.equal((await x.flow.state()).database,'postgres');
  assert.equal((await x.pg.load()).payment.status,'PAID');
  assert.equal((await x.mongo.load()).payment.status,'ACTIVE');
});

test('A mismatched captured amount leaves the pending booking unchanged and issues no receipt',{skip:!binary,timeout:90000},async t=>{
  const x=await setup(t);
  await x.flow.beginCheckout();await x.flow.switchTo('postgres');
  x.simulateCapture();x.wrongAmount();
  await assert.rejects(x.flow.recover(),/amount or currency/);
  assert.equal((await x.pg.load()).booking.status,'awaiting_payment');
  assert.deepEqual(await x.pg.rowCounts(),{bookings:1,payments:1,receipts:0});
});

test('Razorpay adapter rejects live keys and limits requests to the explicit sandbox order and status operations',async()=>{
  const used=[];
  const send=(url,opts)=>{
    assert.equal(opts.redirect,'error');
    used.push([url,opts.method]);
    return {ok:true,json:async()=>url.endsWith('/payments')?{items:[]}:{id:'order_QARENEWAL',amount:149900,currency:'INR',status:'created'}};
  };
  assert.throws(()=>razorpayTestProvider({keyId:'rzp_live_rejected',keySecret:'fictional-key',send}),/live keys/);
  const p=razorpayTestProvider({keyId:'rzp_test_QAONLY',keySecret:'fictional-key',send});
  await p.create(149900,fixtureId());await p.fetchStatus('order_QARENEWAL');
  assert.deepEqual(used,[['https://api.razorpay.com/v1/orders','POST'],
    ['https://api.razorpay.com/v1/orders/order_QARENEWAL','GET'],
    ['https://api.razorpay.com/v1/orders/order_QARENEWAL/payments','GET']]);
});
