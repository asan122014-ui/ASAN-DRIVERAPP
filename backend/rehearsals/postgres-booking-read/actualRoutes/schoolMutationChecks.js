import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import mongoose from 'mongoose';
import Parent from '../../../models/Parent.js';
import AuthSession from '../../../models/AuthSession.js';
import verifyParent from '../../../middleware/verifyParent.js';
import {quoteForDistance} from '../../../services/bookingPricing.js';
import {createBookingPgAdapter} from './postgresAdapter.js';
import {schoolQaRouter} from './schoolMutationPg.js';

const identifier=n=>n.toString(16).padStart(24,'0');
const own=identifier(100), other=identifier(101), institute=identifier(102), rollback=identifier(103), base=identifier(104);
const shared={name:'Sample Rider',age:11,school:'Fictional School',grade:'6',gender:'',section:''};
const route={pickup:'Sample Point A',dropoff:'Sample Point B',pickupTime:'07:30',schoolPickupTime:'15:30',
  pickupCoordinates:{lat:0.1,lng:0.1},dropoffCoordinates:{lat:0.2,lng:0.2},distanceKm:2,durationMinutes:9};
const payload=(extra={})=>({child:shared,route,driverChoice:'new',
  quote:{...quoteForDistance(2,'AUTO',1,22),expiresAt:new Date(Date.now()+900000).toISOString()},...extra});

