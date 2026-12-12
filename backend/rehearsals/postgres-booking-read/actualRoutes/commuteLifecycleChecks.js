import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import Parent from '../../../models/Parent.js';
import Admin from '../../../models/Admin.js';
import AuthSession from '../../../models/AuthSession.js';
import verifyParent from '../../../middleware/verifyParent.js';
import verifyAdmin from '../../../middleware/verifyAdmin.js';
import {quoteForDistance} from '../../../services/bookingPricing.js';
import {createBookingPgAdapter} from './postgresAdapter.js';
import {commutePg} from './commuteLifecyclePg.js';
import {routePair} from './commuteLifecycleRoutes.js';

const id=n=>n.toString(16).padStart(24,'0');
const A=id(101),B=id(102),C=id(103),D=id(104),I=id(105),admin=id(106),reviewer=id(107),inactive=id(108);
const childA=id(301),childB=id(302);
const startDate=new Date(Date.now()+2*86400000).toISOString().slice(0,10);
const office=(options={})=>({mode:'office',period:'weekly',rider:'me',direction:'return',vehicleType:'AUTO',startDate,
  days:['Mon','Tue','Wed','Thu','Fri'],pickup:'QA Point A',destination:'QA Point B',pickupTime:'07:30',returnTime:'17:00',
  pickupCoordinates:{lat:0.01,lng:0.011},dropoffCoordinates:{lat:0.022,lng:0.023},...options});
const tuition=(options={})=>office({mode:'tuition',period:'monthly',rider:'child',childId:childA,...options});

