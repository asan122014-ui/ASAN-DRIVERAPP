import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import Booking from '../../../models/Booking.js';
import BookingPayment from '../../../models/BookingPayment.js';
import Child from '../../../models/Child.js';
import Parent from '../../../models/Parent.js';
import Notification from '../../../models/Notification.js';
import DriverPayout from '../../../models/DriverPayout.js';
import ChildLocationChangeRequest from '../../../models/ChildLocationChangeRequest.js';
import verifyParent from '../../../middleware/verifyParent.js';
import {registerParentBookingRoutes} from '../../../routes/parentBookingRoutes.js';
import {quoteForDistance} from '../../../services/bookingPricing.js';
import {adaptPayments} from './paymentPg.js';

function simulatedGateway(){
  let count=0;
  const state=new Map(), refunds=[];
  const orderOf=id=>{assert.ok(state.has(id),'Fictional order only');return state.get(id);};
  const client={orders:{
    async create({amount,currency,partial_payment}){assert.equal(currency,'INR');assert.equal(partial_payment,false);const id='order_QAFixture'+(++count);
      const entity={id,amount,currency,status:'created'};state.set(id,{entity,items:[]});return {...entity};},
    async fetch(id){return {...orderOf(id).entity};},
    async fetchPayments(id){return {items:structuredClone(orderOf(id).items)};},
  },payments:{async refund(id,{amount}){assert.match(id,/^pay_QAFixture/);refunds.push({id,amount});}}};
  return {client,get count(){return count;},refunds,set(id,status,{amountDelta=0,currency='INR'}={}){
    const order=orderOf(id);
    order.entity.status=status==='captured'?'paid':'attempted';
    const capture={status,id:id.replace('order_','pay_'),order_id:id,currency,amount:order.entity.amount+amountDelta};
    order.items=[capture];return capture;
  }};
}

