import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {createCaptainDashboardRouter} from '../persistence/postgres/driverWorkspace.js';
import {mountSchoolOfferRelease} from '../runtime/postgres/schoolOfferRelease.js';

test('Captain dashboard is scoped and precedes tracking hold; legacy offers remain read-only',async()=>{
 const approved={_id:'ab'.repeat(12),driverId:'ASAN-ABC123',accountSource:'individual',sessionVersion:0,status:'approved',isActive:true};
 const counters={totalTrips:0,todayTrips:0,studentsAssigned:0};
 const error=(status)=>Object.assign(new Error('Session unavailable'),{status});
 const queries=[];let hasOffer=false;
 const pool={query:async()=>({rows:[]}),connect:async()=>({
  async query(sql,args){
   queries.push(sql);
   if(sql.includes('AS "totalTrips"')){assert.deepEqual(args.slice(0,3),[approved.driverId,'individual',null]);return {rows:[counters]};}
   if(sql.includes('FROM asan_app.school_offer_issuance o')){
    assert.deepEqual(args.slice(0,2),[approved._id,approved.driverId]);
    return {rows:hasOffer?[{requestId:'ac'.repeat(12),bookingId:'de'.repeat(12),generation:1,expiresAt:new Date(Date.now()+60000)}]:[]};
   }
   return {rows:[]};
  },release(){}
 })};
 const sessions={async verifyAccess(token,{kind}){if(kind!=='driver'||token==='parent')throw error(401);return {...approved,status:token==='pending'?'pending':'approved'};}};
 const driverAuth={authenticate:async token=>({row:await sessions.verifyAccess(token,{kind:'driver'})})};
 const app=express();
 app.use('/api/driver',createCaptainDashboardRouter(pool,{driverAuth}));
 app.use('/api/driver',(_req,res)=>res.sendStatus(501)); // existing tracking fall-through
 mountSchoolOfferRelease(app,pool,{sessions});
 app.use((_req,res)=>res.sendStatus(501)); // existing global hold
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const request=(path,token,method='GET')=>fetch('http://127.0.0.1:'+server.address().port+path,{method,headers:token?{Authorization:'Bearer '+token}:{}});
  const dashboard='/api/driver/dashboard/'+approved.driverId,offers='/api/driver-request/offers';
  assert.equal((await request(dashboard)).status,401);
  assert.equal((await request(dashboard,'parent')).status,401);
  assert.equal((await request(dashboard,'pending')).status,403);
  assert.equal((await request('/api/driver/dashboard/ASAN-XYZ123','captain')).status,403);
  assert.equal((await request('/api/driver/unknown','captain')).status,501);
  const own=await request(dashboard,'captain');assert.equal(own.status,200);
  assert.match(own.headers.get('cache-control'),/no-store/);
  const {data}=await own.json();assert.equal(data.driverId,approved.driverId);
  for(const key of Object.keys(counters))assert.equal(data[key],0);
  assert.equal(data.liveDutyVerified,false);
  assert.equal((await request(offers)).status,401);
  assert.equal((await request(offers,'parent')).status,401);
  assert.equal((await request(offers,'pending')).status,403);
  assert.deepEqual(await (await request(offers,'captain')).json(),{success:true,data:[]});
  hasOffer=true;
  const old=await request(offers,'captain');assert.equal(old.status,409);
  assert.equal((await old.json()).code,'SCHOOL_OFFER_APP_UPDATE_REQUIRED');
  const current=await request('/api/school-offers/v1/offers','captain');assert.equal(current.status,200);
  assert.equal((await current.json()).data[0].generation,1);
  assert.equal((await request('/api/driver-request/'+'ac'.repeat(12)+'/accept','captain','PUT')).status,501);
  assert.ok(queries.every(sql=>/^\s*(?:SELECT|BEGIN|COMMIT|ROLLBACK)\b/.test(sql)));
 }finally{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}
});
