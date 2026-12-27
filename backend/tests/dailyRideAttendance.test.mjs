import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import express from 'express';
import {once} from 'node:events';
import {PGlite} from '@electric-sql/pglite';
import {rideAttendanceWindow,getDailyAttendance,submitDailyAttendance,queueAttendanceReminders,mountDailyRideAttendance} from '../persistence/postgres/dailyRideAttendance.js';
import {parentPushPreview} from '../runtime/postgres/parentPushMessages.js';
import {captainPushPreview} from '../runtime/postgres/captainPushMessages.js';
const id=x=>x.repeat(24),p1=id('a'),p2=id('b'),p3=id('c'),d1=id('d'),d2=id('e'),c1=id('1'),c2=id('2'),c3=id('3');
const driver1='ASAN-ABC123',driver2='ASAN-XYZ789';
test('exact IST night window across midnight, New Year and cutoff',()=>{
 for(const [at,open,date] of [['2026-12-31T15:29:59Z',false,'2026-12-31'],['2026-12-31T15:30:00Z',true,'2027-01-01'],['2026-12-31T18:30:00Z',true,'2027-01-01'],['2027-01-01T00:29:59Z',true,'2027-01-01'],['2027-01-01T00:30:00Z',false,'2027-01-01']]){
  const w=rideAttendanceWindow(at);assert.equal(w.open,open);assert.equal(w.rideDay,date);
 }
});
test('real SQL fixture: scoped two-way response, exact daily reminder and no trip/payment mutations',async()=>{
 const db=new PGlite();let now=new Date('2026-12-27T15:30:00Z');
 const q=(text,args)=>db.query(text,args);
 const pool={connect:async()=>({query:(text,args)=>text==='SELECT clock_timestamp() AS now'?Promise.resolve({rows:[{now}]}):q(text,args),release(){}})};
 const actors={p1:{id:p1,accountSource:'individual',instituteId:null},p2:{id:p2,accountSource:'individual',instituteId:null},p3:{id:p3,accountSource:'individual',instituteId:null},d1:{id:d1,status:'approved',accountSource:'individual',instituteId:null},d2:{id:d2,status:'approved',accountSource:'individual',instituteId:null}};
 const sessions={async verifyAccess(token,{kind}){if(!actors[token]||!token.startsWith(kind==='parent'?'p':'d'))throw Object.assign(Error('Unauthorized'),{status:401});return actors[token];}};
 try{
  for(const name of ['001-operational-schema','026-daily-ride-attendance'])await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for(const [i,p] of [[1,p1],[2,p2],[3,p3]])await q(`INSERT INTO asan_app.parents("_id",name,email,phone,address,"homeLocation") VALUES($1,$2,$3,$4,'Fixture','{"type":"Point","coordinates":[78.42,17.42]}')`,[p,'Test Parent '+i,'test-parent-'+i+'@example.invalid','999990000'+i]);
  for(const [i,d,ref] of [[1,d1,driver1],[2,d2,driver2]])await q(`INSERT INTO asan_app.drivers("_id",name,phone,email,address,"vehicleNumber","vehicleType","licenseNumber","licenseFront","licenseBack","rcFront","rcBack",insurance,"idFront","idBack",status,"driverId") VALUES($1,'Fixture Captain',$2,$3,'Fixture',$4,'Auto',$5,'x','x','x','x','x','x','x','approved',$6)`,[d,'999991000'+i,'test-driver-'+i+'@example.invalid','TS00TEST'+i,'LIC'+i,ref]);
  await q("BEGIN");
  for(const [i,ch,p,ref] of [[1,c1,p1,driver1],[2,c2,p2,driver1],[3,c3,p3,driver2]]){
   const bookingId=id(String(3+i)),paymentId=id(String(6+i));
   await q('INSERT INTO asan_app.children("_id",name,"parentId","driverId","activeBookingId") VALUES($1,$2,$3,$4,$5)',[ch,'Test Customer '+i,p,ref,bookingId]);
   await q(`INSERT INTO asan_app.bookings("_id","parentId","childId","driverChoice","assignedDriverId",status,"serviceStartsAt","serviceEndsAt","paymentId","paidAt",child,route,quote) VALUES($1,$2,$3,'existing',$4,'active','2026-12-01','2027-01-01',$5,'2026-12-01','{"name":"Fixture","age":12,"school":"Test School"}','{"pickup":"Fixture","dropoff":"School","distanceKm":1}','{"currency":"INR","vehicleType":"AUTO","workingDays":20,"childCount":1,"ratePerKm":14,"distanceCharge":400,"additionalChildCharge":0,"rideSubtotal":400,"platformFee":8,"tax":0,"totalMonthly":408,"expiresAt":"2026-12-01T00:00:00Z"}')`,[bookingId,p,ch,ref,paymentId]);
   await q(`INSERT INTO asan_app.bookingpayments("_id","bookingId","parentId","orderId","idempotencyKey",amount,currency,environment,status,"paymentId","paidAt",provider) VALUES($1,$2,$3,$4,$5,100,'INR','production','PAID',$6,'2026-12-01','razorpay')`,[paymentId,bookingId,p,'order'+i,'key'+i,'pay'+i]);
  }
  await q("COMMIT");
  assert.equal(await queueAttendanceReminders(pool),3);
  assert.equal(await queueAttendanceReminders(pool),0);
  assert.equal((await q('SELECT count(*)::int n FROM asan_app.notifications')).rows[0].n,5);
  const app=express();app.use(express.json());app.use('/api/parent',(_req,res)=>res.status(501).end());mountDailyRideAttendance(app,pool,{sessions});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  try{
   const url='http://127.0.0.1:'+server.address().port+'/api/daily-attendance/';
   assert.equal((await fetch(url+'parent')).status,401);
   const response=await fetch(url+'parent',{headers:{Authorization:'Bearer p1'}});
   assert.equal(response.status,200);assert.deepEqual((await response.json()).customers.map(x=>x.customerId),[c1]);
   assert.equal((await fetch(url+'driver',{headers:{Authorization:'Bearer p1'}})).status,401);
   assert.equal((await fetch(url+'parent',{method:'POST',headers:{Authorization:'Bearer p1','Content-Type':'application/json'},body:JSON.stringify({rideDay:'2026-12-28',customerId:c2,response:'coming'})})).status,404);
  }finally{await new Promise(resolve=>server.close(resolve));}
  assert.deepEqual((await getDailyAttendance(pool,{role:'parent',token:'p1',sessions})).customers.map(r=>r.customerId),[c1]);
  assert.deepEqual((await getDailyAttendance(pool,{role:'driver',token:'d1',sessions})).customers.map(r=>r.customerId),[c1,c2]);
  const body={rideDay:'2026-12-28',response:'coming',customerId:c1};
  await assert.rejects(submitDailyAttendance(pool,{role:'parent',token:'p2',sessions,body}),{status:404});
  await assert.rejects(submitDailyAttendance(pool,{role:'driver',token:'p1',sessions,body:{response:'coming',rideDay:body.rideDay}}),{status:401});
  await submitDailyAttendance(pool,{role:'parent',token:'p1',sessions,body});
  await submitDailyAttendance(pool,{role:'parent',token:'p1',sessions,body});
  assert.equal((await getDailyAttendance(pool,{role:'driver',token:'d1',sessions})).customers[0].parentResponse,'coming');
  assert.equal((await q("SELECT count(*)::int n FROM asan_app.notifications WHERE \"notificationKey\"='CAPTAIN_CUSTOMER_COMING'")).rows[0].n,1);
  await submitDailyAttendance(pool,{role:'driver',token:'d1',sessions,body:{rideDay:body.rideDay,response:'not_coming'}});
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'p1',sessions})).customers[0].captainResponse,'not_coming');
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'p2',sessions})).customers[0].captainResponse,'not_coming');
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'p3',sessions})).customers[0].captainResponse,'pending');
  await submitDailyAttendance(pool,{role:'driver',token:'d1',sessions,body:{rideDay:body.rideDay,response:'coming'}});
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'p1',sessions})).customers[0].captainResponse,'coming');
  now=new Date('2026-12-28T00:30:00Z');
  await assert.rejects(submitDailyAttendance(pool,{role:'parent',token:'p1',sessions,body}),{status:409});
  assert.equal(await queueAttendanceReminders(pool),0);
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'p1',sessions})).window.open,false);
  assert.equal((await q("SELECT count(*)::int n FROM asan_app.bookings WHERE status='active'")).rows[0].n,3);
  assert.equal((await q("SELECT count(*)::int n FROM asan_app.bookingpayments WHERE status='PAID'")).rows[0].n,3);
  assert.equal((await q('SELECT count(*)::int n FROM asan_app.trips')).rows[0].n,0);
  await q('UPDATE asan_app.children SET "driverId"=$2 WHERE "_id"=$1',[c1,driver2]);
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'p1',sessions})).customers.length,0);
  const events=(await q('SELECT "notificationKey",title,message,parent,driver,child FROM asan_app.notifications')).rows;
  assert.ok(events.every(n=>n.parent===null||n.driver===null));assert.ok(events.every(n=>!n.message.includes('@example')));
  for(const key of ['RIDE_ATTENDANCE_CONFIRM','CAPTAIN_AVAILABILITY_CONFIRMED','CAPTAIN_AVAILABILITY_UNAVAILABLE']) assert.notEqual(parentPushPreview(key).title,'ASAN Rides');
  for(const key of ['CAPTAIN_AVAILABILITY_CONFIRM','CAPTAIN_CUSTOMER_COMING','CAPTAIN_CUSTOMER_NOT_COMING'])assert.notEqual(captainPushPreview(key).title,'ASAN Rides Captain');
 }finally{await db.close();}
});