export async function exerciseRoutes(t,db){
  assert.equal(mongoose.connection.readyState,0,'Never connect MongoDB in this QA process');
  mongoose.set('bufferCommands',false);
  const saved=process.env.JWT_SECRET, find=Parent.findById, exists=AuthSession.exists;
  process.env.JWT_SECRET=randomBytes(32).toString('hex');
  t.after(()=>{Parent.findById=find;AuthSession.exists=exists;if(saved===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=saved;});
  const a=createBookingPgAdapter(db);
  Parent.findById=a.loadParent;AuthSession.exists=a.sessionExists;
  const tokens=new Map();
  for(const [idx,id] of [own,other,institute,rollback,base].entries()){
    const sid=identifier(200+idx);
    await a.insertFixture('parent',{_id:id,name:'QA Parent '+idx,isActive:true,accountSource:id===institute?'institute':'app',sessionVersion:0});
    await a.insertFixture('session',{_id:sid,accountId:id,kind:'parent',revokedAt:null});
    tokens.set(id,jwt.sign({id,sid,sv:0,tokenType:'parent'},process.env.JWT_SECRET,{algorithm:'HS256',expiresIn:'5m'}));
  }
  await a.insertFixture('driver',{_id:identifier(300),driverId:'ASAN-QA-ONLY',status:'approved',accountSource:'app'});
  let fail='', recovered=false;
  const app=express();app.use(express.json({limit:'8kb'}));
  app.use('/api/bookings',schoolQaRouter(db,verifyParent,{failAt:x=>x===fail,gateway:()=>({paid:recovered})}));
  app.use('/qa/baseline',schoolQaRouter(db,verifyParent,{harden:false}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  async function request(path,{owner,method='POST',body,prefix='/api/bookings'}={}){
    const headers={...(owner?{authorization:'Bearer '+tokens.get(owner)}:{}),...(body?{'content-type':'application/json'}:{})};
    const result=await fetch('http://127.0.0.1:'+server.address().port+prefix+path,{method,headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)});
    return {code:result.status,body:await result.json()};
  }
  const book=(owner,body=payload(),prefix)=>request('/request',{owner,body,prefix});
  const cancel=(owner,id)=>request('/mine/'+id+'/cancel',{owner,method:'PUT'});
  const list=(kind,parent)=>a.selectFixtures(kind,{parentId:parent});
  let booked, originalRequest;
  await t.test('current creation handler alone creates duplicates for new-driver repeat submissions',async()=>{
    const x=await book(base,payload(),'/qa/baseline'), y=await book(base,payload(),'/qa/baseline');
    assert.equal(x.code,201);
    assert.equal(y.code,201);
    assert.notEqual(x.body.data.booking._id,y.body.data.booking._id);
    assert.equal((await list('booking',base)).length,2);
  });
  await t.test('parent/institute guards and fare and expiry checks write no bookings',async()=>{
    assert.equal((await book(undefined)).code,401);
    assert.equal((await book(institute)).code,403);
    const tampered=payload();tampered.quote.totalMonthly=1;
    assert.equal((await book(own,tampered)).code,409);
    const expired=payload();expired.quote.expiresAt='2024-01-01T00:00:00.000Z';
    assert.equal((await book(own,expired)).code,400);
    assert.equal((await list('booking',own)).length,0);
  });
  await t.test('eight concurrent submissions create one booking, one request and no payment',async()=>{
    const run=()=>Promise.all(Array.from({length:8},()=>book(own)));
    const results=db.race?await db.race(8,run):await run();
    assert.equal(results.filter(x=>x.code===201).length,1);
    assert.equal(results.filter(x=>x.code===200).length,7);
    assert.equal(new Set(results.map(x=>x.body.data.booking._id)).size,1);
    booked=results[0].body.data.booking._id;
    originalRequest=results[0].body.data.request._id;
    assert.equal((await list('request',own)).length,1);
    assert.equal((await list('child',own)).length,1);
    assert.equal((await list('payment',own)).length,0);
  });
  await t.test('a different trip can be booked and the existing-driver request remains pending',async()=>{
    const distinct=await book(own,payload({driverChoice:'existing',requestedDriverId:'ASAN-QA-ONLY',route:{...route,pickupTime:'08:30'}}));
    assert.equal(distinct.code,201);
    assert.equal(distinct.body.data.booking.status,'awaiting_driver');
    assert.equal(distinct.body.data.request.requestType,'existing_driver');
    assert.notEqual(distinct.body.data.booking._id,booked);
    assert.equal((await list('child',own)).length,1);
  });
  await t.test('save failure rolls back the new child, booking and driver request',async()=>{
    fail='before_request';
    try{assert.equal((await book(rollback)).code,500);}finally{fail='';}
    for(const kind of ['child','booking','request','payment'])assert.equal((await list(kind,rollback)).length,0);
  });
  await t.test('another parent cannot cancel; a forced late write failure undoes the cancellation',async()=>{
    assert.equal((await cancel(other,booked)).code,404);
    fail='before_cancel_commit';
    try{assert.equal((await cancel(own,booked)).code,500);}finally{fail='';}
    assert.equal((await a.selectFixtures('booking',{_id:booked}))[0].status,'driver_searching');
    assert.equal((await a.selectFixtures('request',{_id:originalRequest}))[0].status,'Pending');
  });
  await t.test('cancel retries leave one cancelled booking, preserve shared child, then allow rebooking',async()=>{
    const run=()=>Promise.all([cancel(own,booked),cancel(own,booked)]);
    const results=db.race?await db.race(2,run):await run();
    assert.ok(results.every(x=>x.code===200));
    assert.ok(results.some(x=>x.body.message==='Booking is already cancelled'));
    assert.equal((await a.selectFixtures('request',{_id:originalRequest}))[0].status,'Cancelled');
    assert.equal((await a.selectFixtures('booking',{_id:booked}))[0].status,'cancelled');
    assert.equal((await list('child',own)).length,1);
    const replacement=await book(own);
    assert.equal(replacement.code,201);
    assert.notEqual(replacement.body.data.booking._id,booked);
  });
  await t.test('an awaiting-payment booking cannot cancel after provider capture is reported',async()=>{
    const bo=identifier(910), re=identifier(911), pa=identifier(912);
    const row=(_id,p)=>({_id,parentId:own,...p});
    await a.insertFixture('booking',row(bo,{status:'awaiting_payment',driverRequestId:re}));
    await a.insertFixture('request',row(re,{bookingId:bo,status:'Assigned'}));
    await a.insertFixture('payment',row(pa,{bookingId:bo,status:'ACTIVE',orderId:'order_QAONLY'}));
    recovered=true;
    try{const refusal=await cancel(own,bo);assert.equal(refusal.code,409);assert.match(refusal.body.message,/Payment was completed/);}finally{recovered=false;}
    assert.equal((await a.selectFixtures('booking',{_id:bo}))[0].status,'awaiting_payment');
    assert.equal((await a.selectFixtures('payment',{_id:pa}))[0].status,'ACTIVE');
  });
}
