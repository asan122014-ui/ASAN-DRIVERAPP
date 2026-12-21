import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {createServer} from 'node:http';
import express from 'express';
import {Server} from 'socket.io';
import {pathToFileURL} from 'node:url';
for(const name of ['ASAN_REHEARSAL_SOCKET_CLIENT','ASAN_REHEARSAL_PGLITE'])if(!process.env[name])throw new Error('Select the installed local fixture dependencies');
const {io:connect}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_SOCKET_CLIENT).href);
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
import {attachPostgresFeatures} from '../persistence/postgres/features.js';

test('composed SQL tracking on localhost with fictional people, trips and points',async t=>{
 const db=new PGlite(),app=express();
 let barrier=Promise.resolve();
 // PGlite uses one embedded connection. Serialize owned transactions for this
 // transport test; it is not verification of native multi-client lock behavior.
 const sql=(...a)=>db.query(...a);
 const pool={
  async query(...a){await barrier;return sql(...a);},
  async connect(){
   const before=barrier;let release;
   barrier=before.then(()=>new Promise(resolve=>{release=resolve;}));
   await before;await Promise.resolve();
   return {query:sql,release(){release();}};
  }
 };
 const oid=n=>n.toString(16).padStart(24,'0'),originTime=Date.parse('2026-12-14T10:00:00Z');
 let now=originTime;const clock=()=>now,at=()=>new Date(now);
 const p1=oid(1),p2=oid(2),p3=oid(3),d1=oid(4),d2=oid(5),
   c1=oid(6),c2=oid(7),c3=oid(8),c4=oid(9),inst=oid(10),staff=oid(11),route=oid(12),
   run=oid(13),t1=oid(14),t2=oid(15),i1=oid(16),i3=oid(17),i4=oid(18),school='Synthetic Training Institute',
   drv1='ASAN-T7-A',drv2='INST-T7-B',routePublic='synthetic-route-a',routeName='Training Route A';
 let server,io,sockets,legacy=0;
 const clients=[];
 try{
  await db.exec(await readFile(new URL('../persistence/postgres/migrations/001-operational-schema.sql',import.meta.url),'utf8'));
  for(const name of ['004-worker-runtime','005-authentication','006-finance','007-tracking-duty'])
   await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+name+'.sql',import.meta.url),'utf8'));
  assert.equal(attachPostgresFeatures(express(),pool).tracking,null);
  assert.throws(()=>attachPostgresFeatures(express(),pool,{tracking:{testOnly:true}}),/authentication/i);
  const conf={sessions:{secret:Buffer.alloc(32,83),clock},otp:{secret:Buffer.alloc(32,57),deliver:async()=>{throw Error('No external OTP');}}};
  assert.throws(()=>attachPostgresFeatures(express(),pool,{auth:conf,tracking:{testOnly:false}}),/explicit runtime mode/);
  const {auth,tracking,workers}=attachPostgresFeatures(app,pool,{auth:conf,tracking:{testOnly:true,clock,leaseMs:60000}});
  assert.throws(()=>workers.start(),/POSTGRES_WORKER_STARTUP_HOLD/);
  app.use((_req,res)=>{legacy++;res.status(418).json({legacy:true});});
  await sql(`INSERT INTO asan_app.institutes("_id",name,code,"adminEmail","driverPrefix","managedEnrollmentEnabled",location)
    VALUES($1,$2,'TEST-I','training@example.test','INST',true,'{"lat":17.43,"lng":78.42,"address":"Fictional campus"}')`,[inst,school]);
  await sql(`INSERT INTO asan_app.institute_users("_id",name,email,password,role,"instituteName","instituteCode")
    VALUES($1,'Synthetic Staff','boards@example.test','fixture-not-a-valid-password','Institute Admin',$2,'TEST-I')`,[staff,school]);
  for(const [index,id,managed] of [[1,p1,false],[2,p2,false],[3,p3,true]])await sql(`INSERT INTO asan_app.parents
    ("_id",name,email,phone,address,"homeLocation","accountSource","instituteId","instituteName","instituteReference")
    VALUES($1,'Synthetic Parent',$2,$3,'Fictional pickup','{"type":"Point","coordinates":[78.42,17.42]}',$4,$5,$6,$7)`,
    [id,'tracking-parent-'+index+'@example.test','987655000'+index,managed?'institute':'individual',managed?inst:null,managed?school:'',managed?'P-T7-'+index:'']);
  for(const [index,id,driverId,managed] of [[4,d1,drv1,false],[5,d2,drv2,true]])await sql(`INSERT INTO asan_app.drivers
    ("_id",name,phone,email,address,"vehicleNumber","vehicleType","licenseNumber","licenseFront","licenseBack","rcFront","rcBack",insurance,"idFront","idBack",status,"driverId","accountSource","instituteId","instituteName","instituteReference","lastLocation")
    VALUES($1,'Synthetic Captain',$2,$3,'Fictional address',$4,'Auto',$5,'fixture/front','fixture/back','fixture/rc','fixture/rcback','fixture/ins','fixture/id','fixture/idback','approved',$6,$7,$8,$9,$10,'{"lat":15,"lng":75}')`,
    [id,'987655001'+index,'tracking-captain-'+index+'@example.test','TS07T0'+index,'FAKE-LICENSE-'+index,driverId,managed?'institute':'individual',managed?inst:null,managed?school:'',managed?'D-T7-'+index:'']);
  await sql(`INSERT INTO asan_app.institute_records("_id",id,module,"instituteName",data,created,"routeDriverId","assignmentRevision") VALUES($1,$2,'Routes',$3,$4::jsonb,'2026-12-14',$5,7)`,
    [route,routePublic,school,JSON.stringify({'Route name':routeName,'Assigned driver ID':drv2}),drv2]);
  for(const [i,id,parent,driver,managed] of [[1,c1,p1,drv1,false],[2,c2,p2,drv1,false],[3,c3,p3,drv2,true],[4,c4,p3,drv2,true]])
   await sql(`INSERT INTO asan_app.children("_id",name,"parentId","driverId","accountSource","instituteId","instituteName","instituteReference",
     "assignedRouteId","assignedRouteName","pickupMode","pickupLocation","dropoffLocation","pickupTime","eveningPickup",location,"dropLocationCoords")
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'door_to_door','Fictional pickup','Fictional drop','07:30','15:30',
        '{"lat":17.42,"lng":78.42}','{"lat":17.43,"lng":78.42}')`,
    [id,'Synthetic Student '+i,parent,driver,managed?'institute':'individual',managed?inst:null,managed?school:'',managed?'C-T7-'+i:'',managed?routePublic:'',managed?routeName:'']);
  for(const [id,child,parent,driver,managed,paid] of [[i1,c1,p1,drv1,false,true],[i3,c3,p3,drv2,true,true],[i4,c4,p3,drv2,true,false]])
   await sql(`INSERT INTO asan_app.invoices ("_id","childId","parentId","driverId","billingSource","instituteId","instituteName","routeName",
     "month","ratePerKm","baseAmount","platformCommission","totalAmount","dueDate",status,"paymentStatus","paidAt")
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'2026-12',0,500,0,500,$9,$10,$11,$12)`,
     [id,child,parent,driver,managed?'institute_fixed':'distance',managed?inst:null,managed?school:'',managed?routeName:'',new Date(now+86400000),paid?'Paid':'Pending',paid?'Success':'Pending',paid?new Date(now-3600000):null]);
  const start=new Date(now-60000);
  await sql(`INSERT INTO asan_app.tracking_runs(id,driver_account_id,driver_id,trip_type,started_at)
     VALUES($1,$2,$3,'afternoon',$4)`,[run,d1,drv1,start]);
  for(const [id,child,parent] of [[t1,c1,p1],[t2,c2,p2]])
   await sql(`INSERT INTO asan_app.trips("_id",parent,child,"driverId","tripType","tracking_run_id","startTime","createdAt")
      VALUES($1,$2,$3,$4,'afternoon',$5,$6,$6)`,[id,parent,child,drv1,run,start]);
  const parentToken1=(await auth.sessions.issueSession({kind:'parent',accountId:p1})).token;
  const parentToken2=(await auth.sessions.issueSession({kind:'parent',accountId:p2})).token;
  const parentToken3=(await auth.sessions.issueSession({kind:'parent',accountId:p3})).token;
  const captain1=(await auth.sessions.issueSession({kind:'driver',accountId:d1})).token;
  const captain2=(await auth.sessions.issueSession({kind:'driver',accountId:d2})).token;
  const staffToken=(await auth.sessions.issueAccess({kind:'institute',accountId:staff})).token;
  server=createServer(app);io=new Server(server,{transports:['websocket'],serveClient:false});
  sockets=tracking.prepareSockets(io);assert.equal(sockets.namespace,'/asan-tracking-v2');sockets.start();
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  const request=async(path,token,body)=>{
   const res=await fetch(base+'/api/'+path,{method:body?'POST':'GET',headers:{...(token?{authorization:'Bearer '+token}:{}),...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
   return {status:res.status,data:await res.json(),headers:res.headers};
  };
  const createCaptainTrackingSocket=process.env.ASAN_CAPTAIN_TRACKING_SOCKET
   ? (await import(pathToFileURL(process.env.ASAN_CAPTAIN_TRACKING_SOCKET).href)).createCaptainTrackingSocket : null;
  if(createCaptainTrackingSocket)await t.test('Captain opens its own live tracking socket when the legacy manager is idle',async()=>{
   const oldManager=connect(base,{autoConnect:false,transports:['websocket']});
   const candidate=createCaptainTrackingSocket(base,captain1);
   clients.push(oldManager,candidate);
   assert.notEqual(candidate.io,oldManager.io);
   assert.equal(candidate.connected,false);
   const joined=once(candidate,'connect',{signal:AbortSignal.timeout(3500)});
   candidate.connect();
   await joined;
   assert.equal(oldManager.connected,false);
   candidate.disconnect();
  });
  async function socket(token,kind){
   const s=connect(base+sockets.namespace,{auth:{version:2,kind,token},transports:['websocket'],reconnection:false,forceNew:true,timeout:3000});
   clients.push(s);await Promise.race([once(s,'connect'),once(s,'connect_error').then(([e])=>Promise.reject(e))]);return s;
  }
  const ack=(s,event,data)=>new Promise((resolve,reject)=>s.timeout(5000).emit(event,data,(error,result)=>error?reject(error):resolve(result)));
  const watch=async(s,childId,runId)=>ack(s,'tracking:subscribe',{version:2,childId,runId});
  const sample=(s,runId,obs=now)=>ack(s,'tracking:location:v2',{version:2,runId,observedAtMs:obs,lat:17.42,lng:78.42,accuracy:8});
  let parent1,driver1,managedRun,driver2,managedSocket,freshManaged;
  await t.test('legacy tracking paths and old profile coordinates do not fall through',async()=>{
   const get=await request('driver/tracking?driverId='+drv1+'&childId='+c1,parentToken1);
   assert.equal(get.status,200,JSON.stringify(get.data));assert.equal(get.data.data.lastLocation,null);
   assert.match(get.headers.get('cache-control'),/no-store/);
   assert.equal((await request('driver/location?driverId='+drv1,parentToken1)).status,400);
   for(const path of ['driver/live-position','institute/live-map','institute/map-points','institute/records/Live%20tracking']){
    assert.equal((await request(path,staffToken)).status,501,path);
   }
   assert.equal(legacy,0);
  });
  await t.test('active Captain roster exposes only assigned current-run navigation fields',async()=>{
   const path='trip/active/'+drv1+'?roster=1';
   const own=await request(path,captain1);
   assert.equal(own.status,200,JSON.stringify(own.data));
   assert.deepEqual(own.data.data.map(x=>x._id).sort(),[c1,c2].sort());
   assert.ok(own.data.data.every(x=>x.runId===run&&x.location?.lat===17.42&&x.dropLocationCoords?.lat===17.43));
   assert.ok(own.data.data.every(x=>!('parent' in x)&&!('child' in x)));
   assert.match(own.headers.get('cache-control'),/no-store/);
   assert.equal((await request(path,captain2)).status,403);
   assert.equal((await request(path,parentToken1)).status,401);
   const legacy=await request('trip/active/'+drv1,captain1);
   assert.ok(legacy.data.data.every(x=>!('location' in x)&&!('dropLocationCoords' in x)));
   const history=await request('trip/history/'+drv1+'?roster=1',captain1);
   assert.ok(history.data.data.every(x=>!('location' in x)&&!('dropLocationCoords' in x)));
  });
  await t.test('real sockets deliver only the exact current sample to the paid owning Parent',async()=>{
   parent1=await socket(parentToken1,'parent');
   driver1=await socket(captain1,'driver');
   const second=await socket(parentToken2,'parent');
   assert.equal((await watch(second,c1,run)).success,false);
   assert.equal((await watch(second,c2,run)).success,false);
   assert.equal((await watch(parent1,c1,run)).success,true);
   assert.equal((await ack(driver1,'send_location',{lat:17.41,lng:78.41})).code,'TRACKING_V2_REQUIRED');
   const pending=once(parent1,'tracking:location:v2',{signal:AbortSignal.timeout(5000)});
   const sent=await sample(driver1,run);
   assert.equal(sent.success,true,JSON.stringify(sent));
   const [packet]=await pending;assert.equal(packet.observedAtMs,now);assert.equal(packet.childId,c1);assert.equal(packet.runId,run);assert.equal(packet.lat,17.42);
   const result=await request('driver/location?driverId='+drv1+'&childId='+c1+'&runId='+run,parentToken1);
   assert.equal(result.data.data.lastLocation.lat,17.42);
   assert.equal((await request('driver/location?driverId='+drv1+'&childId='+c1+'&runId='+run,parentToken2)).status,403);
   assert.equal((await sample(driver1,run)).success,false);
   assert.equal((await sample(driver1,run,now+10000)).success,false);
  });

  await t.test('three changing GPS points reach the Parent in order, also after reconnect',async()=>{
   const stranger=await socket(parentToken2,'parent');
   assert.equal((await watch(stranger,c1,run)).success,false);
   let unintended=0;stranger.on('tracking:location:v2',()=>{unintended++;});
   const points=[{lat:17.4202,lng:78.4201},{lat:17.4204,lng:78.4203},{lat:17.4206,lng:78.4208}];
   for(const [idx,point] of points.entries()){
    if(idx===2){parent1.disconnect();parent1=await socket(parentToken1,'parent');assert.equal((await watch(parent1,c1,run)).success,true);}
    now+=1250;
    const pending=once(parent1,'tracking:location:v2',{signal:AbortSignal.timeout(5000)});
    if(process.env.ASAN_CAPTAIN_LOCATION_DELIVERY){
     const {sendCaptainLocation}=await import(pathToFileURL(process.env.ASAN_CAPTAIN_LOCATION_DELIVERY).href);
     const sent=await new Promise(resolve=>{
      assert.equal(sendCaptainLocation({socket:driver1,runId:run,point:{observedAtMs:now,accuracy:8,...point},report:resolve,now:()=>now}),true);
     });
     assert.equal(sent,'server-accepted');
    }else{
     const sent=await ack(driver1,'tracking:location:v2',{version:2,runId:run,observedAtMs:now,accuracy:8,...point});
     assert.equal(sent.success,true,JSON.stringify(sent));
    }
    const [packet]=await pending;assert.equal(packet.observedAtMs,now);assert.equal(packet.childId,c1);assert.equal(packet.runId,run);
    assert.deepEqual({lat:packet.lat,lng:packet.lng},point);
    const current=await request('driver/location?driverId='+drv1+'&childId='+c1+'&runId='+run,parentToken1);
    assert.equal(current.status,200);
    assert.deepEqual({lat:current.data.data.lastLocation.lat,lng:current.data.data.lastLocation.lng},point);
   }
   assert.equal(unintended,0);
   now+=1250;
   const late=await ack(driver1,'tracking:location:v2',{version:2,runId:run,observedAtMs:now-2500,accuracy:8,...points[0]});
   assert.equal(late.success,false);
   const current=await request('driver/location?driverId='+drv1+'&childId='+c1+'&runId='+run,parentToken1);
   assert.deepEqual({lat:current.data.data.lastLocation.lat,lng:current.data.data.lastLocation.lng},points.at(-1));
  });
  await t.test('a linked School booking cannot borrow a different paid invoice',async()=>{
   const bid=oid(30),pid=oid(31);
   const quote={currency:'INR',vehicleType:'AUTO',workingDays:20,childCount:1,ratePerKm:14,distanceCharge:400,additionalChildCharge:0,rideSubtotal:400,platformFee:8,tax:0,totalMonthly:408,expiresAt:new Date(now+60000).toISOString()};
   await sql(`INSERT INTO asan_app.bookings ("_id","parentId","childId",child,route,quote,"driverChoice","assignedDriverId",status,"serviceStartsAt","serviceEndsAt","paidAt")
      VALUES($1,$2,$3,'{"name":"Fictional","age":12,"school":"Test School"}','{"pickup":"Fictional pickup","dropoff":"Fictional school","distanceKm":1}',
        $4::jsonb,'existing',$5,'active',$6,$7,$6)`,[bid,p1,c1,JSON.stringify(quote),drv1,start,new Date(now+86400000)]);
   await sql('UPDATE asan_app.children SET "activeBookingId"=$2 WHERE "_id"=$1',[c1,bid]);
   const path='driver/tracking?driverId='+drv1+'&childId='+c1+'&runId='+run;
   assert.equal((await request(path,parentToken1)).status,403);
   await sql(`INSERT INTO asan_app.bookingpayments ("_id","parentId","bookingId","orderId","idempotencyKey",amount,environment,provider,status,"paymentId","paidAt")
      VALUES($1,$2,$3,'order_FictionalTrack','tracking-fixture',408,'sandbox','razorpay','PAID','pay_FictionalTrack',$4)`,[pid,p1,bid,start]);
   await sql('UPDATE asan_app.bookings SET "paymentId"=$2 WHERE "_id"=$1',[bid,pid]);
   assert.equal((await request(path,parentToken1)).status,200);
   await sql('UPDATE asan_app.bookingpayments SET status=\'REFUNDED\' WHERE "_id"=$1',[pid]);
   assert.equal((await request(path,parentToken1)).status,403);
   await sql('UPDATE asan_app.children SET "activeBookingId"=NULL WHERE "_id"=$1',[c1]);
  });
  await t.test('delivery stops immediately after drop; old samples and a revoked Parent are denied',async()=>{
   await sql('UPDATE asan_app.trips SET "dropStatus"=true WHERE "_id"=$1',[t1]);
   await assert.rejects(tracking.location.pointForParent({token:parentToken1,childId:c1,runId:run,observedAtMs:now}),e=>e.status===403);
   now+=2000;
   assert.equal((await sample(driver1,run)).success,false);
   await sql('UPDATE asan_app.trips SET "dropStatus"=false WHERE "_id"=$1',[t1]);
   const old=originTime;now+=17000;
   const snapshot=await request('driver/location?driverId='+drv1+'&childId='+c1,parentToken1);
   assert.equal(snapshot.data.data.lastLocation,null);
   await assert.rejects(tracking.location.pointForParent({token:parentToken1,childId:c1,runId:run,observedAtMs:old}),e=>e.status===409);
   await sql('UPDATE asan_app.parents SET "sessionVersion"="sessionVersion"+1 WHERE "_id"=$1',[p1]);
   assert.equal((await request('driver/location?driverId='+drv1+'&childId='+c1,parentToken1)).status,401);
   assert.equal((await sample(driver1,run)).success,true);
  });
  await t.test('Institute duty start preserves the whole assigned roster but only the paid child can track',async()=>{
   const started=await request('trip/start',captain2,{driverId:drv2,tripType:'afternoon',routeId:routePublic});
   assert.equal(started.status,200,JSON.stringify(started.data));managedRun=started.data.runId;
   assert.equal(started.data.data.length,2);
   const roster=await request('trip/active/'+drv2+'?roster=1',captain2);
   assert.equal(roster.status,200,JSON.stringify(roster.data));
   assert.deepEqual(roster.data.data.map(x=>x._id).sort(),[c3,c4].sort());
   assert.ok(roster.data.data.every(x=>x.runId===managedRun));
   const dash=await request('institute-app/parent',parentToken3);assert.equal(dash.status,200,JSON.stringify(dash.data));
   const paid=dash.data.children.find(child=>child._id===c3),unpaid=dash.data.children.find(child=>child._id===c4);
   assert.equal(paid.trackingAccess.canTrack,true,JSON.stringify(paid));assert.equal(paid.trackingAccess.runId,managedRun);
   assert.equal(unpaid.trackingAccess.canTrack,false);assert.equal(unpaid.trackingAccess.reason,'payment_required');
   assert.ok(!JSON.stringify(dash.data).includes('lastLocation'));
   const board=await request('institute/duty/current',staffToken);assert.equal(board.status,200,JSON.stringify(board.data));
   assert.ok(!JSON.stringify(board.data).includes('latitude'));assert.ok(!JSON.stringify(board.data).includes('Synthetic Student'));
   assert.equal((await request('trip/end',captain2,{driverId:drv2,runId:managedRun})).status,409);
   assert.equal((await request('trip/pickup/'+started.data.data[0]._id,captain2,{})).status,409);
   managedSocket=await socket(parentToken3,'parent');driver2=await socket(captain2,'driver');
   assert.equal((await watch(managedSocket,c4,managedRun)).success,false);
   assert.equal((await watch(managedSocket,c3,managedRun)).success,true);
   const pending=once(managedSocket,'tracking:location:v2',{signal:AbortSignal.timeout(5000)});freshManaged=now;
   assert.equal((await sample(driver2,managedRun)).success,true);
   assert.equal((await pending)[0].runId,managedRun);
  });
  await t.test('route revision and duty end revoke locations without leaving a stored GPS trail',async()=>{
   const args={token:parentToken3,childId:c3,runId:managedRun,observedAtMs:freshManaged};
   await sql('UPDATE asan_app.institute_records SET "routeDriverId"=NULL WHERE "_id"=$1',[route]);
   assert.deepEqual((await request('trip/active/'+drv2+'?roster=1',captain2)).data.data,[]);
   await assert.rejects(tracking.location.pointForParent(args),e=>e.status===403);
   await sql('UPDATE asan_app.institute_records SET "routeDriverId"=$2,"assignmentRevision"=8 WHERE "_id"=$1',[route,drv2]);
   await assert.rejects(tracking.location.pointForParent(args),e=>e.status===403);
   now+=1000;
   assert.equal((await sample(driver2,managedRun)).success,false);
   await sql('UPDATE asan_app.tracking_runs SET ended_at=$2 WHERE id=$1',[managedRun,at()]);
   assert.equal((await sql('SELECT run_id FROM asan_app.tracking_latest WHERE run_id=$1',[managedRun])).rows.length,0);
   now+=35000;
   const pruned=await tracking.location.pruneLatest();
   assert.ok(pruned.pruned>=1);
   assert.equal((await sql('SELECT run_id FROM asan_app.tracking_latest')).rows.length,0);
   assert.equal(legacy,0);
  });
 }finally{
  for(const client of clients)client.disconnect();
  if(sockets)await sockets.stop();
  if(io)await new Promise(resolve=>io.close(resolve));
  else if(server?.listening)await new Promise(resolve=>server.close(resolve));
  await barrier;
  await db.close();
 }
});