export async function exercisePayments(t,db,{realProvider=null}={}){
  const qa=adaptPayments(db), gateway=simulatedGateway();
  const originalJWT=process.env.JWT_SECRET, secret=randomBytes(32).toString('hex');
  process.env.JWT_SECRET=secret;
  t.after(()=>{if(originalJWT===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=originalJWT;});
  let provider={client:gateway.client,keyId:'rzp_test_local_fixture',keySecret:'fixture_not_an_account_secret'};
  t.mock.module('../../../services/razorpayService.js',{namedExports:{
    razorpayConfig:()=>{assert.match(provider.keyId,/^rzp_test_/);return {keyId:provider.keyId,keySecret:provider.keySecret,mode:'sandbox'};},
    razorpayClient:()=>{assert.match(provider.keyId,/^rzp_test_/);return provider.client;},
  }});
  const delivered=[];
  t.mock.module('../../../services/bookingNotifications.js',{namedExports:{
    deliverBookingNotice:async record=>{delivered.push(record._id);},
  }});
  for(const [model,kind] of [[Booking,'booking'],[BookingPayment,'payment'],[Child,'child'],[Parent,'parent'],
    [Notification,'notice'],[DriverPayout,'payout'],[ChildLocationChangeRequest,'location']]){
    for(const [method,replacement] of Object.entries(qa.model(kind)))t.mock.method(model,method,replacement);
  }
  t.mock.method(mongoose,'startSession',qa.startSession);

  const {default:paymentRouter}=await import('../../../routes/bookingPaymentRoutes.js');
  const app=express();
  app.use(express.json());
  app.use('/api/booking-payments',paymentRouter);
  const bookingRouter=express.Router();
  registerParentBookingRoutes(bookingRouter,{verifyParent,listParentBookings:qa.listParentBookings,renewBooking:async()=>{throw Error('Not part of payment QA');}});
  app.use('/api/bookings',bookingRouter);

  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  const parent=await qa.put('parent',{isActive:true,accountSource:'individual'});
  const other=await qa.put('parent',{isActive:true,accountSource:'individual'});
  const buyerToken=jwt.sign({id:parent._id,tokenType:'parent',sv:0},secret,{expiresIn:'15m'});
  const otherToken=jwt.sign({id:other._id,tokenType:'parent',sv:0},secret,{expiresIn:'15m'});
  async function request(path,{method='GET',token=buyerToken}={}){
    const headers=token?{Authorization:'Bearer '+token}:{};
    const res=await fetch(base+path,{method,headers,signal:AbortSignal.timeout(25000)});
    return {http:res.status,body:await res.json()};
  }
  const url=(id,action='')=>'/api/booking-payments/'+id+(action?'/'+action:'');
  const checkout=b=>request(url(b._id,'order'),{method:'POST'});
  const status=b=>request(url(b._id,'status'));
  const payRows=async b=>(await qa.all('payment')).filter(p=>p.bookingId===b._id);
  const booking=async b=>qa.model('booking').findById(b._id);
  const distanceKm=1.75;
  const newBooking=async(input={})=>{
    const child=await qa.put('child',{parentId:parent._id,name:'QA Child'});
    return qa.put('booking',{parentId:parent._id,childId:child._id,child:{name:'QA Child'},route:{distanceKm},
      status:'awaiting_payment',assignedDriverId:'ASAN-QA-ONLY',quote:quoteForDistance(distanceKm,'AUTO',1,26),...input});
  };

  let b,orderId,capture;
  await t.test('simultaneous order requests use the server price and create one order',async()=>{
    b=await newBooking({renewedFromBookingId:'aaaaaaaaaaaaaaaaaaaaaaaa'});
    const results=await Promise.all(Array.from({length:6},()=>checkout(b)));
    const valid=results.filter(r=>r.http===200);
    assert.ok(valid.length>=1);assert.ok(results.every(r=>[200,409].includes(r.http)));
    orderId=valid[0].body.data.order_id;
    assert.equal(new Set(valid.map(x=>x.body.data.order_id)).size,1);
    assert.equal(valid[0].body.data.amount,Math.round(b.quote.totalMonthly*100));
    assert.equal(valid[0].body.data.currency,'INR');
    assert.equal(gateway.count,1);
    assert.equal((await payRows(b)).length,1);
    assert.equal((await request(url(b._id,'order'),{method:'POST',token:otherToken})).http,404);
    const notReady=await newBooking({assignedDriverId:''});
    assert.equal((await checkout(notReady)).http,409);
    const priceChanged=await newBooking({quote:{...b.quote,totalMonthly:b.quote.totalMonthly+10}});
    assert.equal((await checkout(priceChanged)).http,409);
    assert.equal(gateway.count,1);
  });
  await t.test('declined and authorized-only attempts never activate a ride or produce a receipt',async()=>{
    gateway.set(orderId,'failed');
    assert.deepEqual((await status(b)).body.data,{paid:false,status:'FAILED'});
    const retry=await checkout(b);
    assert.equal(retry.body.data.order_id,orderId);
    assert.equal(gateway.count,1);
    gateway.set(orderId,'authorized');
    assert.deepEqual((await status(b)).body.data,{paid:false,status:'PENDING'});
    assert.equal((await checkout(b)).http,409);
    assert.equal((await booking(b)).status,'awaiting_payment');
    assert.equal((await request('/api/bookings/mine')).body.data.filter(x=>x.paymentId?.status==='PAID').length,0);
  });
  await t.test('provider settlement must match the stored price and INR',async()=>{
    gateway.set(orderId,'captured',{amountDelta:1});
    assert.equal((await status(b)).http,500);
    gateway.set(orderId,'captured',{currency:'USD'});
    assert.equal((await status(b)).http,500);
    assert.equal((await booking(b)).status,'awaiting_payment');
    assert.equal((await payRows(b))[0].status,'PENDING');
  });
  await t.test('a failed database write rolls back activation, billing and payout records',async()=>{
    capture=gateway.set(orderId,'captured');
    qa.failNotices(true);
    let result;try{result=await status(b);}finally{qa.failNotices(false);}
    assert.equal(result.http,500);
    assert.equal((await booking(b)).status,'awaiting_payment');
    assert.equal((await payRows(b))[0].status,'PENDING');
    assert.equal((await qa.all('payout')).length,0);
    assert.equal((await qa.all('notice')).length,0);
    assert.equal(delivered.length,0);
  });
  await t.test('closing checkout still allows concurrent polls to recover one payment',async()=>{
    const results=await (db.race?db.race(4,()=>Promise.all(Array.from({length:4},()=>status(b)))):
       Promise.all(Array.from({length:4},()=>status(b))));
    for(const result of results)assert.deepEqual(result,{http:200,body:{success:true,data:{paid:true,status:'PAID'}}});
    const [paid]=await payRows(b);
    assert.equal(paid.paymentId,capture.id);
    assert.equal((await booking(b)).status,'active');
    assert.equal((await qa.model('child').findById(b.childId)).activeBookingId,b._id);
    assert.equal((await qa.all('payout')).length,2);
    assert.equal((await qa.all('payout')).reduce((n,x)=>n+Math.round(x.amount*100),0),Math.round(b.quote.distanceCharge*100));
    assert.equal((await qa.all('notice')).length,2);
    assert.equal(delivered.length,2);
    assert.equal(gateway.count,1);
  });
  await t.test('billing and receipt read use the captured amount once, for the owner only',async()=>{
    const list=await request('/api/bookings/mine');
    assert.equal(list.http,200);
    const paid=list.body.data.filter(x=>x.paymentId?.status==='PAID'); // Parent Billing selection for ride payments.
    assert.equal(paid.length,1);
    assert.equal(paid[0]._id,b._id);
    assert.equal(paid[0].paymentId.paymentId,capture.id);
    assert.equal(paid[0].paymentId.amount,b.quote.totalMonthly);
    const receipt=await request(url(b._id));
    assert.equal(receipt.http,200);
    assert.equal(receipt.body.data.monthlyRide.amountPaid,b.quote.totalMonthly);
    assert.equal(receipt.body.data.monthlyRide.paymentId,capture.id);
    assert.equal(receipt.body.data.payment.currency,'INR');
    assert.ok(Number.isFinite(Date.parse(receipt.body.data.monthlyRide.paidAt)));
    assert.equal((await request(url(b._id),{token:otherToken})).http,404);
    assert.equal((await request(url(b._id,'status'),{token:otherToken})).http,404);
    assert.deepEqual((await request('/api/bookings/mine',{token:otherToken})).body.data,[]);
    assert.equal((await request(url(b._id),{token:''})).http,401);
  });

  if(realProvider)await t.test('Razorpay Test Mode capture recovers into the same booking and receipt APIs',async()=>{
    assert.match(realProvider.keyId,/^rzp_test_/);
    provider=realProvider;
    const fresh=await newBooking({renewedFromBookingId:'bbbbbbbbbbbbbbbbbbbbbbbb'});
    const order=await checkout(fresh);
    assert.equal(order.http,200);
    await realProvider.completeCheckout(order.body.data);
    assert.deepEqual((await status(fresh)).body.data,{paid:true,status:'PAID'});
    assert.deepEqual((await status(fresh)).body.data,{paid:true,status:'PAID'});
    const list=(await request('/api/bookings/mine')).body.data;
    assert.equal(list.filter(x=>x._id===fresh._id&&x.paymentId?.status==='PAID').length,1);
    const receipt=(await request(url(fresh._id))).body.data.monthlyRide;
    assert.match(receipt.paymentId,/^pay_/);
    assert.equal(receipt.amountPaid,fresh.quote.totalMonthly);
    assert.equal((await payRows(fresh)).length,1);
  });
}
