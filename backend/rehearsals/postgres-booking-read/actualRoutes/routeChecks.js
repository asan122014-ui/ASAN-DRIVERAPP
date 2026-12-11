// Exercise the application's Express handlers, parent verifier, and renewal
// service against PostgreSQL. This process must never import server.js.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import verifyParent from '../../../middleware/verifyParent.js';
import Parent from '../../../models/Parent.js';
import AuthSession from '../../../models/AuthSession.js';
import {quoteForDistance} from '../../../services/bookingPricing.js';
import {createBookingPgAdapter} from './postgresAdapter.js';
import {createQaBookingRouter} from './stagingRouter.js';

const qaId=n=>n.toString(16).padStart(24,'0');
const A=qaId(101),B=qaId(102),I=qaId(103),R=qaId(104);
const A0=qaId(201),A1=qaId(202),B0=qaId(203),R0=qaId(204);
const CHILD=qaId(301),REQUEST=qaId(401),PAY=qaId(501);
const sampleChild={name:'QA Rider',age:11,school:'QA Example School',grade:'6'};
const route={pickup:'QA Pickup',dropoff:'QA School',pickupCoordinates:{lat:0.1,lng:0.1},dropoffCoordinates:{lat:0.2,lng:0.2},
  pickupTime:'07:30',schoolPickupTime:'15:30',distanceKm:2,durationMinutes:9};
const amount=quoteForDistance(2,'AUTO',1,22).totalMonthly;
const mkBooking=(_id,parentId,createdAt,status='expired',extra={})=>({
  _id,parentId,createdAt,status,child:sampleChild,children:[sampleChild],
  route,quote:{vehicleType:'AUTO',workingDays:22,totalMonthly:1},assignedDriverId:'QA-ONLY',
  serviceStartsAt:'2024-01-01T00:00:00.000Z',serviceEndsAt:'2024-02-01T00:00:00.000Z',
  paidAt:'2024-01-01T00:00:00.000Z',renewalDecision:'undecided',...extra,
});

async function seed(a){
  for(const [parent,index] of [[A,1],[B,2],[I,3],[R,4]]){
    await a.insertFixture('parent',{_id:parent,name:'QA Parent '+index,phone:'',accountSource:parent===I?'institute':'app',isActive:true,sessionVersion:0});
    await a.insertFixture('session',{_id:qaId(700+index),accountId:parent,kind:'parent',revokedAt:parent===R?'2024-01-01T00:00:00.000Z':null});
  }
  await a.insertFixture('child',{_id:CHILD,parentId:A,...sampleChild,accountSource:'app',internalNote:'DO NOT RETURN'});
  await a.insertFixture('request',{_id:REQUEST,parentId:A,bookingId:A0,status:'Assigned',matchingStatus:'Accepted',internalNote:'DO NOT RETURN'});
  await a.insertFixture('payment',{_id:PAY,parentId:A,bookingId:A0,status:'PAID',amount:123.45,currency:'INR',privateNote:'DO NOT RETURN'});
  await a.insertFixture('driver',{_id:qaId(601),driverId:'QA-ONLY',status:'approved',accountSource:'app'});
  await a.insertFixture('booking',mkBooking(A0,A,'2024-01-02T00:00:00.000Z','expired',{childId:CHILD,driverRequestId:REQUEST,paymentId:PAY}));
  await a.insertFixture('booking',mkBooking(A1,A,'2024-03-02T00:00:00.000Z','active',{paidAt:null,childId:null}));
  await a.insertFixture('booking',mkBooking(B0,B,'2024-02-02T00:00:00.000Z','expired',{childId:CHILD,driverRequestId:REQUEST,paymentId:PAY}));
  await a.insertFixture('booking',mkBooking(R0,A,'2024-02-02T00:00:00.000Z','active',{serviceEndsAt:'2099-01-01T00:00:00.000Z',
    child:{...sampleChild,name:'Another QA Rider'},children:[{...sampleChild,name:'Another QA Rider'}]}));
}