test('managed institute attendance requires active matching route, paid invoice and tenant identity',async()=>{
 const db=new PGlite(),inst=id('f'),other=id('9'),parent=id('a'),captain=id('b'),child=id('c'),route=id('d');
 let now=new Date('2026-12-27T15:30:00Z');
 const q=(text,args)=>db.query(text,args);
 const pool={connect:async()=>({query:(text,args)=>text==='SELECT clock_timestamp() AS now'?Promise.resolve({rows:[{now}]}):q(text,args),release(){}})};
 const sessions={async verifyAccess(token,{kind}){return kind==='parent'?{id:parent,accountSource:'institute',instituteId:token==='wrong'?other:inst}:{id:captain,accountSource:'institute',instituteId:inst,status:'approved'};}};
 try{
  for(const name of ['001-operational-schema','026-daily-ride-attendance'])await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+name+'.sql',import.meta.url),'utf8'));
  await q(`INSERT INTO asan_app.institutes("_id",name,code,"adminEmail") VALUES($1,'Synthetic school','SYN','s@example.invalid'),($2,'Other school','OTH','o@example.invalid')`,[inst,other]);
  await q(`INSERT INTO asan_app.parents("_id",name,email,phone,address,"homeLocation","accountSource","instituteId","instituteName","instituteReference") VALUES($1,'Fixture parent','p@example.invalid','9999900001','Fixture','{"type":"Point","coordinates":[78.42,17.42]}','institute',$2,'Synthetic school','SYN-P')`,[parent,inst]);
  await q(`INSERT INTO asan_app.drivers("_id",name,phone,email,address,"vehicleNumber","vehicleType","licenseNumber","licenseFront","licenseBack","rcFront","rcBack",insurance,"idFront","idBack",status,"driverId","accountSource","instituteId","instituteName","instituteReference") VALUES($1,'Fixture driver','9999910001','d@example.invalid','Fixture','TS00TEST1','Auto','LIC1','x','x','x','x','x','x','x','approved',$2,'institute',$3,'Synthetic school','SYN-D')`,[captain,driver1,inst]);
  await q(`INSERT INTO asan_app.institute_records("_id",id,module,"instituteName",data,created,"routeDriverId") VALUES($1,'SYN-ROUTE','Routes','Synthetic school',$2::jsonb,'2026-12-01',$3)`,[route,JSON.stringify({'Assigned driver ID':driver1}),driver1]);
  await q(`INSERT INTO asan_app.children("_id",name,"parentId","driverId","accountSource","instituteId","instituteName","instituteReference","assignedRouteId","pickupMode") VALUES($1,'Fixture child',$2,$3,'institute',$4,'Synthetic school','SYN-C','SYN-ROUTE','door_to_door')`,[child,parent,driver1,inst]);
  await q(`INSERT INTO asan_app.invoices("_id","parentId","childId","driverId","billingSource","instituteId",month,"ratePerKm","baseAmount","platformCommission","totalAmount","dueDate",status,"paymentStatus","paidAt") VALUES($1,$2,$3,$4,'institute_fixed',$5,'2026-12',0,100,0,100,'2026-12-31','Paid','Success','2026-12-01')`,[id('8'),parent,child,driver1,inst]);
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'wrong',sessions})).customers.length,0);
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'p',sessions})).customers.length,1);
  assert.equal(await queueAttendanceReminders(pool),1);
  await submitDailyAttendance(pool,{role:'parent',token:'p',sessions,body:{rideDay:'2026-12-28',customerId:child,response:'not_coming'}});
  assert.equal((await getDailyAttendance(pool,{role:'driver',token:'c',sessions})).customers[0].parentResponse,'not_coming');
  await q('UPDATE asan_app.institute_records SET "routeDriverId"=$2 WHERE "_id"=$1',[route,'ASAN-WRONG']);
  assert.equal((await getDailyAttendance(pool,{role:'parent',token:'p',sessions})).customers.length,0);
  await assert.rejects(submitDailyAttendance(pool,{role:'driver',token:'c',sessions,body:{rideDay:'2026-12-28',response:'coming'}}),{status:404});
 }finally{await db.close();}
});
