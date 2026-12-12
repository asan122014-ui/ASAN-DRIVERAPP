import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import express from 'express';
import mongoose from 'mongoose';
import {Server} from 'socket.io';
import Parent from '../../../models/Parent.js';
import Driver from '../../../models/Driver.js';
import Notification from '../../../models/Notification.js';
import PushDelivery from '../../../models/PushDelivery.js';
import verifyParent from '../../../middleware/verifyParent.js';
import verifyDriver,{requireApprovedDriver} from '../../../middleware/verifyDriver.js';
import {bindIdentityQa} from './identityRidePg.js';
import {loginRoutes,mountRideSockets,noticePipeline,notificationReads} from './identityRideRuntime.js';

const requireFromFixture=createRequire(new URL('../../postgres-auth-tracking/package.json',import.meta.url));
const {io:socketClient}=requireFromFixture('socket.io-client');
const id=n=>n.toString(16).padStart(24,'0');
const P=id(81),Q=id(82),D=id(83),F=id(84),B=id(85),CH=id(86),TR=id(87);
const DAY=86400000;
const email=n=>n+'@example.test';
const parentCode='581693',otherCode='321394',driverCode='892461',pendingCode='341725';
const afterSig=(socket,event,timeout=13000)=>new Promise((resolve,reject)=>{
  const handler=value=>{clearTimeout(timer);socket.off(event,handler);resolve(value);};
  const timer=setTimeout(()=>{socket.off(event,handler);reject(Error('Expected staging event did not arrive: '+event));},timeout);
  socket.on(event,handler);
});
const quiet=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function whenever(check,ms=11000){
  const until=Date.now()+ms;
  for(;;){if(await check())return;if(Date.now()>until)throw Error('Staging state did not settle');await quiet(40);}
}
export async function exerciseRoutes(t,db){
  assert.equal(mongoose.connection.readyState,0,'No MongoDB connection in staging');
  mongoose.set('bufferCommands',false);
  const saved=process.env.JWT_SECRET;
  process.env.JWT_SECRET=randomBytes(32).toString('hex');
  t.after(()=>{if(saved===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=saved;});
  const fx=bindIdentityQa(t,db);
  const t0=Date.now();
  for(const [who,name] of [[P,'parent-one'],[Q,'parent-two']]){
    await fx.put('parent',{_id:who,isActive:true,name:'QA Parent',accountSource:'app',email:email(name),sessionVersion:0});
  }
  await fx.put('driver',{_id:D,driverId:'QA-CAPTAIN',name:'Synthetic Captain',email:email('captain'),isActive:true,status:'approved',sessionVersion:0,currentStatus:'offline'});
  await fx.put('driver',{_id:F,driverId:'QA-PENDING',name:'Pending Captain',email:email('pending'),isActive:true,status:'pending',sessionVersion:0});
  await fx.put('child',{_id:CH,parentId:P,driverId:'QA-CAPTAIN',activeBookingId:B,accountSource:'app'});
  await fx.put('booking',{_id:B,parentId:P,childId:CH,childIds:[CH],assignedDriverId:'QA-CAPTAIN',status:'active',paidAt:new Date(t0-DAY),
    serviceStartsAt:new Date(t0-DAY),serviceEndsAt:new Date(t0+DAY)});
  await fx.put('trip',{_id:TR,parent:P,child:CH,driverId:'QA-CAPTAIN',status:'scheduled',startTime:null,endTime:null});
  for(const [kind,name,code] of [['parent','parent-one',parentCode],['parent','parent-two',otherCode],['driver','captain',driverCode],['driver','pending',pendingCode]]){
    await fx.makeOtp(kind,email(name),code);
  }
  const app=express();app.use(express.json({limit:'8kb'}));
  const server=createServer(app),io=new Server(server,{transports:['websocket']});
  const connections=new Set();
  t.after(async()=>{for(const s of connections)s.disconnect();await new Promise(resolve=>io.close(resolve));});
  app.set('io',io);
  const auth=loginRoutes({Parent,Driver,consumeOtp:fx.consumeOtp});
  app.use('/api/parent-auth',auth.parent);app.use('/api/driver-auth',auth.driver);
  app.use('/api/notifications',notificationReads({Notification,verifyParent,verifyDriver}));
  app.get('/qa/captain-ready',verifyDriver,requireApprovedDriver,(req,res)=>res.json({ok:true}));
  mountRideSockets(io,{Parent,Driver});
  let wakes=0;
  const notify=noticePipeline({Notification,Parent,Driver,PushDelivery,wakePushDeliveryWorker:()=>{wakes++;}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const call=async(path,{method='GET',payload,token}={})=>{
    const r=await fetch(origin+path,{method,headers:{...(payload?{'content-type':'application/json'}:{}),...(token?{authorization:'Bearer '+token}:{})},
      body:payload?JSON.stringify(payload):undefined,signal:AbortSignal.timeout(35000)});
    return {code:r.status,data:await r.json()};
  };
  const login=(kind,who,otp)=>call('/api/'+kind+'-auth/verify-login-otp',{method:'POST',payload:{email:email(who),otp}});
  const connect=async token=>{
    const s=socketClient(origin,{transports:['websocket'],auth:{token},reconnection:false,autoConnect:false});
    connections.add(s);
    const outcome=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Staging socket did not open')),13000);
      s.once('connect',()=>{clearTimeout(timer);resolve(s);});
      s.once('connect_error',e=>{clearTimeout(timer);reject(e);});
    });
    s.connect();return outcome;
  };
  let pt,qt,dt,waiter,p,q,d,pLoc=0,qLoc=0;
  const tally=()=>({pLoc,qLoc});
  const emitLocation=(socket,lat)=>socket.emit('send_location',{lat,lng:0.123,eta:'QA estimate',speed:17,heading:20,accuracy:9});
  const sockets=f=>Array.from(io.sockets.sockets.values()).filter(f);
  const inTracking=parent=>sockets(s=>s.user?.parentId===parent&&s.rooms.has('tracking:QA-CAPTAIN')).length>0;

  await t.test('Parent and Captain sign-in issue scoped sessions; the test code is single-use',async()=>{
    const [p,q,d,f]=await Promise.all([login('parent','parent-one',parentCode),login('parent','parent-two',otherCode),
      login('driver','captain',driverCode),login('driver','pending',pendingCode)]);
    assert.ok([p,q,d,f].every(x=>x.code===200));
    pt=p.data;qt=q.data;dt=d.data;waiter=f.data;
    assert.equal(dt.code,'DRIVER_APPROVED');assert.equal(waiter.code,'DRIVER_PENDING');
    assert.equal((await login('driver','captain',driverCode)).code,400);
    assert.equal((await login('parent','parent-one',parentCode)).code,400);
    assert.equal((await fx.find('session')).length,4);
    assert.equal((await call('/qa/captain-ready',{token:dt.accessToken})).code,200);
    assert.equal((await call('/qa/captain-ready',{token:waiter.accessToken})).code,403);
    await assert.rejects(()=>connect(waiter.accessToken),/Session unavailable/);
  });
  await t.test('four simultaneous Parent refreshes return one successor and the Captain can rotate',async()=>{
    const payload={refreshToken:pt.refreshToken,rotationId:'qa-parent-refresh-000001'};
    const run=()=>Promise.all(Array.from({length:4},()=>call('/api/parent-auth/session/refresh',{method:'POST',payload})));
    const r=db.race?await db.race(4,run):await run();
    assert.ok(r.every(x=>x.code===200));assert.equal(new Set(r.map(x=>x.data.refreshToken)).size,1);
    assert.notEqual(r[0].data.refreshToken,pt.refreshToken);pt=r[0].data;
    const dr=await call('/api/driver-auth/session/refresh',{method:'POST',payload:{refreshToken:dt.refreshToken,rotationId:'qa-driver-refresh-000001'}});
    assert.equal(dr.code,200);assert.notEqual(dr.data.refreshToken,dt.refreshToken);dt=dr.data;
  });
  await t.test('GPS starts only during the simulated ride; only the linked Parent receives it',async()=>{
    [p,q,d]=await Promise.all([connect(pt.accessToken),connect(qt.accessToken),connect(dt.accessToken)]);
    p.on('live_location',()=>pLoc++);q.on('live_location',()=>qLoc++);
    p.emit('join_driver_room',{driverId:'QA-CAPTAIN'});
    q.emit('join_driver_room',{driverId:'QA-CAPTAIN'});
    emitLocation(d,0.051);
    await whenever(async()=> (await fx.find('driver',{_id:D}))[0].lastLocation?.lat===0.051);
    assert.deepEqual(tally(),{pLoc:0,qLoc:0});assert.equal(inTracking(P),false);
    await fx.update('trip',{_id:TR},{status:'in_transit',startTime:new Date(),endTime:null});
    p.emit('join_driver_room',{driverId:'QA-CAPTAIN'});q.emit('join_driver_room',{driverId:'QA-CAPTAIN'});
    await whenever(()=>inTracking(P));
    const delivery=afterSig(p,'live_location');
    emitLocation(d,0.052);
    const gps=await delivery;
    assert.equal(gps.driverId,'QA-CAPTAIN');assert.equal(gps.lat,0.052);assert.equal(gps.lng,0.123);
    assert.equal(inTracking(Q),false);assert.deepEqual(tally(),{pLoc:1,qLoc:0});
  });
  await t.test('live and inbox notifications reach only the intended Parent and Captain',async()=>{
    await fx.update('parent',{_id:P},{fcmTokens:['synthetic-parent-token-invalid']});
    await fx.update('driver',{_id:D},{fcmTokens:['synthetic-captain-token-invalid']});
    let unrelated=0;q.on('notification',()=>unrelated++);
    const parentEvent=afterSig(p,'notification'),driverEvent=afterSig(d,'notification');
    await notify({parent:P,recipientType:'parent',title:'Test ride update',message:'Your ride is in progress.',type:'general',
      notificationKey:'QA_RIDE_STARTED',meta:{tripId:TR}},io);
    await notify({driver:'QA-CAPTAIN',recipientType:'driver',title:'Test ride update',message:'Your test ride has started.',type:'general',
      notificationKey:'QA_CAPTAIN_ASSIGNED',meta:{tripId:TR}},io);
    const [np,nd]=await Promise.all([parentEvent,driverEvent]);
    assert.equal(np.recipientType,'parent');assert.equal(nd.recipientType,'driver');assert.equal(unrelated,0);
    const parentList=await call('/api/notifications/parent/'+P,{token:pt.accessToken});
    const otherList=await call('/api/notifications/parent/'+Q+'?countOnly=true',{token:qt.accessToken});
    const driverList=await call('/api/notifications/',{token:dt.accessToken});
    assert.equal(parentList.code,200);assert.equal(parentList.data.unreadCount,1);
    assert.equal(parentList.data.data[0]._id,np._id);
    assert.equal(driverList.data.unreadCount,1);assert.equal(driverList.data.data[0]._id,nd._id);
    assert.equal(otherList.data.count,0);
    assert.equal((await call('/api/notifications/parent/'+P,{token:qt.accessToken})).code,403);
    const jobs=await fx.find('push');
    assert.equal(wakes,2);assert.equal(jobs.length,2);
    assert.ok(jobs.every(x=>!JSON.stringify(x.notification).includes('0.052')));
  });
  await t.test('ending the ride stops GPS and leaves the Parent inbox available',async()=>{
    await fx.update('trip',{_id:TR},{status:'completed',endTime:new Date()});
    const before=tally();
    emitLocation(d,0.063);
    await whenever(()=>!inTracking(P));
    assert.deepEqual(tally(),before);
    assert.equal((await call('/api/notifications/parent/'+P,{token:pt.accessToken})).data.unreadCount,1);
  });
  await t.test('logout revokes each session, disconnects its socket and blocks refresh',async()=>{
    const pd=afterSig(p,'disconnect'),dd=afterSig(d,'disconnect');
    const logout=(kind,token)=>call('/api/'+kind+'-auth/session/logout',{method:'POST',payload:{refreshToken:token}});
    assert.equal((await logout('parent',pt.refreshToken)).code,200);
    assert.equal((await logout('driver',dt.refreshToken)).code,200);
    await Promise.all([pd,dd]);
    assert.equal((await call('/api/notifications/parent/'+P,{token:pt.accessToken})).code,401);
    assert.equal((await call('/qa/captain-ready',{token:dt.accessToken})).code,401);
    const r=await call('/api/driver-auth/session/refresh',{method:'POST',payload:{refreshToken:dt.refreshToken}});
    assert.equal(r.code,401);assert.equal(q.connected,true);
  });
}
