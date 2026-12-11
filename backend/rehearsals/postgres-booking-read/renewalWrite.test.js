import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { openNeonFixture } from './neonFixture.js';
import { createPostgresBookingReader } from './bookingRead.js';
import { createPostgresRenewal, createRenewalTestHandler } from './renewalWrite.js';

const baseline='2fa5e44e58934af095cd539d52c8369b0255a503';
const source=relative=>execFileSync('git',['show',baseline+':backend/'+relative],{encoding:'utf8'});
const dataModule=js=>'data:text/javascript;base64,'+Buffer.from(js).toString('base64');
const lifecycle=source('services/bookingServiceLifecycle.js');
const helpers=lifecycle.slice(lifecycle.indexOf('export function serviceHasEnded'),lifecycle.indexOf('// Store inbox messages'));
const lifecycleURL=dataModule(helpers), pricingURL=dataModule(source('services/bookingPricing.js'));
const {serviceHasEnded}=await import(lifecycleURL);
const {quoteForDistance}=await import(pricingURL);
const policySrc=source('services/bookingRenewalPolicy.js')
  .replace("'./bookingServiceLifecycle.js'",JSON.stringify(lifecycleURL))
  .replace("'./bookingPricing.js'",JSON.stringify(pricingURL));
const {renewalDetails}=await import(dataModule(policySrc));
const {overlappingBookingChildren}=await import(dataModule(source('services/bookingChildOverlap.js')));
const {requireIndividualParent}=await import(dataModule(source('institute/workflowPolicy.js')));

const id=n=>n.toString(16).padStart(24,'0');
const A=id(1), B=id(2), PREVIOUS=id(10), SIBLING=id(11), CHILD=id(20), PREVIOUS_PAYMENT=id(30);
const STAMP='2026-12-11T06:30:00.000Z', ENDED='2026-12-10T23:00:00.000Z';
const KID={name:'Sample student',age:12,school:'Example School',grade:'6'};
const ROUTE={pickup:'Example home',dropoff:'Example school',pickupTime:'07:50',schoolPickupTime:'16:00',
  pickupCoordinates:{lat:17.4,lng:78.4},dropoffCoordinates:{lat:17.41,lng:78.42},distanceKm:2.5,durationMinutes:8};
const DRIVER='ASAN-TEST';
let db,server,origin,sequence,overrideIds;
let list;

async function seedBooking(key,owner,{status='expired',body={}}={}){
  const saved={
    _id:key,parentId:owner,childId:CHILD,children:[KID],child:KID,route:ROUTE,
    quote:{vehicleType:'AUTO',workingDays:22,totalMonthly:500,pricingVersion:'legacy'},
    assignedDriverId:DRIVER,serviceEndsAt:ENDED,paidAt:'2026-11-11T06:30:00Z',
    couponAppliedAt:null,renewalDecision:'undecided',createdAt:'2026-11-10T01:00:00Z',
    updatedAt:'2026-11-10T01:00:00Z',...body,
  };
  await db.query('INSERT INTO booking_probe.bookings(id,parent_id,created_at,status,child_id,payment_id,body,renewed_from_id) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)',
    [key,owner,saved.createdAt,status,saved.childId??null,saved.paymentId??null,JSON.stringify(saved),saved.renewedFromBookingId??null]);
}

before(async()=>{
  const onNeon=process.env.ASAN_NEON_QA === '1';
  db=onNeon
    ? await openNeonFixture({host:process.env.ASAN_NEON_QA_HOST,password:process.env.ASAN_NEON_QA_PASSWORD})
    : new PGlite();
  if (!onNeon) {
    await db.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
    await db.exec(await readFile(new URL('./renewal-schema.sql',import.meta.url),'utf8'));
  }
  list=createPostgresBookingReader(db);
  const service=createPostgresRenewal({
    transaction:fn=>db.transaction(fn),renewalDetails,overlappingBookingChildren,serviceHasEnded,
    now:()=>new Date(STAMP),makeId:()=>overrideIds.shift() ?? id(++sequence),
  });
  const app=express();
  const actors=new Map([['parent-a',{_id:A}],['parent-b',{_id:B}],['institute',{_id:A,accountSource:'institute'}]]);
  app.post('/api/bookings/mine/:id/renew',(req,_res,next)=>{
    req.parent=actors.get(req.get('x-local-fixture-account'));
    next();
  },requireIndividualParent,createRenewalTestHandler(service));
  await new Promise((resolve,reject)=>{server=app.listen(0,'127.0.0.1',resolve);server.once('error',reject);});
  origin='http://127.0.0.1:'+server.address().port;
});

