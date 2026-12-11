import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {test,before,after,beforeEach,afterEach} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {io} from 'socket.io-client';
import {createAuthTrackingStore} from './authTrackingStore.js';
import {openRehearsal} from './rehearsalServer.js';
import {openManagedFixture} from './neonFixture.js';

const managed=process.env.ASAN_AUTH_TRACKING_NEON==='1';
const timeout=managed?20_000:2500;
const p='111111111111111111111111', other='222222222222222222222222', d='333333333333333333333333', inst='444444444444444444444444';
const rider='qa-parent@example.test', otherEmail='qa-other@example.test', instEmail='qa-school@example.test';
const driver='QA-DRIVER-ONE', child='child-qa-one', schoolChild='child-qa-institute';
const firstTime=Date.parse('2026-12-14T03:00:00Z');
const iso=(ts=firstTime)=>new Date(ts).toISOString();
const location={lat:0.42,lng:0.53,eta:'5 min',speed:21,heading:245,accuracy:4};
let db, app, store, inbox, now, sockets;

before(async()=>{
  if(managed){
    db=await openManagedFixture({host:process.env.ASAN_AUTH_TRACKING_HOST,password:process.env.ASAN_AUTH_TRACKING_PASSWORD});
    return;
  }
  db=new PGlite();
  await db.exec(await readFile(new URL('schema.sql',import.meta.url),'utf8'));
  await db.exec([
    'CREATE ROLE auth_tracking_local NOLOGIN',
    'GRANT USAGE ON SCHEMA auth_tracking_probe TO auth_tracking_local',
    'GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA auth_tracking_probe TO auth_tracking_local',
    'SET ROLE auth_tracking_local'
  ].join(';'));
});
after(async()=>{if(db){try{await db.assertEmpty?.();}finally{await db.close();}}});
beforeEach(async()=>{
  inbox=new Map();now=firstTime;sockets=[];
  await db.query([
    'INSERT INTO auth_tracking_probe.accounts(id,kind,email,driver_id,driver_status,institute_id) VALUES',
    "($1,'parent',$2,NULL,NULL,NULL),($3,'parent',$4,NULL,NULL,NULL),($5,'driver','qa-driver@example.test',$6,'approved',NULL),",
    "($7,'parent',$8,NULL,NULL,'inst-demo')"
  ].join(' '),[p,rider,other,otherEmail,d,driver,inst,instEmail]);
  store=createAuthTrackingStore(db,{secret:randomBytes(32),now:()=>now});
  app=await openRehearsal(store,(email,code)=>inbox.set(email,code));
});
afterEach(async()=>{
  for(const socket of sockets??[]) socket.disconnect();
  await app?.close();
  for(const table of ['locations','trips','invoices','bookings','children','sessions','challenges','accounts']){
    if(!db) return;
    await db.query('DELETE FROM auth_tracking_probe.'+table);
  }
  const counts=await db.query('SELECT count(*)::int AS count FROM auth_tracking_probe.accounts');
  assert.equal(counts.rows[0].count,0);
});

async function call(path,body,token){
  const response=await fetch(app.url+'/fixture/'+path,{
    method:body===undefined?'GET':'POST',
    headers:{...(token?{authorization:'Bearer '+token}:{}),...(body===undefined?{}:{'content-type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body)
  });
  return {status:response.status,body:await response.json()};
}
const start=(email=rider)=>call('otp',{email});
const verify=(code,email=rider)=>call('sign-in',{email,code});
async function login(email=rider){
  assert.deepEqual(await start(email),{status:202,body:{accepted:true}});
  const response=await verify(inbox.get(email),email);
  assert.equal(response.status,200);
  return response.body;
}
const wrong=code=> (code[0]==='9'?'0':'9')+code.slice(1);
async function connect(token){
  const socket=io(app.url,{auth:{token},transports:['websocket'],reconnection:false,forceNew:true,timeout});
  sockets.push(socket);
  await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);});
  return socket;
}
const ack=(socket,event,data)=>socket.timeout(timeout).emitWithAck(event,data);
const join=(socket,id=driver)=>ack(socket,'join_driver_room',{driverId:id});
const send=(socket,point=location)=>ack(socket,'send_location',point);
const expectEvent=(socket,name)=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{socket.off(name,onEvent);reject(new Error('No '+name+' event'));},timeout);
  function onEvent(data){clearTimeout(timer);resolve(data);}
  socket.once(name,onEvent);
});
async function trackingSeed({parent=p,id=child,instituteId=null,route=null,status='in_transit',booking=true,paid=true,coupon=false,active=true}={}){
  await db.query('INSERT INTO auth_tracking_probe.children VALUES($1,$2,$3,$4,$5,$6)',[id,parent,driver,instituteId,route,booking?'booking-qa':null]);
  if(booking)await db.query('INSERT INTO auth_tracking_probe.bookings VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    ['booking-qa',id,parent,driver,active?'active':'pending',paid?iso(now-10_000):null,coupon?iso(now-10_000):null,iso(now-50_000),iso(now+30*86400_000)]);
  await db.query('INSERT INTO auth_tracking_probe.trips VALUES($1,$2,$3,$4,$5,$6)',[id,parent,driver,status,status==='in_transit'?iso(now-1000):null,null]);
}
const storeRows=async table=>(await db.query('SELECT * FROM auth_tracking_probe.'+table)).rows;

test('Parent gets a fake OTP, signs in and reads their own account; no code or raw refresh token is stored or exposed',async()=>{
  const session=await login();
  assert.deepEqual(await call('account',undefined,session.accessToken),{status:200,body:{id:p}});
  assert.deepEqual(await call('account',undefined,(await login(otherEmail)).accessToken),{status:200,body:{id:other}});
  assert.ok((await storeRows('challenges')).every(row=>row.used && row.digest.length===64 && !('code' in row)));
  assert.ok((await storeRows('sessions')).every(row=>row.current_hash.length===64 && row.current_hash!==session.refreshToken.split('.')[1]));
  assert.deepEqual(await start('not-a-user@example.test'),{status:202,body:{accepted:true}});
  assert.equal(inbox.has('not-a-user@example.test'),false);
});

test('Expired codes and five failed attempts do not create a session; a newly sent code still works',async()=>{
  await start();const old=inbox.get(rider);now+=300_001;
  assert.equal((await verify(old)).status,400);
  await start();const pending=inbox.get(rider);
  for(let i=0;i<5;i++)assert.equal((await verify(wrong(pending))).status,400);
  assert.equal((await verify(pending)).status,400);
  assert.equal((await storeRows('challenges'))[0].attempts,5);
  assert.equal((await storeRows('sessions')).length,0);
  await login();
  assert.equal((await storeRows('sessions')).length,1);
});

test('Eight parallel submissions of a valid OTP produce exactly one PostgreSQL session',async()=>{
  await start();const code=inbox.get(rider);
  const batch=()=>Promise.all(Array.from({length:8},()=>verify(code)));
  const replies=await (managed?db.race('WITH consumed AS',8,batch):batch());
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,400,400,400,400,400,400,400]);
  assert.equal((await storeRows('sessions')).length,1);
});

