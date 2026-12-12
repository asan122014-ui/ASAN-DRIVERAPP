import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import {Server} from 'socket.io';
import Parent from '../../../models/Parent.js';
import Driver from '../../../models/Driver.js';
import Notification from '../../../models/Notification.js';
import verifyParent from '../../../middleware/verifyParent.js';
import verifyDriver,{requireApprovedDriver} from '../../../middleware/verifyDriver.js';
import {registerParentBookingRoutes} from '../../../routes/parentBookingRoutes.js';
import {quoteForDistance} from '../../../services/bookingPricing.js';
import {mountRideSockets,notificationReads} from './identityRideRuntime.js';
import {schoolQaRouter} from './schoolMutationPg.js';
import {addBegin,bindRush} from './pickupRushPg.js';

const require=createRequire(new URL('../../postgres-auth-tracking/package.json',import.meta.url));
const {io:client}=require('socket.io-client');
const keys=()=>randomBytes(12).toString('hex');
const isoBase=new Date('2026-11-24T02:05:00.000Z'); // 07:35 in India on a known school day.
const onlyQa=id=>assert.match(id,/^QA-RUSH-[0-9]{2}$/);
const measure=x=>Math.round(x*10)/10;
const p95=ls=>{const vs=[...ls].sort((x,y)=>x-y);return vs.length?measure(vs[Math.ceil(vs.length*.95)-1]):null;};

async function waitFor(pred,ms,description){
  const started=performance.now();
  while(!await pred()){
    if(performance.now()-started>=ms)throw Error(description);
    await delay(35);
  }
}