beforeEach(async()=>{
  sequence=100;overrideIds=[];
  await clearFixture();
  await db.query("INSERT INTO booking_probe.renewal_drivers VALUES ($1,'approved','individual')",[DRIVER]);
  await db.query('INSERT INTO booking_probe.children VALUES ($1,$2,$3::jsonb,$4::jsonb)',
    [CHILD,A,JSON.stringify({name:KID.name,school:KID.school,grade:KID.grade}),JSON.stringify({age:KID.age,accountSource:'individual',pickupTime:'07:00'})]);
  await seedBooking(PREVIOUS,A,{body:{paymentId:PREVIOUS_PAYMENT}});
  await db.query('INSERT INTO booking_probe.payments VALUES ($1,$2,$3,$4,$5::jsonb)',
    [PREVIOUS_PAYMENT,A,PREVIOUS,500,JSON.stringify({status:'PAID',currency:'INR',provider:'razorpay',paymentId:'sandbox-example-only'})]);
});

async function clearFixture(){
  await db.exec('DELETE FROM booking_probe.driver_requests; DELETE FROM booking_probe.payments; DELETE FROM booking_probe.bookings; DELETE FROM booking_probe.children; DELETE FROM booking_probe.renewal_drivers; DELETE FROM booking_probe.renewal_parent_locks');
}

after(async()=>{
  if(server)await new Promise(resolve=>server.close(resolve));
  if(db) {
    try { if(process.env.ASAN_NEON_QA==='1') await clearFixture(); }
    finally { await db.close(); }
  }
});

async function renew(key=PREVIOUS,actor='parent-a') {
  const response=await fetch(origin+'/api/bookings/mine/'+encodeURIComponent(key)+'/renew',{
    method:'POST',headers:actor?{'x-local-fixture-account':actor}:{},
  });
  return {status:response.status,body:await response.json()};
}

async function counts() {
  const r=await db.query([
    "SELECT (SELECT count(*)::int FROM booking_probe.bookings WHERE renewed_from_id IS NOT NULL) AS renewals,",
    "(SELECT count(*)::int FROM booking_probe.driver_requests) AS requests,",
    "(SELECT count(*)::int FROM booking_probe.payments) AS payments",
  ].join(' '));
  return r.rows[0];
}

test('first tap creates an unpaid renewal and retries return the same booking with no new payment',async()=>{
  const first=await renew();
  assert.equal(first.status,200);
  const booking=first.body.data.booking;
  assert.equal(booking.status,'awaiting_payment');
  assert.equal(booking.paymentId,null);
  assert.equal(booking.paidAt,null);
  assert.equal(booking.renewedFromBookingId,PREVIOUS);
  assert.equal(booking.assignedDriverId,DRIVER);
  const retry=await renew();
  assert.deepEqual(retry,first);
  assert.deepEqual(await counts(),{renewals:1,requests:1,payments:1});
  const read=(await list(A)).find(row=>row._id===booking._id);
  assert.equal(read.paymentId,null);
  assert.equal(read.driverRequestId.status,'Assigned');
  assert.equal(read.childId._id,CHILD);
});

test('parallel calls on the scratch route all return exactly one renewal and one driver request',async()=>{
  const send=()=>Promise.all(Array.from({length:16},()=>renew()));
  const attempts=await (db.race ? db.race(16,send) : send());
  assert.deepEqual(attempts.map(response=>response.status),Array(16).fill(200));
  assert.equal(new Set(attempts.map(response=>response.body.data.booking._id)).size,1);
  assert.deepEqual(await counts(),{renewals:1,requests:1,payments:1});
});

test('parallel renewals for distinct old rides cannot open two bookings for the same child',async()=>{
  await seedBooking(SIBLING,A);
  const send=()=>Promise.all([renew(PREVIOUS),renew(SIBLING)]);
  const results=await (db.race ? db.race(2,send) : send());
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.equal(results.find(r=>r.status===409).body.message,'These children already have a booking in progress. Open that booking to continue.');
  assert.deepEqual(await counts(),{renewals:1,requests:1,payments:1});
});

test('other accounts, unsigned requests and Institute-managed accounts do not create a booking',async()=>{
  assert.equal((await renew(PREVIOUS,'parent-b')).status,404);
  assert.equal((await renew(PREVIOUS,null)).status,401);
  assert.equal((await renew(PREVIOUS,'institute')).status,403);
  assert.equal((await renew('invalid')).status,400);
  assert.deepEqual(await counts(),{renewals:0,requests:0,payments:1});
});