export async function exerciseRoutes(t,db){
  assert.equal(mongoose.connection.readyState,0,'No MongoDB connection is allowed in this suite');
  mongoose.set('bufferCommands',false);
  const key=process.env.JWT_SECRET, pf=Parent.findById, af=Admin.findById, sf=AuthSession.exists;
  process.env.JWT_SECRET=randomBytes(32).toString('hex');
  t.after(()=>{Parent.findById=pf;Admin.findById=af;AuthSession.exists=sf;if(key===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=key;});
  const fx=createBookingPgAdapter(db);
  const tokens=new Map();
  const sign=claims=>jwt.sign({sv:0,...claims},process.env.JWT_SECRET,{algorithm:'HS256',expiresIn:'9m'});
  for(const [n,parent] of [A,B,C,D,I].entries()){
    const sid=id(200+n);
    await fx.insertFixture('parent',{_id:parent,name:'Synthetic Rider '+n,email:'parent-'+n+'@example.test',isActive:true,
      homeLocation:{coordinates:[0.012,0.013]},accountSource:parent===I?'institute':'app',sessionVersion:0});
    await fx.insertFixture('session',{_id:sid,accountId:parent,kind:'parent',revokedAt:null});
    tokens.set(parent,sign({id:parent,sid,tokenType:'parent'}));
  }
  const admins=new Map();
  for(const [actor,role] of [[admin,'superadmin'],[reviewer,'reviewer'],[inactive,'superadmin']]){
    admins.set(actor,{_id:actor,email:'admin-'+actor.slice(-2)+'@example.test',isActive:actor!==inactive,sessionVersion:0,role});
    tokens.set(actor,sign({id:actor,tokenType:'admin',role}));
  }
  Parent.findById=fx.loadParent;
  Admin.findById=id=>({select:async()=>admins.get(String(id))??null});
  AuthSession.exists=fx.sessionExists;
  for(const [n,driverId,status,accountSource] of [[401,'QA-APPROVED','approved','app'],[402,'QA-BLOCKED','blocked','app'],[403,'QA-INSTITUTE','approved','institute']]){
    await fx.insertFixture('driver',{_id:id(n),driverId,status,accountSource,name:'Synthetic Captain',location:{coordinates:[0.02,0.01]},
      isOnline:true,currentStatus:'idle'});
  }
  for(const [child,parent] of [[childA,A],[childB,B]])await fx.insertFixture('child',{_id:child,parentId:parent,name:'Synthetic Child',school:'QA School',driverId:'QA-SCHOOL'});
  const model=commutePg(db), emitted=[], notified=[];
  let distanceMeters=2300;
  const routes=routePair({verifyParent,verifyAdmin,...model,getTrafficRoute:async()=>({distanceMeters,durationMinutes:10}),
    notifyBookingStatus:async content=>{notified.push(content);},expireAdminOffers:async()=>{}});
  const app=express();app.use(express.json({limit:'8kb'}));
  app.set('io',{to:room=>({emit:(event,data)=>emitted.push({room,event,data})})});
  app.use('/api/bookings',routes.parent);app.use('/api/driver-request',routes.admin);
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const call=async(path,who,method='GET',body)=>{
    const h={...(who?{authorization:'Bearer '+tokens.get(who)}:{}),...(body?{'content-type':'application/json'}:{})};
    const r=await fetch('http://127.0.0.1:'+server.address().port+path,{headers:h,method,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(35000)});
    return {code:r.status,body:await r.json(),cache:r.headers.get('cache-control')};
  };
  const quote=(who,body)=>call('/api/bookings/commute-quote',who,'POST',body);
  const reviewed=async(who,body)=>{const q=await quote(who,body);assert.equal(q.code,200);return {...body,reviewedTotalPaise:Math.round(q.body.data.quote.total*100)};};
  const submit=(who,body)=>call('/api/bookings/commute-request',who,'POST',body);
  const queue=who=>call('/api/driver-request',who);
  const track=(who,mode)=>call('/api/bookings/commute-requests?mode='+mode,who);
  const assign=(who,id,driverId='QA-APPROVED',driverConfirmed=true)=>call('/api/driver-request/'+id+'/assign',who,'PUT',{driverId,driverConfirmed});
  const cancel=(who,id,version)=>call('/api/bookings/commute-requests/'+id+'?version='+encodeURIComponent(version),who,'DELETE');
  const created=async(who,input)=>{
    const x=await submit(who,await reviewed(who,input));assert.equal(x.code,201);
    return x.body.data.requestId;
  };
  const version=async(who,mode,id)=>{
    const r=await track(who,mode);assert.equal(r.code,200);return r.body.data.find(x=>x.id===id)?.cancelVersion;
  };
  let officeId,tuitionId,removedId;
  await t.test('real Parent and Admin guards protect routing and assignment',async()=>{
    assert.equal((await quote(undefined,office())).code,401);
    assert.equal((await quote(I,office())).code,403);
    assert.equal((await queue(A)).code,403);
    assert.equal((await queue(inactive)).code,403);
    assert.equal((await queue(admin)).code,200);
    assert.equal((await queue(reviewer)).code,200);
  });
  await t.test('Office weekly/monthly, Tuition monthly-only, and School fare parity',async()=>{
    const week=await quote(A,office()), month=await quote(A,office({period:'monthly'}));
    assert.equal(week.code,200);assert.equal(month.code,200);
    assert.equal(week.body.data.workingDays,5);assert.ok(month.body.data.workingDays>5);
    assert.equal((await quote(A,tuition({period:'weekly'}))).code,400);
    const monthT=await quote(A,tuition({vehicleType:'VAN'}));assert.equal(monthT.code,200);
    const d=monthT.body.data;assert.equal(d.route.dailyDistanceMeters,4600);
    assert.equal(d.quote.total,quoteForDistance(2.3,'VAN',1,d.workingDays).totalMonthly);
    const one=await quote(A,tuition({direction:'one-way'}));assert.equal(one.body.data.route.dailyDistanceMeters,2300);
  });
  await t.test('Office guest and Tuition guardian/child validation stay active',async()=>{
    const guest=office({rider:'other',riderName:'Fictional Guest',riderPhone:'000'});
    const wrong=tuition({childId:childB});
    const guardian=tuition({rider:'new-child',childId:null,riderName:'Fictional Pupil',guardianPhone:'invalid'});
    assert.equal((await submit(C,await reviewed(C,guest))).code,400);
    assert.equal((await submit(A,await reviewed(A,wrong))).code,404);
    assert.equal((await submit(C,await reviewed(C,guardian))).code,400);
    const dated=office({pickupTime:'08:10'});
    const body=await reviewed(C,dated);distanceMeters=12000;
    try{assert.equal((await submit(C,body)).code,409);}finally{distanceMeters=2300;}
  });
  await t.test('concurrent retries create one Office request and one Admin queue event',async()=>{
    const body=await reviewed(A,office());
    const run=()=>Promise.all(Array.from({length:4},()=>submit(A,body)));
    const x=db.race?await db.race(4,run):await run();
    assert.equal(x.filter(q=>q.code===201).length,1);assert.equal(x.filter(q=>q.code===200).length,3);
    assert.equal(new Set(x.map(q=>q.body.data.requestId)).size,1);
    officeId=x[0].body.data.requestId;
    assert.equal(emitted.filter(e=>e.room==='admin'&&e.event==='driver_request_created'&&e.data.requestId===officeId).length,1);
  });
  await t.test('Tuition reaches Admin; Parent tracker separates tabs and hides private route details',async()=>{
    tuitionId=await created(A,tuition());
    await created(B,office({rider:'other',riderName:'Fictional Guest',riderPhone:'+12025550112'}));
    await created(B,tuition({rider:'new-child',childId:null,riderName:'Fictional Pupil',guardianPhone:'+12025550123'}));
    const ownOffice=await track(A,'office'), ownTuition=await track(A,'tuition');
    assert.equal(ownOffice.cache,'private, no-store');
    assert.deepEqual(ownOffice.body.data.map(x=>x.id),[officeId]);assert.deepEqual(ownTuition.body.data.map(x=>x.id),[tuitionId]);
    assert.ok(ownOffice.body.data[0].cancelVersion);assert.ok(ownTuition.body.data[0].cancelVersion);
    const ob=await track(B,'office'),tb=await track(B,'tuition');
    assert.ok(!JSON.stringify([ob.body,tb.body]).match(/Fictional Guest|Fictional Pupil|1202555|QA Point A/));
    const q=await queue(admin);assert.equal(q.code,200);
    assert.equal(q.body.count,4);
    const rows=q.body.data;
    assert.ok(rows.some(x=>x._id===tuitionId&&x.commute.mode==='tuition'&&x.childId._id===childA));
    const row=rows.find(x=>x._id===officeId);
    assert.equal(row.commute.mode,'office');
    assert.deepEqual(row.nearestDrivers.map(x=>x.driverId),['QA-APPROVED']);
  });
  await t.test('only confirmed and approved driver matches appear as Assigned in both trackers',async()=>{
    assert.equal((await assign(A,officeId)).code,403);
    assert.equal((await assign(admin,officeId,'QA-APPROVED',false)).code,400);
    assert.equal((await assign(admin,officeId,'QA-BLOCKED')).code,404);
    assert.equal((await assign(admin,officeId,'QA-INSTITUTE')).code,404);
    const old=await version(A,'office',officeId);
    assert.equal((await assign(admin,officeId)).code,200);
    assert.equal((await assign(reviewer,tuitionId)).code,200);
    assert.equal((await assign(admin,tuitionId)).code,409);
    for(const [mode,ride] of [['office',officeId],['tuition',tuitionId]]){
      const row=(await track(A,mode)).body.data.find(x=>x.id===ride);
      assert.equal(row.status,'Assigned');assert.equal(row.cancelVersion,null);
    }
    assert.equal((await cancel(A,officeId,old)).code,409);
    assert.equal(notified.filter(x=>x.notificationKey==='COMMUTE_DRIVER_FOUND').length,2);
    assert.equal((await fx.selectFixtures('child',{_id:childA}))[0].driverId,'QA-SCHOOL');
    assert.equal((await fx.selectFixtures('booking')).length,0);
    assert.equal((await fx.selectFixtures('payment')).length,0);
  });
  await t.test('owner cancellation deletes the pending entry for Parent and Admin, and stale retry cannot delete a rebook',async()=>{
    const input=office({pickupTime:'09:20'});
    removedId=await created(D,input);
    const v=await version(D,'office',removedId);assert.ok(v);
    assert.equal((await cancel(B,removedId,v)).code,409);
    assert.equal((await cancel(D,removedId,'incorrect')).code,400);
    assert.equal((await cancel(D,removedId,v)).code,200);
    assert.equal((await cancel(D,removedId,v)).code,409);
    assert.ok(!(await queue(admin)).body.data.some(x=>x._id===removedId));
    assert.ok(!(await track(D,'office')).body.data.some(x=>x.id===removedId));
    const replaced=await created(D,input);assert.equal(replaced,removedId);
    assert.notEqual(await version(D,'office',replaced),v);
    assert.equal((await cancel(D,replaced,v)).code,409);
  });
  await t.test('cancel versus match is atomic for both categories',async()=>{
    for(const data of [office({period:'monthly',pickupTime:'09:30'}),tuition({childId:childB,pickupTime:'09:35'})]){
      const rider=data.mode==='office'?C:B;
      const x=await created(rider,data), v=await version(rider,data.mode,x);
      const run=()=>Promise.all([assign(admin,x),cancel(rider,x,v)]);
      const [matched,deleted]=db.race?await db.race(2,run):await run();
      assert.equal([matched,deleted].filter(x=>x.code===200).length,1);
      const item=(await track(rider,data.mode)).body.data.find(z=>z.id===x);
      if(matched.code===200){assert.equal(deleted.code,409);assert.equal(item?.status,'Assigned');}
      else{assert.equal(deleted.code,200);assert.ok([404,409].includes(matched.code));assert.equal(item,undefined);}
    }
  });
}