test('Expired access is rejected; refresh rotates once and a bounded same-operation retry gets the same result',async()=>{
  const session=await login();
  now+=7*86400_000+1000;
  assert.equal((await call('account',undefined,session.accessToken)).status,401);
  const args={refreshToken:session.refreshToken,rotationId:randomUUID()};
  const batch=()=>Promise.all(Array.from({length:6},()=>call('refresh',args)));
  const outcomes=await (managed?db.race('UPDATE auth_tracking_probe.sessions s SET current_hash=',6,batch):batch());
  assert.ok(outcomes.every(x=>x.status===200));
  assert.equal(new Set(outcomes.map(x=>x.body.refreshToken)).size,1);
  const renewed=outcomes[0].body;
  assert.notEqual(renewed.refreshToken,session.refreshToken);
  assert.equal((await call('account',undefined,renewed.accessToken)).status,200);
  now+=30_001;
  assert.equal((await call('refresh',args)).status,401);
  assert.equal((await storeRows('sessions')).length,1);
});

test('Logout closes only that session and prevents refresh while a second login still works',async()=>{
  const account=await login(), second=await login();
  const viewer=await connect(account.accessToken), secondViewer=await connect(second.accessToken);
  const disconnected=expectEvent(viewer,'disconnect');
  assert.equal((await call('logout',{},account.accessToken)).status,200);
  await disconnected;
  assert.ok(secondViewer.connected);
  assert.equal((await call('account',undefined,account.accessToken)).status,401);
  assert.equal((await call('refresh',{refreshToken:account.refreshToken,rotationId:randomUUID()})).status,401);
  assert.equal((await call('account',undefined,second.accessToken)).status,200);
});

test('A deactivated Parent or old account-version session loses access and is disconnected',async()=>{
  const account=await login(), another=await login(otherEmail);
  const viewer=await connect(another.accessToken), closed=expectEvent(viewer,'disconnect');
  await db.query('UPDATE auth_tracking_probe.accounts SET active=false WHERE id=$1',[other]);
  await db.query('UPDATE auth_tracking_probe.accounts SET session_version=session_version+1 WHERE id=$1',[p]);
  assert.equal((await call('account',undefined,account.accessToken)).status,401);
  assert.equal((await call('account',undefined,another.accessToken)).status,401);
  await closed;
});

test('School tracking streams simulated GPS to the assigned Parent only and saves the last fix',async()=>{
  await trackingSeed();
  const parent=await connect((await login()).accessToken), otherParent=await connect((await login(otherEmail)).accessToken);
  const captain=await connect((await store.fixtureDriverSession(d)).accessToken);
  const seen=[];otherParent.on('live_location',data=>seen.push(data));
  assert.deepEqual(await join(parent),{joined:true});
  assert.deepEqual(await join(otherParent),{joined:false});
  const event=expectEvent(parent,'live_location');
  assert.deepEqual(await send(captain),{accepted:true});
  const row=await event;
  assert.deepEqual(row,{driverId:driver,...location,updatedAt:iso(now)});
  // Events to the nonmember cannot arrive before the same socket's next ack.
  assert.deepEqual(await join(otherParent),{joined:false});
  assert.deepEqual(seen,[]);
  assert.equal((await storeRows('locations'))[0].lat,location.lat);
});

