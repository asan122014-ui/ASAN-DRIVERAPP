import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {confirmedRazorpayPayment,monthEnd,monthlyAmount} from './rules/paymentRules.js';
import {quoteForDistance} from './rules/bookingPricing.js';

export const fixtureId=()=> 'qa-'+randomUUID();
const idRule=/^qa-[a-f0-9-]{36}$/;
export function fixture(runId){
  assert.match(runId,idRule);
  const route={distanceKm:2};
  const workingDays=22;
  return {runId,rev:0,booking:{id:runId+'-renewal',parentId:'qa-parent',driverId:'QA-DRIVER',status:'awaiting_payment',
      route,quote:quoteForDistance(route.distanceKm,'AUTO',1,workingDays)},payment:null,receipt:null};
}

export function paymentSnapshotIsValid(row){
  assert.match(row.runId,idRule);
  assert.equal(row.booking.id,row.runId+'-renewal');
  assert.equal(row.booking.parentId,'qa-parent');
  assert.equal(row.booking.driverId,'QA-DRIVER');
  assert.ok(Number.isSafeInteger(row.rev)&&row.rev>=0);
  const paid=row.payment?.status==='PAID';
  assert.equal(row.booking.status,paid?'active':'awaiting_payment');
  if(row.payment){
    assert.equal(row.payment.environment,'sandbox');
    assert.equal(row.payment.provider,'razorpay');
    assert.equal(row.payment.amount,monthlyAmount(row.booking));
    assert.match(row.payment.orderId,/^order_[A-Za-z0-9]+$/);
  }
  if(paid){
    assert.ok(row.receipt);
    assert.equal(row.payment.paymentId,row.receipt.paymentId);
    assert.equal(row.payment.orderId,row.receipt.orderId);
    assert.equal(row.receipt.amountPaise,Math.round(row.payment.amount*100));
    assert.equal(row.receipt.currency,'INR');
    assert.equal(row.receipt.bookingId,row.booking.id);
    assert.equal(row.receipt.paidAt,row.booking.paidAt);
    assert.equal(row.booking.serviceStartsAt,row.booking.paidAt);
    assert.equal(row.booking.serviceEndsAt,monthEnd(row.booking.paidAt).toISOString());
  }else assert.equal(row.receipt,null);
}

export function createPaymentSwitch({mongo,postgres,gateway,now=()=>new Date()}){
  let active='mongo';
  let serial=Promise.resolve();
  const dbs={mongo,postgres};
  const checkpoint={mongo:null,postgres:null};
  function exclusive(action){
    const next=serial.then(action);
    serial=next.catch(()=>{});
    return next;
  }
  async function requireCurrent(){
    const row=await dbs[active].load();
    paymentSnapshotIsValid(row);
    return row;
  }
  return {
    state:()=>exclusive(async()=>({database:active,row:await requireCurrent()})),
    beginCheckout:()=>exclusive(async()=>{
      const row=await requireCurrent();
      if(row.payment) return row;
      assert.equal(row.booking.status,'awaiting_payment');
      const amount=monthlyAmount(row.booking);
      assert.equal(row.booking.quote.totalMonthly,amount);
      const order=await gateway.create(Math.round(amount*100),row.runId);
      assert.match(order.id,/^order_[A-Za-z0-9]+$/);
      assert.equal(order.currency,'INR');
      assert.equal(order.amount,Math.round(amount*100));
      assert.notEqual(order.status,'paid');
      const saved={...row,rev:row.rev+1,payment:{provider:'razorpay',environment:'sandbox',orderId:order.id,amount,status:'ACTIVE'}};
      paymentSnapshotIsValid(saved);
      await dbs[active].save(row.rev,saved);
      return saved;
    }),
    switchTo:destination=>exclusive(async()=>{
      if(!Object.hasOwn(dbs,destination))throw Error('Unknown test database');
      if(destination===active)return active;
      const row=await requireCurrent();
      const previous=await dbs[destination].load();
      // Drivers and payments are paused in this single-process rehearsal. Don't
      // activate a side that was independently edited after the last snapshot.
      assert.deepEqual(previous,checkpoint[destination],'Unexpected destination changes; switch stopped');
      await dbs[destination].save(previous?.rev??null,row);
      assert.deepEqual(await dbs[destination].load(),row);
      checkpoint[active]=row;
      active=destination;
      return active;
    }),
    recover:()=>exclusive(async()=>{
      const row=await requireCurrent();
      if(!row.payment||row.payment.status==='PAID')return row;
      // This follows the existing signed-in status recovery path, not a
      // browser checkout callback. The provider is authoritative for capture.
      const {order,attempts}=await gateway.fetchStatus(row.payment.orderId);
      const captured=confirmedRazorpayPayment(order,attempts,row.payment);
      if(order.status==='paid'&&!captured)throw Error('Captured payment did not match the booking amount or currency');
      if(!captured)return row;
      assert.match(captured.id,/^pay_[A-Za-z0-9]+$/);
      const paidAt=now().toISOString();
      const next={...row,rev:row.rev+1,
        booking:{...row.booking,paidAt,serviceStartsAt:paidAt,serviceEndsAt:monthEnd(paidAt).toISOString(),status:'active'},
        payment:{...row.payment,status:'PAID',paymentId:captured.id,paidAt},
        receipt:{bookingId:row.booking.id,paymentId:captured.id,orderId:order.id,amountPaise:order.amount,currency:order.currency,paidAt}};
      paymentSnapshotIsValid(next);
      await dbs[active].save(row.rev,next);
      return next;
    })
  };
}

export function razorpayTestProvider({keyId,keySecret,send=fetch}){
  if(typeof keyId!=='string'|| !/^rzp_test_[a-zA-Z0-9]+$/.test(keyId)||typeof keySecret!=='string'||keySecret.trim().length<10) {
    throw Error('A Razorpay Test Mode key pair is required; live keys are refused');
  }
  const auth='Basic '+Buffer.from(keyId+':'+keySecret).toString('base64');
  async function request(path,body){
    const response=await send('https://api.razorpay.com/v1/orders'+path,{
      credentials:'omit',redirect:'error',signal:AbortSignal.timeout(15_000),
      method:body?'POST':'GET',headers:{authorization:auth,...(body?{'content-type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{})
    });
    if(!response.ok) throw Error('Razorpay Test Mode request did not succeed (HTTP '+response.status+')');
    return response.json();
  }
  return {
    keyId,
    create:(amount,receipt)=>{
      assert.match(receipt,idRule);
      assert.ok(Number.isSafeInteger(amount)&&amount>=100);
      return request('',{amount,currency:'INR',receipt,partial_payment:false});
    },
    async fetchStatus(orderId){
      assert.match(orderId,/^order_[A-Za-z0-9]+$/);
      const [order,attempts]=await Promise.all([request('/'+orderId),request('/'+orderId+'/payments')]);
      assert.ok(Array.isArray(attempts.items));
      return {order,attempts:attempts.items};
    }
  };
}
