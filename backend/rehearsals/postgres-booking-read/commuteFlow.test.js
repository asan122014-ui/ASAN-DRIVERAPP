import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {calculateCommuteQuote,CommuteQuoteInputError} from './neon-flow-rules/commuteQuote.js';
import {submitCommuteRequest} from './neon-flow-rules/commuteRequest.js';
import {quoteForDistance} from './neon-flow-rules/bookingPricing.js';
import {openNeonFixture} from './neonFixture.js';
import {createCommuteFixture} from './commuteStore.js';
import {rehearsalRowCount} from './bookingFlow.js';

const managed=process.env.ASAN_NEON_QA==='1';
const PARENT='111111111111111111111111', OTHER='222222222222222222222222';
const CHILD='333333333333333333333333', DRIVER='QA-DEMO-ONLY', INSTITUTE='QA-INSTITUTE-ONLY';
const NOW=new Date('2026-12-11T05:30:00.000Z'), now=()=>NOW;
const getRoute=async()=>({distanceMeters:5000});
const office={mode:'office',period:'weekly',rider:'me',direction:'one-way',vehicleType:'AUTO',
   days:['Wed','Mon','Fri'],startDate:'2026-12-14',pickup:'Fictional pickup',destination:'Fictional workplace',
   pickupCoordinates:{lat:1,lng:2},dropoffCoordinates:{lat:1.02,lng:2.02},pickupTime:'07:50',returnTime:'16:00'};
const tuition={...office,mode:'tuition',period:'monthly',rider:'child',childId:CHILD,direction:'return',destination:'Fictional tuition centre'};
function storeFor(client){
 let n=0;
 return createCommuteFixture(client,{getRoute,now,createdAt:()=>new Date(+NOW+1000*(++n))});
}
const cents=q=>Math.round(q.quote.total*100);
async function quoted(input){return {...input,reviewedTotalPaise:cents(await calculateCommuteQuote(input,getRoute,NOW))};}
let db;
const rollback=Symbol('fixture cleanup');
before(async()=>{
 if(managed){
  db=await openNeonFixture({host:process.env.ASAN_NEON_QA_HOST,password:process.env.ASAN_NEON_QA_PASSWORD});
 }else {
  db=new PGlite();
  for(const file of ['schema.sql','renewal-schema.sql'])await db.exec(await readFile(new URL(file,import.meta.url),'utf8'));
  await db.exec(`
    CREATE ROLE commute_role_fixture NOLOGIN;
    GRANT USAGE ON SCHEMA booking_probe TO commute_role_fixture;
    GRANT SELECT ON ALL TABLES IN SCHEMA booking_probe TO commute_role_fixture;
    GRANT INSERT ON booking_probe.children,booking_probe.renewal_drivers TO commute_role_fixture;
    GRANT INSERT, DELETE ON booking_probe.driver_requests TO commute_role_fixture;
    GRANT UPDATE (visible_projection) ON booking_probe.driver_requests TO commute_role_fixture;
  `);
 }
});
after(async()=>{if(db){try{assert.equal(await rehearsalRowCount(db),0,'there must be zero retained fixture rows');}
 finally{await db.close();}}});
