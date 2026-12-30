import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const {PGlite}=await import(process.env.ASAN_PGLITE_TEST_MODULE||'@electric-sql/pglite');
import {renewalWindow,processRenewalOffers,getCaptainRenewalOffers,respondCaptainRenewal,assertAcceptedRenewal,assertRenewalCheckout,renewalOffersForParent} from '../persistence/postgres/schoolRenewalOffers.js';
const id=x=>x.repeat(24),p1=id('a'),p2=id('b'),p3=id('c'),d1=id('d'),d2=id('e'),c1=id('1'),c2=id('2'),c3=id('3');
const driver1='ASAN-ABC123',driver2='ASAN-XYZ789';
const end=new Date('2027-01-01T00:00:00Z');
test('exact seven day cutoff',()=>assert.equal(+renewalWindow(end).opensAt,+end-7*86400000));
test('SQL: isolated seven-day offer, owner checks, accepted/declined/timeout, no charges',async()=>{
 const db=new PGlite();let now=new Date(+end-7*86400000-1);
 const q=(text,args)=>db.query(text,args);
 const pool={query:q,connect:async()=>({query:q,release(){}})};
 const actors={d1:{id:d1,status:'approved',accountSource:'individual',instituteId:null},d2:{id:d2,status:'approved',accountSource:'individual',instituteId:null}};
 const sessions={async verifyAccess(token,{kind}){if(kind!=='driver'||!actors[token])throw Object.assign(Error('Unauthorized'),{status:401});return actors[token];}};
 const clock=()=>now,opts={sessions,clock};
 try{
   await db.exec('CREATE ROLE asanrides_prod_app');
   for(const name of ['001-operational-schema','029-school-renewal-offers'])await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+name+'.sql',import.meta.url),'utf8'));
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

   const b1=id('4'),b2=id('5'),b3=id('6');
   const source=async id=>(await q('SELECT * FROM asan_app.bookings WHERE "_id"=$1',[id])).rows[0];
   assert.equal((await processRenewalOffers(pool,{clock})).issued,0);
   now=new Date(+end-7*86400000);
   assert.equal((await processRenewalOffers(pool,{clock})).issued,3);
   assert.equal((await processRenewalOffers(pool,{clock})).issued,0);
   assert.deepEqual((await getCaptainRenewalOffers(pool,{...opts,token:'d1'})).map(x=>x.bookingId),[b1,b2]);
   await assert.rejects(respondCaptainRenewal(pool,{...opts,token:'d2',bookingId:b1,decision:'accepted'}),{status:404});
   await assert.rejects(assertAcceptedRenewal(pool,await source(b1),now),{code:'CAPTAIN_RENEWAL_ACCEPTANCE_REQUIRED'});
   await assert.rejects(assertRenewalCheckout(pool,{renewedFromBookingId:b1,parentId:p1,assignedDriverId:driver1},now),{code:'CAPTAIN_RENEWAL_ACCEPTANCE_REQUIRED'});
   assert.equal((await respondCaptainRenewal(pool,{...opts,token:'d1',bookingId:b1,decision:'accepted'})).status,'accepted');
   assert.equal((await respondCaptainRenewal(pool,{...opts,token:'d1',bookingId:b1,decision:'accepted'})).status,'accepted');
   await assert.rejects(respondCaptainRenewal(pool,{...opts,token:'d1',bookingId:b1,decision:'declined'}),{status:409});
   assert.equal((await respondCaptainRenewal(pool,{...opts,token:'d1',bookingId:b2,decision:'declined'})).status,'declined');
   await assert.rejects(assertAcceptedRenewal(pool,await source(b2),now),{code:'CAPTAIN_RENEWAL_ACCEPTANCE_REQUIRED'});
   assert.equal((await renewalOffersForParent(pool,p1,[b1,b2],now)).size,1);
   now=end;
   await assert.rejects(respondCaptainRenewal(pool,{...opts,token:'d2',bookingId:b3,decision:'accepted'}),{status:409});
   assert.equal((await processRenewalOffers(pool,{clock})).expired,1);
   assert.equal((await processRenewalOffers(pool,{clock})).expired,0);
   assert.equal((await assertAcceptedRenewal(pool,await source(b1),now)).status,'accepted');
   await assert.rejects(assertAcceptedRenewal(pool,await source(b3),now),{code:'CAPTAIN_RENEWAL_ACCEPTANCE_REQUIRED'});
   assert.equal((await q("SELECT count(*)::int n FROM asan_app.bookings WHERE status='active'")).rows[0].n,3);
   assert.equal((await q("SELECT count(*)::int n FROM asan_app.bookingpayments WHERE status='PAID'")).rows[0].n,3);
   const events=(await q('SELECT "notificationKey",count(*)::int AS n FROM asan_app.notifications GROUP BY "notificationKey" ORDER BY "notificationKey"')).rows;
   assert.deepEqual(events,[{notificationKey:'BOOKING_RENEWAL_ACCEPTED',n:1},{notificationKey:'BOOKING_RENEWAL_DECLINED',n:1},{notificationKey:'BOOKING_RENEWAL_EXPIRED',n:1},{notificationKey:'CAPTAIN_RENEWAL_OFFER',n:3}]);
 }finally{await db.close();}
});