export async function exerciseRush(t,sql,{quick=false}={}){
  assert.equal(mongoose.connection.readyState,0,'No real database connection is allowed');
  mongoose.set('bufferCommands',false);
  t.mock.timers.enable({apis:['Date'],now:isoBase});
  const before=process.env.JWT_SECRET;
  const secret=randomBytes(32).toString('hex');
  process.env.JWT_SECRET=secret;
  t.after(()=>{if(before===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=before;});
  const db=addBegin(sql);
  const qa=bindRush(t,db);
  let order=null,captured=false;
  const generated=[];
  const externalOff=()=>{throw Error('External service disabled in pickup QA');};
  t.mock.module('../../../services/razorpayService.js',{namedExports:{
    razorpayConfig:()=>({keyId:'rzp_test_pickupfixture',keySecret:'no_merchant_account_secret',mode:'sandbox'}),
    razorpayClient:()=>({orders:{
      create:async({amount,currency})=>{assert.equal(order,null);order={id:'order_QAPickupFixture',amount,currency};return {...order};},
      fetch:async id=>{assert.equal(id,order.id);return {...order,status:captured?'paid':'created'};},
      fetchPayments:async id=>{assert.equal(id,order.id);return {items:captured?[{id:'pay_QAPickupFixture',order_id:id,status:'captured',amount:order.amount,currency:'INR'}]:[]};},
    },payments:{refund:externalOff}}),
  }});
  t.mock.module('../../../services/bookingNotifications.js',{namedExports:{
    deliverBookingNotice:async(notice,io)=>{
      if(notice.parent) io?.to(String(notice.parent)).emit('notification',{notificationKey:notice.notificationKey});
      if(notice.driver) io?.to(notice.driver).emit('notification',{notificationKey:notice.notificationKey});
    },
    notifyBookingStatus:async()=>{},
  }});
  t.mock.module('../../../services/bookingMatchingService.js',{namedExports:{
    dispatchNextOfferBatch:externalOff,dispatchSelectedDriverOffer:externalOff,
  }});
  t.mock.module('../../../config/cloudinary.js',{namedExports:{
    studentVerificationUpload:{single:key=>(req,_res,next)=>{
      assert.equal(key,'photo');
      req.file={secure_url:'https://example.test/fictional-proof.jpg',public_id:'qa-pickup-photo'};
      next();
    }},
    destroyStoredImage:externalOff,
  }});
  t.mock.module('../../../services/r2Storage.js',{namedExports:{resolveMediaReferences:async payload=>payload}});
  t.mock.module('../../../utils/sendNotification.js',{namedExports:{sendNotification:async({driverId,childId,notificationKey,io})=>{
    onlyQa(driverId);generated.push(notificationKey);
    if(childId){
      const child=await qa.one('child',{_id:String(childId)});
      if(child){const n=await Notification.create({parent:child.parentId,recipientType:'parent',notificationKey,title:'Fictional ride update',message:'Staging notification'});
        io?.to(String(child.parentId)).emit('notification',{notificationKey:n.notificationKey});}
    }
  }}});
  const {default:trips}=await import('../../../routes/trip.js');
  const {default:payments}=await import('../../../routes/bookingPaymentRoutes.js');
  const {acceptDriverBookingOffer}=await import('../../../controllers/bookingDriverRequestController.js');

  const app=express();app.use(express.json({limit:'8kb'}));
  const http=createServer(app);
  const io=new Server(http,{transports:['websocket']});
  const sockets=new Set(), serverSocket=()=>[...io.sockets.sockets.values()];
  t.after(async()=>{for(const s of sockets)s.disconnect();await new Promise(r=>io.close(r));});
  app.set('io',io);
  app.use('/api/bookings',schoolQaRouter(db,verifyParent));
  const bookings=express.Router();
  registerParentBookingRoutes(bookings,{verifyParent,listParentBookings:qa.listBookings,renewBooking:externalOff});
  app.use('/api/bookings',bookings);
  app.put('/api/driver-requests/:id/accept',verifyDriver,requireApprovedDriver,acceptDriverBookingOffer);
  app.use('/api/booking-payments',payments);
  app.use('/api/notifications',notificationReads({Notification,verifyParent,verifyDriver}));
  app.use('/api/trip',trips);
  mountRideSockets(io,{Parent,Driver});
  http.listen(0,'127.0.0.1');await once(http,'listening');
  const origin='http://127.0.0.1:'+http.address().port;
  const room=(parent,driver)=>serverSocket().some(s=>s.user?.parentId===parent&&s.rooms.has('tracking:'+driver));
  const call=async(path,token,body,method=body?'POST':'GET')=>{
    assert.match(path,/^\/api\//);
    const q=await fetch(origin+path,{method,body:body?JSON.stringify(body):undefined,
      headers:{authorization:'Bearer '+token,...(body?{'content-type':'application/json'}:{})},signal:AbortSignal.timeout(22000)});
    return {code:q.status,data:await q.json()};
  };
  const ok=async(p,c=200)=>{const r=await p;assert.equal(r.code,c,'Unexpected API status: '+JSON.stringify(r.data).slice(0,350));return r.data.data??r.data;};
  const batchRows=async rows=>{
    // Parameterized batch setup for fictional secondary traffic accounts. No real booking/payment side effects.
    const out=rows.map(([kind,data])=>({kind,id:data._id,parent_id:['parent','driver'].includes(kind)?null:data.parentId||data.parent||data.accountId,
      body:{...data,createdAt:new Date(),updatedAt:new Date()}}));
    await db.query("INSERT INTO booking_routes_qa.records(kind,id,parent_id,body) SELECT kind,id,parent_id,body FROM jsonb_to_recordset($1::jsonb) AS x(kind text,id text,parent_id text,body jsonb)",[JSON.stringify(out)]);
  };
  function sessionBundle(kind,accountId){
    const sid=keys();
    return {row:['session',{_id:sid,kind,accountId,revokedAt:null}],token:jwt.sign({id:accountId,sid,sv:0,tokenType:kind},secret,{expiresIn:'30m'})};
  }
  function connect(token){
    return new Promise((resolve,reject)=>{
      const s=client(origin,{auth:{token},transports:['websocket'],autoConnect:false,reconnection:false,timeout:16000});
      sockets.add(s);
      const timer=setTimeout(()=>{s.disconnect();reject(Error('Staging socket timed out'));},18000);
      s.on('connect_error',e=>{clearTimeout(timer);reject(e);});
      s.once('connect',()=>{clearTimeout(timer);resolve(s);});s.connect();
    });
  }
  let P=keys(), O=keys(), D=keys(), C='QA-RUSH-00', pt,ot,dt,parent,other,driver,finished=false;
  let got=[],stray=0;
  await t.test('one School ride: request, Captain accepts, test payment, pickup, GPS, proof, drop and completed history',async()=>{
    [pt,ot,dt]=[sessionBundle('parent',P),sessionBundle('parent',O),sessionBundle('driver',D)];
    await batchRows([
      ['parent',{_id:P,name:'QA Parent',accountSource:'app',isActive:true,sessionVersion:0}],
      ['parent',{_id:O,name:'QA Control Parent',accountSource:'app',isActive:true,sessionVersion:0}],
      ['driver',{_id:D,driverId:C,name:'QA Captain',status:'approved',accountSource:'app',isActive:true,currentStatus:'idle',sessionVersion:0}],
      pt.row,ot.row,dt.row,
    ]);
    const route={pickup:'Fictional Point A',dropoff:'Fictional School',pickupTime:'07:35',schoolPickupTime:'15:30',
      pickupCoordinates:{lat:0.1,lng:0.1},dropoffCoordinates:{lat:0.2,lng:0.2},distanceKm:2,durationMinutes:9};
    const body={child:{name:'Sample Rider',age:11,school:'Fictional School',grade:'6'},route,
      driverChoice:'existing',requestedDriverId:C,quote:{...quoteForDistance(2,'AUTO',1,22),expiresAt:new Date(Date.now()+900000)}};
    const book=await ok(call('/api/bookings/request',pt.token,body),201);
    const bid=book.booking._id,rid=book.request._id;
    assert.equal(book.booking.status,'awaiting_driver');
    // External offer dispatch is replaced by a fixture offer; the Captain's acceptance uses the actual handler.
    assert.equal((await qa.edit('request',{_id:rid,status:'Pending'},{matchingStatus:'Offered',currentOfferDriverIds:[C],offerExpiresAt:new Date(Date.now()+600000)})).length,1);
    const ack=await ok(call('/api/driver-requests/'+rid+'/accept',dt.token,{},'PUT'));
    assert.equal(ack.booking.status,'awaiting_payment');
    assert.notEqual((await qa.one('child',{_id:book.booking.childId})).driverId,C);
    const orderData=await ok(call('/api/booking-payments/'+bid+'/order',pt.token,{}));
    assert.equal(orderData.order_id,'order_QAPickupFixture');
    captured=true;
    assert.deepEqual(await ok(call('/api/booking-payments/'+bid+'/status',pt.token)),{paid:true,status:'PAID'});
    const bookings=await ok(call('/api/bookings/mine',pt.token));
    assert.equal(bookings.filter(x=>x._id===bid&&x.paymentId?.status==='PAID').length,1);
    assert.equal((await qa.one('child',{_id:book.booking.childId})).driverId,C);
    [parent,other,driver]=await Promise.all([connect(pt.token),connect(ot.token),connect(dt.token)]);
    parent.on('live_location',x=>got.push(x));other.on('live_location',()=>stray++);
    const tripRows=await ok(call('/api/trip/start',dt.token,{tripType:'morning'}),201);
    assert.equal(tripRows.length,1);
    const tid=tripRows[0]._id;
    assert.equal(tripRows[0].status,'in_transit');
    await ok(call('/api/trip/pickup/'+tid,dt.token,{}));
    parent.emit('join_driver_room',{driverId:C});other.emit('join_driver_room',{driverId:C});
    await waitFor(()=>room(P,C),11000,'Parent never joined the active ride');
    driver.emit('send_location',{lat:0.071,lng:0.123,speed:12,eta:'Fictional ETA'});
    await waitFor(()=>got.length===1,13000,'Active ride GPS did not arrive');
    assert.equal(got[0].driverId,C);assert.equal(got[0].lat,0.071);assert.equal(stray,0);
    await ok(call('/api/trip/morning-drop-photo/'+tid,dt.token,{latitude:0.2,longitude:0.2}));
    await ok(call('/api/trip/drop/'+tid,dt.token,{}));
    await ok(call('/api/trip/end',dt.token,{}));
    const history=await ok(call('/api/trip/parent/'+P,pt.token));
    assert.equal(history.length,1);
    assert.equal(history[0]._id,tid);
    assert.equal(history[0].status,'completed');
    assert.equal(history[0].pickupStatus,true);assert.equal(history[0].dropStatus,true);
    assert.deepEqual(await ok(call('/api/trip/parent/'+O,ot.token)),[]);
    driver.emit('send_location',{lat:0.072,lng:0.123,speed:0});
    await waitFor(()=>!room(P,C),13000,'Completed trip still had a tracker subscription');
    assert.equal(got.length,1);assert.equal(stray,0);
    assert.ok(generated.includes('CHILD_PICKED_UP')&&generated.includes('DROPPED_AT_SCHOOL')&&generated.includes('TRIP_COMPLETED'));
    for(const s of [parent,other,driver])s.disconnect();
    finished=true;
  });
  assert.equal(finished,true,'Traffic stages require a passing complete ride');

  const count=quick?4:8;
  const riders=3;
  const agents=[];
  const seed=[];
  for(let n=0;n<count;n++){
    const id=keys(), did='QA-RUSH-'+String(n+1).padStart(2,'0'), driverSession=sessionBundle('driver',id);
    seed.push(['driver',{_id:id,driverId:did,status:'approved',currentStatus:'on_trip',isActive:true,sessionVersion:0}],driverSession.row);
    const owners=[];
    for(let k=0;k<riders;k++){
      const pid=keys(),cid=keys(),bid=keys(),tid=keys(), s=sessionBundle('parent',pid);
      seed.push(['parent',{_id:pid,accountSource:'app',isActive:true,sessionVersion:0}],s.row,
        ['child',{_id:cid,parentId:pid,driverId:did,activeBookingId:bid,accountSource:'app',status:'onboard',name:'QA Rider'}],
        ['booking',{_id:bid,parentId:pid,childId:cid,childIds:[cid],assignedDriverId:did,status:'active',
          paidAt:new Date(Date.now()-86400000),serviceStartsAt:new Date(Date.now()-86400000),serviceEndsAt:new Date(Date.now()+86400000)}],
        ['trip',{_id:tid,parent:pid,child:cid,driverId:did,tripType:'morning',status:'in_transit',startTime:new Date(),endTime:null}]);
      owners.push({pid,driverId:did,token:s.token,socket:null});
    }
    agents.push({driverId:did,driverToken:driverSession.token,socket:null,owners});
  }
  await batchRows(seed);
  for(const a of agents){
    const connections=await Promise.all([connect(a.driverToken),...a.owners.map(o=>connect(o.token))]);
    a.socket=connections[0];
    a.owners.forEach((o,i)=>{o.socket=connections[i+1];o.socket.emit('join_driver_room',{driverId:a.driverId});});
  }
  await waitFor(()=>agents.every(a=>a.owners.every(o=>room(o.pid,a.driverId))),20000,'Traffic trackers did not become ready');

  for(const level of (quick?[1,4]:[1,4,8])){
    await t.test('pickup traffic: '+level+' vehicles with three Parent trackers per vehicle',async()=>{
      const vehicles=agents.slice(0,level), owners=vehicles.flatMap(x=>x.owners);
      const sent=new Map(), expected=new Map(), delivered=new Set(), errors=[], reads=[], gpsLatency=[], orderByParent=new Map();
      let cross=0,duplicates=0,outOfOrder=0, errorsTraced=0;
      const rounds=quick?3:6;
      const interval=quick?100:5000;
      const hooks=owners.map(o=>[o,x=>{
        const lat=x.lat, start=sent.get(lat);
        if(x.driverId!==o.driverId){cross++;return;}
        if(start===undefined)return;
        const key=o.pid+':'+lat;
        if(!expected.has(key)){cross++;return;}
        if(delivered.has(key)){duplicates++;return;}
        const previous=orderByParent.get(o.pid)??-Infinity;
        if(lat<previous)outOfOrder++;
        orderByParent.set(o.pid,lat);
        delivered.add(key);gpsLatency.push(performance.now()-start);
      }]);
      for(const [o,h] of hooks)o.socket.on('live_location',h);
      const opened=performance.now();
      try{
        await Promise.all(Array.from({length:rounds},async(_,round)=>{
          await delay(round*interval);
          for(const [i,a] of vehicles.entries()){
            const coordinate=(level*10000+(round+1)*100+i)/100000;
            sent.set(coordinate,performance.now());
            for(const o of a.owners)expected.set(o.pid+':'+coordinate,true);
            a.socket.emit('send_location',{lat:coordinate,lng:0.123,speed:14,heading:19,accuracy:8});
          }
          if(round%2===0)await Promise.all(owners.map(async (o,i)=>{
            if(!quick)await delay(75+i*80);
            const begin=performance.now();
            try{
              const r=await call(round%4===0?'/api/bookings/mine':'/api/trip/parent/'+o.pid,o.token);
              if(r.code!==200||r.data.success!==true||r.data.data?.length!==1){
                errors.push(r.code);if(errorsTraced++<3)console.log('Unexpected pickup API response: '+r.code);
              }
            }catch{errors.push('timeout_or_transport');}
            finally{reads.push(performance.now()-begin);}
          }));
        }));
        try{await waitFor(()=>delivered.size===expected.size,8500,'Late or missing GPS');}catch{}
        const report={vehicles:level,watchers:owners.length,gpsSent:sent.size,deliveries:delivered.size,expected:expected.size,
          requests:reads.length,errors:errors.length,gpsP95Ms:p95(gpsLatency),httpP95Ms:p95(reads),
          lastGpsMs:gpsLatency.length?measure(Math.max(...gpsLatency)):null,
          cross,duplicates,outOfOrder,elapsedMs:measure(performance.now()-opened)};
        console.log('PICKUP_QA '+JSON.stringify(report));
        assert.equal(errors.length,0,'Pickup API errors');
        assert.equal(cross,0,'Location crossed into a different ride');
        assert.equal(duplicates,0,'Duplicate location broadcasts');
        assert.equal(delivered.size,expected.size,'Missing location broadcasts');
        assert.equal(outOfOrder,0,'Location updates arrived out of order');
      }finally{for(const [o,h] of hooks)o.socket.off('live_location',h);}
    });
  }
}