test('School tracking requires a started trip and paid in-window service; a covering coupon also qualifies',async()=>{
  await trackingSeed({status:'scheduled',paid:false});
  const socket=await connect((await login()).accessToken);
  assert.deepEqual(await join(socket),{joined:false});
  await db.query("UPDATE auth_tracking_probe.trips SET status='in_transit',start_time=$1",[iso(now)]);
  assert.deepEqual(await join(socket),{joined:false});
  await db.query('UPDATE auth_tracking_probe.bookings SET coupon_at=$1',[iso(now)]);
  assert.deepEqual(await join(socket),{joined:true});
  await db.query('UPDATE auth_tracking_probe.bookings SET ends_at=$1',[iso(now)]);
  assert.deepEqual(await join(socket),{joined:false});
});

test('Legacy School tracking needs a confirmed invoice for the current IST billing month',async()=>{
  await trackingSeed({booking:false});
  const socket=await connect((await login()).accessToken);
  await db.query("INSERT INTO auth_tracking_probe.invoices VALUES($1,$2,$3,NULL,'legacy','2026-11','Paid','Success')",[child,p,driver]);
  assert.deepEqual(await join(socket),{joined:false});
  await db.query("UPDATE auth_tracking_probe.invoices SET month='2026-12',payment_status='Pending'");
  assert.deepEqual(await join(socket),{joined:false});
  await db.query("UPDATE auth_tracking_probe.invoices SET payment_status='Success'");
  assert.deepEqual(await join(socket),{joined:true});
});

test('Institute tracking needs its assigned route, same-institute confirmed invoice, and active trip',async()=>{
  await trackingSeed({parent:inst,id:schoolChild,instituteId:'inst-demo',booking:false,route:'Route A'});
  const outside=await connect((await login()).accessToken), school=await connect((await login(instEmail)).accessToken);
  await db.query("INSERT INTO auth_tracking_probe.invoices VALUES($1,$2,$3,'other-school','institute_fixed','2026-12','Paid','Success')",[schoolChild,inst,driver]);
  assert.deepEqual(await join(school),{joined:false});
  await db.query("UPDATE auth_tracking_probe.invoices SET institute_id='inst-demo'");
  assert.deepEqual(await join(outside),{joined:false});
  assert.deepEqual(await join(school),{joined:true});
  await db.query('UPDATE auth_tracking_probe.children SET route_name=NULL WHERE id=$1',[schoolChild]);
  assert.deepEqual(await join(school),{joined:false});
});

test('After arrival, already-subscribed Parents stop receiving locations',async()=>{
  await trackingSeed();
  const viewer=await connect((await login()).accessToken), captain=await connect((await store.fixtureDriverSession(d)).accessToken);
  assert.deepEqual(await join(viewer),{joined:true});
  let next=expectEvent(viewer,'live_location');await send(captain);await next;
  await db.query("UPDATE auth_tracking_probe.trips SET status='completed',end_time=$1",[iso(now)]);
  const later=[];viewer.on('live_location',fix=>later.push(fix));
  assert.deepEqual(await send(captain,{...location,lat:0.380}),{accepted:true});
  assert.deepEqual(await join(viewer),{joined:false});
  assert.deepEqual(later,[]);
  assert.equal((await storeRows('locations'))[0].lat,0.380);
});

test('Only active approved drivers can persist GPS; invalid or stale fixes do not replace the last valid location',async()=>{
  const viewer=await connect((await login()).accessToken), captain=await connect((await store.fixtureDriverSession(d)).accessToken);
  assert.deepEqual(await send(viewer),{accepted:false});
  assert.deepEqual(await send(captain,{...location,lat:91}),{accepted:false});
  assert.equal((await storeRows('locations')).length,0);
  assert.deepEqual(await send(captain),{accepted:true});
  now-=100;
  assert.deepEqual(await send(captain,{...location,lat:1}),{accepted:false});
  now+=1000;
  await db.query("UPDATE auth_tracking_probe.accounts SET driver_status='suspended' WHERE id=$1",[d]);
  assert.deepEqual(await send(captain,{...location,lat:2}),{accepted:false});
  assert.equal((await storeRows('locations'))[0].lat,location.lat);
});

test('An expired tracking session loses the live stream; after reauthentication the Parent can follow the active ride',async()=>{
  await trackingSeed();
  const account=await login(), old=await connect(account.accessToken);
  assert.deepEqual(await join(old),{joined:true});
  const closed=expectEvent(old,'disconnect');
  now+=7*86400_000+1000;
  const captain=await connect((await store.fixtureDriverSession(d)).accessToken);
  assert.deepEqual(await send(captain),{accepted:true});
  await closed;
  const next=await connect((await login()).accessToken);
  assert.deepEqual(await join(next),{joined:true});
  const event=expectEvent(next,'live_location');
  assert.deepEqual(await send(captain),{accepted:true});
  assert.equal((await event).driverId,driver);
});