export async function exerciseRoutes(t,db){
  assert.equal(mongoose.connection.readyState,0,'Do not run beside a MongoDB connection');
  mongoose.set('bufferCommands',false);
  t.after(()=>assert.equal(mongoose.connection.readyState,0));
  const jwtSecret=process.env.JWT_SECRET;
  process.env.JWT_SECRET=randomBytes(32).toString('hex');
  t.after(()=>{if(jwtSecret===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=jwtSecret;});
  let failBeforeRequest=false;
  const a=createBookingPgAdapter(db,{beforeDriverRequest:()=>{if(failBeforeRequest)throw Object.assign(new Error('Controlled QA write failure'),{status:503});}});
  const realParent=Parent.findById,realExists=AuthSession.exists;
  Parent.findById=a.loadParent;
  AuthSession.exists=a.sessionExists;
  t.after(()=>{Parent.findById=realParent;AuthSession.exists=realExists;});
  await seed(a);
  const app=express();
  app.disable('x-powered-by');
  const emissions=[];
  app.set('io',{to:room=>({emit:(event,document)=>emissions.push({room,event,document})})});
  app.use('/api/bookings',createQaBookingRouter(a,verifyParent));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const tokens=new Map([A,B,I,R].map((id,i)=>[id,jwt.sign({id,tokenType:'parent',sv:0,sid:qaId(701+i)},process.env.JWT_SECRET,{algorithm:'HS256',expiresIn:'4m'})]));
  const request=async (path,owner,method='GET')=>{
    const url='http://127.0.0.1:'+server.address().port+'/api/bookings'+path;
    const result=await fetch(url,{method,headers:owner?{authorization:'Bearer '+tokens.get(owner)}:{},signal:AbortSignal.timeout(30000)});
    return {status:result.status,data:await result.json()};
  };
  const renew=(source,owner)=>request('/mine/'+source+'/renew',owner,'POST');
  await t.test('real Parent verifier rejects missing, revoked and institute sessions',async()=>{
    assert.equal((await request('/mine')).status,401);
    assert.equal((await request('/mine',R)).status,401);
    assert.equal((await request('/mine',I)).status,403);
    assert.equal((await renew(A0,I)).status,403);
  });
  await t.test('real list route sorts owned rides, retains selected receipt fields and isolates related records',async()=>{
    const mine=await request('/mine',A),other=await request('/mine',B);
    assert.equal(mine.status,200);
    assert.equal(other.status,200);
    assert.deepEqual(mine.data.data.map(_=>_._id),[A1,R0,A0]);
    assert.equal(mine.data.data[2].childId.name,'QA Rider');
    assert.equal(mine.data.data[2].paymentId.amount,123.45);
    assert.equal(mine.data.data[2].driverRequestId.status,'Assigned');
    assert.ok(!json(mine).includes('DO NOT RETURN'));
    assert.deepEqual(other.data.data.map(_=>_._id),[B0]);
    for(const ref of ['childId','driverRequestId','paymentId'])assert.equal(other.data.data[0][ref],null);
  });
  await t.test('real renewal cannot mutate another parent, an invalid ID, or an active service',async()=>{
    assert.equal((await renew(A0,B)).status,404);
    assert.equal((await renew('bad-id',A)).status,400);
    assert.equal((await renew(R0,A)).status,409);
    assert.equal(emissions.length,0);
  });
  await t.test('failed driver-request save rolls back booking, child edits and source choice',async()=>{
    const before=await a.selectFixtures('child',{_id:CHILD});
    failBeforeRequest=true;
    try{assert.equal((await renew(A0,A)).status,503);}finally{failBeforeRequest=false;}
    assert.equal((await a.selectFixtures('booking',{_id:A0}))[0].renewalDecision,'undecided');
    assert.equal((await a.selectFixtures('booking',{renewedFromBookingId:A0})).length,0);
    assert.deepEqual(await a.selectFixtures('child',{_id:CHILD}),before);
    assert.equal((await a.selectFixtures('request',{})).length,1);
    assert.equal(emissions.length,0);
  });
  await t.test('twelve parallel requests hit actual renewal service, producing one pending booking and no new charge',async()=>{
    const flood=()=>Promise.all(Array.from({length:12},()=>renew(A0,A)));
    const results=db.race?await db.race(12,flood):await flood();
    assert.ok(results.every(x=>x.status===200));
    const ids=new Set(results.map(x=>x.data.data.booking._id));
    assert.equal(ids.size,1);
    const [id]=ids;
    assert.equal(results[0].data.data.booking.quote.totalMonthly,amount);
    assert.equal(results[0].data.data.booking.paymentId,null);
    assert.equal(results[0].data.data.booking.status,'awaiting_payment');
    assert.equal((await a.selectFixtures('booking',{renewedFromBookingId:A0})).length,1);
    assert.equal((await a.selectFixtures('request',{})).length,2);
    assert.equal((await a.selectFixtures('payment',{})).length,1);
    assert.equal((await a.selectFixtures('booking',{_id:A0}))[0].renewalDecision,'continue');
    assert.ok(emissions.length>0&&emissions.every(event=>event.room===A&&event.document.bookingId===id));
    assert.equal((await request('/mine',A)).data.data[0]._id,id);
  });
}
const json=JSON.stringify;