const transaction=fn=>db.transaction(async tx=>{if(!managed)await tx.exec('SET LOCAL ROLE commute_role_fixture');return fn(tx);});
async function disposable(fun){
 try{await transaction(async tx=>{await fun(tx);throw rollback;});}catch(e){if(e!==rollback)throw e;}
 assert.equal(await rehearsalRowCount(db),0);
}
async function childSeed(tx){
 await tx.query("INSERT INTO booking_probe.children VALUES($1,$2,'{\"name\":\"Fake student\"}','{\"accountSource\":\"individual\"}')",[CHILD,PARENT]);
}
test('Office supports weekly and monthly; Tuition is monthly with the same School fare for the same route and days',async()=>{
 const weekly=await calculateCommuteQuote(office,getRoute,NOW);
 assert.equal(weekly.workingDays,3);
 assert.equal(weekly.lastDate,'2026-12-20');
 assert.equal(weekly.route.dailyDistanceMeters,5000);
 const monthly=await calculateCommuteQuote({...office,period:'monthly',direction:'return'},getRoute,NOW);
 assert.equal(monthly.lastDate,'2027-01-13');
 assert.equal(monthly.route.dailyDistanceMeters,10000);
 const schoolFare=quoteForDistance(5,'AUTO',1,monthly.workingDays).totalMonthly;
 assert.equal(monthly.quote.total,schoolFare);
 const classes=await calculateCommuteQuote(tuition,getRoute,NOW);
 assert.equal(classes.quote.total,schoolFare);
 assert.equal(classes.workingDays,monthly.workingDays);
 await assert.rejects(calculateCommuteQuote({...tuition,period:'weekly'},getRoute,NOW),CommuteQuoteInputError);
});
test('Office self or named guest and Tuition saved/new-child enter the same driver queue, without charging or creating School bookings',async()=>disposable(async tx=>{
 await childSeed(tx);
 const f=storeFor(tx);
 const weekly=await f.submit(await quoted(office),PARENT);
 const guestInput=await quoted({...office,period:'monthly',rider:'other',riderName:'Fictional Office Rider',riderPhone:'99999 00000'});
 const guest=await f.submit(guestInput,PARENT);
 const saved=await f.submit(await quoted(tuition),PARENT);
 const newKid=await f.submit(await quoted({...tuition,rider:'new-child',riderName:'Fictional New Student',guardianPhone:'99999 00001'}),PARENT);
 assert.ok([weekly,guest,saved,newKid].every(x=>x.created&&x.request.status==='Pending'&&x.request.matchingStatus==='Searching'));
 assert.equal(guest.request.commute.riderPhone,'+919999900000');
 assert.equal(saved.request.childId,CHILD);
 assert.equal(newKid.request.commute.guardianPhone,'+919999900001');
 assert.equal(newKid.request.commute.riderAge,undefined);
 assert.equal(guest.request.commute.returnTime,null);
 const admin=await f.adminQueue();
 assert.deepEqual(admin.map(r=>r.commute.mode).sort(),['office','office','tuition','tuition']);
 assert.deepEqual(admin.map(r=>r.commute.estimatedTotal).sort(),[weekly,guest,saved,newKid].map(x=>x.request.commute.estimatedTotal).sort());
 const count=await tx.query("SELECT (SELECT count(*)::int FROM booking_probe.payments) AS payments,(SELECT count(*)::int FROM booking_probe.bookings) AS school");
 assert.deepEqual(count.rows[0],{payments:0,school:0});
}));
test('invalid contact, another account’s child, changed fare and unsupported rider mode are rejected without saving',async()=>disposable(async tx=>{
 const f=storeFor(tx);await childSeed(tx);
 await assert.rejects(f.submit(await quoted(tuition),OTHER),{status:404});
 const testGuest=await quoted({...office,rider:'other',riderName:'Fictional guest'});
 await assert.rejects(f.submit({...testGuest,riderPhone:'123'},PARENT),{status:400});
 await assert.rejects(f.submit({...await quoted(tuition),rider:'me'},PARENT),{status:400});
 await assert.rejects(f.submit({...await quoted(office),reviewedTotalPaise:1},PARENT),{status:409});
 await assert.rejects(f.submit({...await quoted(tuition),rider:'new-child',riderName:'Fictional student',guardianPhone:'123',riderAge:9},PARENT),{status:400});
 assert.equal((await f.adminQueue()).length,0);
}));
test('Parent tracker separates Office and Tuition and never returns another account, contact, route, or fare details',async()=>disposable(async tx=>{
 const f=storeFor(tx);
 const of=await f.submit(await quoted({...office,rider:'other',riderName:'Test guest',riderPhone:'9999900000'}),PARENT);
 const tu=await f.submit(await quoted({...tuition,rider:'new-child',riderName:'Test student',guardianPhone:'9999900001'}),PARENT);
 await f.submit(await quoted(office),OTHER);
 const a=await f.tracker(PARENT,'office'),b=await f.tracker(PARENT,'tuition');
 assert.deepEqual(a.map(x=>x.id),[of.request._id]);assert.deepEqual(b.map(x=>x.id),[tu.request._id]);
 assert.equal(a[0].period,'weekly');assert.equal(b[0].period,'monthly');
 assert.deepEqual(Object.keys(b[0]).sort(),['cancelVersion','id','lastDate','period','startDate','status','vehicleType']);
 assert.deepEqual(await f.tracker(OTHER,'tuition'),[]);
 assert.equal(await f.tracker(PARENT,'school'),null);
}));
test('only pending owned requests with the current version can be deleted; a replacement is protected',async()=>disposable(async tx=>{
 const f=storeFor(tx);
 const input=await quoted(office);
 const a=await f.submit(input,PARENT);
 const version=(await f.tracker(PARENT,'office'))[0].cancelVersion;
 assert.equal(await f.cancel(OTHER,a.request._id,version),false);
 assert.equal(await f.cancel(PARENT,a.request._id,'bad-version'),null);
 assert.equal(await f.cancel(PARENT,a.request._id,version),true);
 assert.deepEqual(await f.tracker(PARENT,'office'),[]);
 const next=await f.submit(input,PARENT);
 assert.equal(next.request._id,a.request._id);
 assert.equal(await f.cancel(PARENT,a.request._id,version),false);
 const newer=await f.tracker(PARENT,'office');
 assert.notEqual(newer[0].cancelVersion,version);
 assert.equal(await f.cancel(PARENT,a.request._id,newer[0].cancelVersion),true);
 assert.equal((await f.adminQueue()).length,0);
}));
test('fictional admin match requires confirmed eligible driver and locks Parent cancellation; no payment starts',async()=>disposable(async tx=>{
 await tx.query("INSERT INTO booking_probe.renewal_drivers VALUES($1,'approved','individual'),($2,'approved','institute')",[DRIVER,INSTITUTE]);
 const f=storeFor(tx);
 for(const input of [office,{...tuition,rider:'new-child',riderName:'Test student',guardianPhone:'9999900001'}]){
   const a=await f.submit(await quoted(input),PARENT);
   const id=a.request._id, version=(await f.tracker(PARENT,input.mode))[0].cancelVersion;
   const assign={requestId:id,driverId:DRIVER,driverConfirmed:true,actor:'fictional-admin'};
   await assert.rejects(f.assignInFixture({...assign,actor:'fictional-parent'}),{status:403});
   await assert.rejects(f.assignInFixture({...assign,driverConfirmed:false}),{status:400});
   await assert.rejects(f.assignInFixture({...assign,driverId:INSTITUTE}),{status:404});
   const matched=await f.assignInFixture(assign);
   assert.equal(matched.status,'Assigned');assert.equal(matched.matchingStatus,'Accepted');
   assert.equal((await f.tracker(PARENT,input.mode))[0].cancelVersion,null);
   assert.equal((await f.tracker(PARENT,input.mode))[0].status,'Assigned');
   assert.equal(await f.cancel(PARENT,id,version),false);
   await assert.rejects(f.assignInFixture(assign),{status:409});
 }
 const counts=await tx.query('SELECT count(*)::int AS n FROM booking_probe.payments');
 assert.equal(counts.rows[0].n,0);
}));
test('repeat submissions on staging produce one request, including under parallel PostgreSQL connections',async()=>{
 assert.equal(await rehearsalRowCount(db),0);
 const input=await quoted({...office,startDate:'2026-12-21'});
 const expected=await submitCommuteRequest(input,PARENT,{findChild:async()=>null,findRequest:async()=>null,getRoute,persist:async request=>({request}),now:NOW});
 const run=()=>transaction(tx=>storeFor(tx).submit(input,PARENT));
 try{
  let outcomes;
  if(managed) outcomes=await db.race(8,()=>Promise.all(Array.from({length:8},run)));
  else {outcomes=[];for(let i=0;i<8;i++)outcomes.push(await run());}
  assert.equal(outcomes.filter(r=>r.created).length,1);
  assert.deepEqual(new Set(outcomes.map(x=>x.request._id)),new Set([expected.request._id]));
  assert.equal((await storeFor(db).adminQueue()).length,1);
 }finally{
  await transaction(tx=>tx.query("DELETE FROM booking_probe.driver_requests WHERE id=$1 AND parent_id=$2 AND visible_projection->>'requestType'='commute'",[expected.request._id,PARENT]));
 }
 assert.equal(await rehearsalRowCount(db),0);
});
