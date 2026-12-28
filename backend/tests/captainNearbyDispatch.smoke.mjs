import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
import express from 'express';
import {createSchoolBookingsRouter} from '../persistence/postgres/schoolBookings.js';
import {mountSchoolOfferRelease} from '../runtime/postgres/schoolOfferRelease.js';
import {createSchoolOfferTerminal} from '../persistence/postgres/schoolOfferAcceptance.js';
import {createPostgresAuthSessions} from '../persistence/postgres/authSessionsCore.js';
import {saveEntity} from '../persistence/postgres/entities.js';
import {createCaptainDispatchAvailability,validateDispatchPosition} from '../persistence/postgres/captainDispatchAvailability.js';
import {createNearbyDispatchWorker} from '../runtime/postgres/nearbyDispatchWorker.js';
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
test('nearby auto dispatch uses only fresh on-duty drivers, broadcasts to all eligible recipients and grants exactly one winner, and preserves direct offers',async()=>{
 const db=new PGlite(),p='ab'.repeat(12),ids=['bc','cd','de','ef','fa'].map(x=>x.repeat(12)),refs=ids.map((_,i)=>'ASAN-TEST0'+i);
 let time=+new Date('2031-04-01T07:00:00Z');
 const clock=()=>new Date(time),query=(sql,args)=>db.query(sql,args),pool={query,connect:async()=>({query,release(){}})};
 await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN');
 for(const name of ['001-operational-schema','004-worker-runtime','005-authentication','006-finance','021-school-offer-runtime-permissions','024-parent-direct-school-offers','027-captain-nearby-dispatch'])
  await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+name+'.sql',import.meta.url),'utf8'));
 await saveEntity(pool,'parents',{_id:p,name:'Fictional Parent',email:'parent@example.invalid',phone:'+919876540001',address:'Synthetic'});
 for(const [i,_id] of ids.entries())await saveEntity(pool,'drivers',{_id,driverId:refs[i],name:'Fictional Driver',email:'captain'+i+'@example.invalid',phone:'987654000'+i,address:'Synthetic',vehicleNumber:'TS00AA000'+i,vehicleType:i===4?'van':'auto',licenseNumber:'fake',licenseFront:'fake',licenseBack:'fake',rcFront:'fake',rcBack:'fake',insurance:'fake',idFront:'fake',idBack:'fake',status:'approved'});
 const sessions=createPostgresAuthSessions(pool,{secret:Buffer.alloc(32,91),clock:()=>time});
 const driverAuth={authenticate:async(token,c)=>({row:await sessions.verifyAccess(token,{kind:'driver'},c)})};
 const options={productionEnabled:true,directSchoolOffers:true,nearbyDispatch:true,sessions,driverAuth,clock};
 const terminal=createSchoolOfferTerminal(pool,options);
 const app=express();app.use(express.json());app.use('/api/bookings',createSchoolBookingsRouter(pool,{authenticate:sessions.verifyAccess,clock,directSchoolOffers:true,nearbyDispatch:true,routeEstimator:async()=>({distanceKm:2,durationMinutes:10})}));
 mountSchoolOfferRelease(app,pool,{sessions,clock,directSchoolOffers:true,nearbyDispatch:true});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 const parent=(await sessions.issueSession({kind:'parent',accountId:p})).token;
 const tokens=[];for(const id of ids)tokens.push((await sessions.issueSession({kind:'driver',accountId:id})).token);
 const availability=createCaptainDispatchAvailability(pool,{sessions,clock});
 const pos=lat=>({latitude:lat,longitude:78,accuracy:20,timestamp:time});
 const worker=createNearbyDispatchWorker(pool,{sessions,clock});
 const route={pickup:'Fictional pickup, Hyderabad',dropoff:'Fictional school',pickupTime:'7:45 AM',schoolPickupTime:'4:00 PM',pickupCoordinates:{lat:17,lng:78},dropoffCoordinates:{lat:17.01,lng:78.01}};
 async function http(method,path,t,body){const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method,headers:{Authorization:'Bearer '+t,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,body:await r.json()};}
 const submit=async(name,direct=false)=>{
  const child={name,school:'Fictional school',age:10};
  const quote=await http('POST','/api/bookings/quote',parent,{child,route,vehicleType:'AUTO'});
  assert.equal(quote.status,200,JSON.stringify(quote));
  return http('POST','/api/bookings/request',parent,{child,children:[child],route,quote:quote.body.data.quote,driverChoice:direct?'existing':'new',...(direct?{requestedDriverId:refs[0]}:{}),startDate:'2031-04-20'});
 };
 const list=idx=>http('GET','/api/driver-request/offers',tokens[idx]);
 const action=(id,idx,verb)=>http('PUT','/api/driver-request/'+id+'/'+verb,tokens[idx],{});
 try{
  // Nearest driver zero is OFF. Driver four has the wrong vehicle.
  const leases=[];for(const [i,lat] of [[1,17.008],[2,17.02],[3,17.2],[4,17.001]])leases[i]=await availability.toggle(tokens[i],{onDuty:true,position:pos(lat)});
  assert.equal((await availability.state(tokens[0])).onDuty,false);
  assert.equal((await availability.state(tokens[1])).onDuty,true);
  await assert.rejects(availability.toggle(parent,{onDuty:true,position:pos(17)}));
  assert.throws(()=>validateDispatchPosition({...pos(17),timestamp:time-180000},clock()));
  const made=await submit('Synthetic nearby');assert.equal(made.status,201,JSON.stringify(made));
  assert.equal(made.body.data.nearby.broadcastSent,true);assert.deepEqual(made.body.data.request.currentOfferDriverIds,[]);assert.equal((await query('SELECT count(*)::int AS n FROM asan_app.nearby_dispatch_recipients')).rows[0].n,2);
  assert.equal((await list(0)).body.data.length,0);
  assert.equal((await http('GET','/api/bookings/mine',parent)).body.data[0].driverRequestId.dispatchMode,'nearby');
  assert.equal((await list(3)).body.data.length,0);
  assert.equal((await list(4)).body.data.length,0);
  const first=(await list(1)).body.data[0],second=(await list(2)).body.data[0];
  assert.ok(first?.requestId.endsWith('-nearby'));assert.ok(second?.requestId.endsWith('-nearby'));
  assert.equal(first.expiresAt,second.expiresAt);
  assert.equal((await action(first.requestId,2,'accept')).status,409);
  assert.equal((await action(first.requestId,1,'decline')).status,200);
  assert.equal((await list(1)).body.data.length,0);
  assert.equal((await list(2)).body.data[0].requestId,second.requestId);
  const count=async()=>Number((await query('SELECT count(*) AS n FROM asan_app.nearby_dispatch_recipients')).rows[0].n);
  assert.equal(await count(),2);await worker.runOnce();assert.equal(await count(),2);
  // Second driver stays eligible after first declines; accepting closes batch.
  assert.equal((await action(second.requestId,2,'accept')).status,200);
  assert.equal((await action(first.requestId,1,'accept')).status,409);
  assert.equal((await action(second.requestId,2,'accept')).status,409);
  // Another broadcast demonstrates winner closes an as-yet non-declined recipient.
  const other=await submit('Synthetic competition');assert.equal(other.status,201,JSON.stringify(other));
  const c1=(await list(1)).body.data[0],c2=(await list(2)).body.data[0];
  assert.ok(c1&&c2);assert.equal((await action(c1.requestId,1,'accept')).status,200);
  assert.equal((await action(c2.requestId,2,'accept')).status,409);
  assert.equal((await list(2)).body.data.length,0);
  const pending=await submit('Synthetic off duty');assert.equal(pending.status,201);
  const offered=(await list(2)).body.data[0];
  await availability.toggle(tokens[2],{onDuty:false});
  assert.equal((await list(2)).body.data.length,0);
  assert.equal((await action(offered.requestId,2,'accept')).status,409);
  await assert.rejects(availability.heartbeat(leases[2].lease,{position:pos(17.02)}));
  time+=121000;await worker.runOnce();
  assert.equal((await list(1)).body.data.length,0);
  const allDecline=await submit('Synthetic all decline');assert.equal(allDecline.status,201);assert.equal(allDecline.body.data.nearby.broadcastSent,true);
  const last=(await list(1)).body.data[0];assert.ok(last);
  assert.equal((await action(last.requestId,1,'decline')).status,200);
  assert.equal((await query('SELECT state FROM asan_app.nearby_dispatch_batches WHERE request_id=$1',[allDecline.body.data.request._id])).rows[0].state,'closed');
  assert.equal(await count(),7); // 2+2+2+1 and no additional offers
  await worker.runOnce();assert.equal(await count(),7);
  await availability.toggle(tokens[1],{onDuty:false});
  const none=await submit('Synthetic nobody nearby');assert.equal(none.status,201);assert.equal(none.body.data.nearby.broadcastSent,false);
  assert.equal(await count(),7);
    const direct=await submit('Synthetic explicitly requested',true);assert.equal(direct.status,201,JSON.stringify(direct));
  const explicit=(await list(0)).body.data[0];assert.ok(explicit?.requestId.endsWith('-g1'));
  assert.equal((await action(explicit.requestId,0,'accept')).status,200);
  assert.equal((await query('SELECT count(*)::int AS n FROM asan_app.bookingpayments')).rows[0].n,0);
  assert.equal((await query('SELECT count(*)::int AS n FROM asan_app.booking_checkout_intents')).rows[0].n,0);
  time+=12*60000;await worker.runOnce();
  const row=(await query('SELECT on_duty,latitude,lease_hash FROM asan_app.captain_dispatch_availability WHERE driver_id=$1',[ids[3]])).rows[0];
  assert.deepEqual(row,{on_duty:false,latitude:null,lease_hash:null});
 }finally{server.close();await once(server,'close');await db.close();}
});