test('unexpired and unpaid source bookings keep the existing business restriction',async()=>{
  await db.query("UPDATE booking_probe.bookings SET status='active',body=body || jsonb_build_object('serviceEndsAt','2026-12-31T00:00:00Z') WHERE id=$1",[PREVIOUS]);
  assert.equal((await renew()).status,409);
  await db.query("UPDATE booking_probe.bookings SET status='expired',body=body || jsonb_build_object('paidAt',NULL,'couponAppliedAt',NULL) WHERE id=$1",[PREVIOUS]);
  assert.equal((await renew()).status,409);
  assert.deepEqual(await counts(),{renewals:0,requests:0,payments:1});
});

test('an unavailable driver or missing approved route coordinate blocks the renewal',async()=>{
  await db.query("UPDATE booking_probe.renewal_drivers SET approval='pending' WHERE driver_id=$1",[DRIVER]);
  const unavailable=await renew();
  assert.equal(unavailable.status,409);
  assert.match(unavailable.body.message,/previous driver is no longer available/);
  await db.query("UPDATE booking_probe.renewal_drivers SET approval='approved' WHERE driver_id=$1",[DRIVER]);
  await db.query("UPDATE booking_probe.bookings SET body=body #- '{route,pickupCoordinates}' WHERE id=$1",[PREVIOUS]);
  assert.equal((await renew()).status,409);
  assert.deepEqual(await counts(),{renewals:0,requests:0,payments:1});
});

test('a previous coupon is repriced using the existing rule and never carried forward',async()=>{
  await db.query("UPDATE booking_probe.bookings SET body=body || jsonb_build_object('paidAt',NULL,'couponAppliedAt','2026-11-12T00:00:00Z','couponCode','OLD-SAMPLE','waivedAmount',500) WHERE id=$1",[PREVIOUS]);
  const r=await renew();
  assert.equal(r.status,200);
  const b=r.body.data.booking;
  assert.equal(b.quote.totalMonthly,quoteForDistance(ROUTE.distanceKm,'AUTO',1,22).totalMonthly);
  assert.equal(b.quote.expiresAt,'2026-12-11T06:45:00.000Z');
  assert.equal(b.couponCode,'');
  assert.equal(b.couponAppliedAt,null);
  assert.equal(b.waivedAmount,0);
  assert.equal(b.paymentId,null);
});

test('a cancelled renewal is not opened again by a retry',async()=>{
  const first=await renew();
  await db.query("UPDATE booking_probe.bookings SET status='cancelled' WHERE id=$1",[first.body.data.booking._id]);
  const retry=await renew();
  assert.equal(retry.status,409);
  assert.match(retry.body.message,/renewal was cancelled/);
  assert.deepEqual(await counts(),{renewals:1,requests:1,payments:1});
});

test('if saving the driver request fails, booking, child and source changes all roll back',async()=>{
  const occupied=id(550);
  await db.query("INSERT INTO booking_probe.driver_requests(id,parent_id,booking_id,visible_projection) VALUES ($1,$2,NULL,'{}'::jsonb)",[occupied,B]);
  overrideIds=[id(551),occupied,id(552)];
  const failure=await renew();
  assert.equal(failure.status,500);
  assert.deepEqual(await counts(),{renewals:0,requests:1,payments:1});
  const restored=await db.query("SELECT body->>'renewalDecision' AS choice FROM booking_probe.bookings WHERE id=$1",[PREVIOUS]);
  const child=await db.query("SELECT renewal_profile->>'pickupTime' AS pickup FROM booking_probe.children WHERE id=$1",[CHILD]);
  assert.equal(restored.rows[0].choice,'undecided');
  assert.equal(child.rows[0].pickup,'07:00');
  assert.equal((await renew()).status,200);
  assert.deepEqual(await counts(),{renewals:1,requests:2,payments:1});
});

test('the database uniqueness rule refuses a second replacement for the same source ride',async()=>{
  const original=await renew();
  assert.equal(original.status,200);
  await assert.rejects(()=>seedBooking(id(670),A,{status:'awaiting_payment',body:{renewedFromBookingId:PREVIOUS}}),
    error=>error.code==='23505' && error.constraint==='one_renewal_per_source');
  assert.equal((await counts()).renewals,1);
});
