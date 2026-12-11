import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { mkdtemp, realpath, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import mongoose from 'mongoose';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { createPostgresBookingReader, createBookingReadHandler } from './bookingRead.js';

const baseline = '2fa5e44e58934af095cd539d52c8369b0255a503';
const backend = fileURLToPath(new URL('../../',import.meta.url));
const require = createRequire(import.meta.url);
const mongoSpecifier = pathToFileURL(require.resolve('mongoose')).href;
const asModule = source => 'data:text/javascript;base64,'+Buffer.from(source).toString('base64');
const pinned = relative => execFileSync('git',['show',baseline+':backend/'+relative],{cwd:backend,encoding:'utf8'})
  .replace(/(['"])mongoose\1/g,JSON.stringify(mongoSpecifier));
const accountFieldsURL=asModule(pinned('institute/accountFields.js'));
const [Booking, Child, DriverRequest, BookingPayment]=await Promise.all(
  ['Booking','Child','DriverRequest','BookingPayment'].map(name=>import(asModule(pinned('models/'+name+'.js')
    .replace("'../institute/accountFields.js'",JSON.stringify(accountFieldsURL)))).then(m=>m.default)),
);
const {requireIndividualParent}=await import(asModule(pinned('institute/workflowPolicy.js')));

const oid = n => n.toString(16).padStart(24,'0');
const A = oid(100), B = oid(101), C = oid(102);
const CREATED = '2026-12-01T03:00:00.000Z';
const iso = doc => JSON.parse(JSON.stringify(doc));
let database, list, mongo, dbHome, scratchRoot, http, httpOrigin;
let fixtureReadError = false;

async function freePort() {
  const server = createServer();
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const port = server.address().port;
  await new Promise(resolve=>server.close(resolve));
  return port;
}

async function startMongo() {
  const executable = process.env.ASAN_TEST_MONGOD;
  if(!executable || !path.isAbsolute(executable)) throw new Error('Set ASAN_TEST_MONGOD to a local Mongod binary; no external database URL is supported');
  scratchRoot = await realpath(os.tmpdir());
  dbHome = await mkdtemp(path.join(scratchRoot,'asan-pg-bookings-test-'));
  const port = await freePort();
  mongo = spawn(executable,['--bind_ip','127.0.0.1','--port',String(port),'--dbpath',dbHome,
    '--setParameter','diagnosticDataCollectionEnabled=false'],{stdio:['ignore','pipe','pipe'],windowsHide:true});
  await new Promise((resolve,reject)=>{
    const max = setTimeout(()=>reject(new Error('Local Mongo did not start')),20000);
    mongo.once('error',e=>{clearTimeout(max);reject(e);});
    mongo.once('exit',c=>{clearTimeout(max);reject(new Error('Local Mongo exited: '+c));});
    let last='';
    mongo.stdout.on('data',buf=>{
      last+=buf.toString('utf8');
      const lines=last.split('\n');last=lines.pop();
      for(const line of lines){
        try {
          const log=JSON.parse(line);
          if(log.msg==='Waiting for connections' && Number(log.attr?.port)===port){clearTimeout(max);resolve();}
        } catch {}
      }
    });
    mongo.stderr.resume();
  });
  await mongoose.connect('mongodb://127.0.0.1:'+port+'/asan_fictional_bookings?directConnection=true',{
    serverSelectionTimeoutMS:12000,autoIndex:false,autoCreate:false,
  });
}

async function seed() {
  const bareChild = { name:'Sample student', age:11, school:'Example School', grade:'6' };
  const route = { pickup:'Sample home',dropoff:'Sample school',distanceKm:1.217,durationMinutes:5,pickupTime:'07:50',schoolPickupTime:'16:00' };
  const quote={workingDays:22,childCount:1,ratePerKm:16,dailyDistanceCharge:22,distanceCharge:500,
    additionalChildCharge:0,rideSubtotal:500,platformFee:25,tax:0,totalMonthly:525.75,expiresAt:'2026-12-31T00:00:00Z'};
  for(const [n,owner] of [[300,A],[301,B]]) await Child.create({_id:oid(n),parentId:owner,...bareChild});
  const cases=[
    {n:1,owner:A,status:'expired',end:'2026-12-25T18:30:00Z',decision:'continue',pay:'paid',child:300},
    {n:2,owner:A,status:'awaiting_payment',renewedFrom:1,pay:'pending',child:300},
    {n:3,owner:A,status:'active',pay:'waived',child:300},
    {n:4,owner:A,status:'driver_searching',child:300},
    {n:5,owner:A,status:'cancelled',child:399},
    {n:6,owner:B,status:'active',child:301,pay:'paid'},
  ];
  for(const f of cases){
    const _id=oid(600+f.n), req=oid(700+f.n), payment=oid(800+f.n);
    const stamped = new Date(+new Date(CREATED)+f.n*120000);
    const b=await Booking.create({_id,parentId:f.owner,childId:oid(f.child),childIds:[oid(f.child)],
      child:bareChild,children:[bareChild],route,quote,driverChoice:'new',status:f.status,createdAt:stamped,updatedAt:stamped,
      serviceEndsAt:f.end||null,renewalDecision:f.decision||'undecided',
      renewedFromBookingId:f.renewedFrom?oid(600+f.renewedFrom):null,
      driverRequestId:f.n===5?null:req,paymentId:f.pay?payment:null,
      paidAt:f.pay==='paid'?stamped:null,couponAppliedAt:f.pay==='waived'?stamped:null,
    });
    if(f.n!==5)await DriverRequest.create({_id:req,parentId:f.owner,bookingId:_id,childId:oid(f.child),
      matchingStatus:f.status==='driver_searching'?'Searching':'Accepted',status:'Pending',
      assignedDriverId:'ASAN-FIXTURE',notes:'Local fixture only'});
    if(f.pay)await BookingPayment.create({_id:payment,bookingId:_id,parentId:f.owner,orderId:'fixture-'+f.n,
      idempotencyKey:'fixture-key-'+f.n,provider:f.pay==='waived'?'coupon':'razorpay',environment:'sandbox',
      amount:f.pay==='waived'?0:525.75,status:({paid:'PAID',waived:'WAIVED',pending:'CREATED'})[f.pay],
      ...(f.pay==='paid'?{ paymentId:'fixture-paid-'+f.n,paidAt:stamped }:{}),
    });
    const obj=iso(b);
    await database.query('INSERT INTO booking_probe.bookings VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',
      [obj._id,obj.parentId,obj.createdAt,obj.status,obj.childId,obj.driverRequestId,obj.paymentId,JSON.stringify(obj)]);
  }
  const childFields = ['name','school','grade'];
  const requestFields = ['status','matchingStatus','assignedDriverId','rejectionReason','offerExpiresAt'];
  const paymentFields = ['currency','status','paymentId','paidAt','provider'];
  const project=(doc,fields)=>Object.fromEntries(fields.filter(k=>Object.hasOwn(doc,k)).map(k=>[k,doc[k]]));
  for(const c of iso(await Child.find())) await database.query('INSERT INTO booking_probe.children VALUES ($1,$2,$3::jsonb)',
    [c._id,c.parentId,JSON.stringify(project(c,childFields))]);
  for(const d of iso(await DriverRequest.find())) await database.query('INSERT INTO booking_probe.driver_requests VALUES ($1,$2,$3,$4::jsonb)',
    [d._id,d.parentId,d.bookingId,JSON.stringify(project(d,requestFields))]);
  for(const p of iso(await BookingPayment.find())) await database.query('INSERT INTO booking_probe.payments VALUES ($1,$2,$3,$4,$5::jsonb)',
    [p._id,p.parentId,p.bookingId,p.amount,JSON.stringify(project(p,paymentFields))]);
}

async function mongoList(parentId) {
  // This is the exact production GET /mine query, executed against local fictional records.
  return iso(await Booking.find({parentId}).populate('childId','name school grade')
      .populate('driverRequestId','status matchingStatus assignedDriverId rejectionReason offerExpiresAt')
      .populate('paymentId','amount currency status paymentId paidAt provider').sort({createdAt:-1}));
}

before(async()=>{
  database=new PGlite();
  await database.exec(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
  list=createPostgresBookingReader(database);
  await startMongo();
  await seed();

  const app=express();
  const identities = new Map([['parent-a',{_id:A}],['parent-b',{_id:B}],['empty',{_id:C}],['institute',{_id:A,accountSource:'institute'}]]);
  app.get('/api/bookings/mine',(req,_res,next)=>{
    req.parent=identities.get(req.get('x-local-fixture-account'));
    next();
  },requireIndividualParent,createBookingReadHandler(async id=>{
    if(fixtureReadError) throw new Error('Synthetic test storage interruption');
    return list(id);
  }));
  await new Promise((resolve,reject)=>{http=app.listen(0,'127.0.0.1',resolve);http.once('error',reject);});
  httpOrigin='http://127.0.0.1:'+http.address().port;
});

after(async()=>{
  if(http) await new Promise(resolve=>http.close(resolve));
  await mongoose.disconnect();
  if(database)await database.close();
  if(mongo && mongo.exitCode===null && mongo.signalCode===null){
    const ended = new Promise(resolve=>mongo.once('exit',resolve));
    mongo.kill();
    await ended;
  }
  if(dbHome){
    const resolved=await realpath(dbHome);
    if(path.dirname(resolved)!==scratchRoot || !path.basename(resolved).startsWith('asan-pg-bookings-test-')) throw new Error('Refusing cleanup outside test folder');
    await rm(resolved,{recursive:true,force:true,maxRetries:5});
  }
});

async function get(account,method='GET'){
  const r=await fetch(httpOrigin+'/api/bookings/mine',{method,headers:account?{'x-local-fixture-account':account}:{}});
  return {status:r.status,json:r.headers.get('content-type')?.includes('application/json')?await r.json():null};
}

test('paid, unpaid, waived, searching, and cancelled school bookings match canonical Mongo output',async()=>{
  const old=await mongoList(A);
  assert.equal(old.length,5);
  assert.deepEqual(await list(A),old);
  assert.deepEqual(await get('parent-a'),{status:200,json:{success:true,data:old}});
  assert.deepEqual(old.map(b=>b.status),['cancelled','driver_searching','active','awaiting_payment','expired']);
});

test('expired service dates and pending renewal source IDs retain their existing shape',async()=>{
  const bookings=await list(A);
  const ended=bookings.find(b=>b.status==='expired');
  const renewal=bookings.find(b=>b.status==='awaiting_payment');
  assert.equal(ended.renewalDecision,'continue');
  assert.equal(ended.serviceEndsAt,'2026-12-25T18:30:00.000Z');
  assert.equal(renewal.renewedFromBookingId,ended._id);
  assert.equal(renewal.paymentId.amount,525.75);
});

test('a missing legacy child lookup remains null and projected responses omit internal fields',async()=>{
  const bookings=await list(A);
  assert.equal(bookings[0].childId,null);
  assert.equal(bookings[0].driverRequestId,null);
  assert.equal(bookings[0].paymentId,null);
  const paid=bookings.find(b=>b.status==='expired');
  assert.equal(paid.paymentId.status,'PAID');
  assert.equal(Object.hasOwn(paid.paymentId,'idempotencyKey'),false);
  assert.equal(Object.hasOwn(paid.driverRequestId,'notes'),false);
  assert.equal(bookings.find(b=>b.status==='active').paymentId.amount,0);
});

test('another Parent and an empty account see only their own booking list',async()=>{
  const comparison=await mongoList(B);
  assert.equal(comparison.length,1);
  assert.deepEqual(await list(B),comparison);
  assert.deepEqual(await get('parent-b'),{status:200,json:{success:true,data:comparison}});
  assert.deepEqual(await mongoList(C),[]);
  assert.deepEqual(await get('empty'),{status:200,json:{success:true,data:[]}});
});

test('the real Institute guard is preserved and the scratch route has no write action',async()=>{
  assert.equal((await get('institute')).status,403);
  assert.equal((await get(undefined)).status,401);
  assert.equal((await get('parent-a','POST')).status,404);
});

test('storage interruption returns the existing generic API error',async()=>{
  fixtureReadError=true;
  try { assert.deepEqual(await get('parent-a'),{status:500,json:{success:false,message:'Unable to load bookings'}}); }
  finally { fixtureReadError=false; }
});
