import {createHash,randomBytes} from 'node:crypto';
import express from 'express';
export const HEARTBEAT_MS=300000;
export const FRESH_MS=660000;
export const LEASE_MS=12*60*60*1000;
export const SEARCH_RADIUS_KM=5;
const failure=(status,message)=>Object.assign(Error(message),{status});
const hash=value=>createHash('sha256').update(value).digest('hex');
const tokenPattern=/^[a-f0-9]{64}$/;
const bearer=req=>req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];
const eligible=a=>a?.status==='approved'&&a.isActive===true&&a.accountSource==='individual'&&!a.instituteId&&['auto','van'].includes(a.vehicleType);
export function validateDispatchPosition(position,now=new Date()){
 if(!position||typeof position!=='object'||Array.isArray(position)||!['latitude','longitude','accuracy','timestamp'].every(k=>typeof position[k]==='number'&&Number.isFinite(position[k])))throw failure(400,'A fresh GPS location is required.');
 const {latitude,longitude,accuracy,timestamp}=position;
 if(Math.abs(latitude)>90||Math.abs(longitude)>180||accuracy<0||accuracy>500||timestamp>+now+30000||timestamp<+now-120000)throw failure(400,'Location is stale or inaccurate. Try again outdoors.');
 return {latitude,longitude,accuracy,sampledAt:new Date(Math.min(timestamp,+now))};
}
export const activeDispatchAvailabilitySQL=(a='a',d='d',s='s',date='$1')=>`${a}.on_duty AND ${a}.sampled_at > ${date}::timestamptz-interval '11 minutes' AND ${a}.lease_until > ${date}::timestamptz
 AND ${d}."isActive" AND ${d}."deletedAt" IS NULL AND ${d}.status='approved' AND ${d}."accountSource"='individual' AND ${d}."instituteId" IS NULL
 AND ${s}.kind='driver' AND ${s}."accountId"=${d}."_id" AND ${s}."accountVersion"=${d}."sessionVersion" AND ${s}."revokedAt" IS NULL
 AND ${s}."expiresAt">${date}::timestamptz AND ${s}."lastRenewedAt">${date}::timestamptz-interval '7 days'`;
export const clearAvailabilitySQL="on_duty=false,session_id=NULL,lease_hash=NULL,latitude=NULL,longitude=NULL,accuracy_m=NULL,sampled_at=NULL,lease_until=NULL,changed_at=$2";
export function distanceKm(a,b){
 const rad=x=>x*Math.PI/180;
 const h=Math.sin(rad(b.latitude-a.latitude)/2)**2+Math.cos(rad(a.latitude))*Math.cos(rad(b.latitude))*Math.sin(rad(b.longitude-a.longitude)/2)**2;
 return 6371*2*Math.asin(Math.sqrt(Math.min(1,Math.max(0,h))));
}
export function rankCaptains(pickup,candidates,radius=SEARCH_RADIUS_KM){
 if(!pickup||!Number.isFinite(pickup.latitude)||!Number.isFinite(pickup.longitude)||Math.abs(pickup.latitude)>90||Math.abs(pickup.longitude)>180)throw failure(400,'Pickup location unavailable.');
 return candidates.map(c=>({...c,distance:distanceKm(pickup,c)})).filter(c=>Number.isFinite(c.distance)&&c.distance<=radius)
  .sort((a,b)=>a.distance-b.distance||a.driver_id.localeCompare(b.driver_id));
}
export function createCaptainDispatchAvailability(pool,{sessions,clock=()=>new Date()}){
 if(typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('Current SQL sessions required');
 const now=()=>new Date(clock());
 async function tx(fn){const c=await pool.connect();try{await c.query('BEGIN');const r=await fn(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
 async function toggle(jwt,body){
  if(!body||typeof body.onDuty!=='boolean'||Object.keys(body).some(k=>!['onDuty','position'].includes(k)))throw failure(400,'Choose on duty or off duty.');
  const date=now(),p=body.onDuty?validateDispatchPosition(body.position,date):null;
  return tx(async c=>{
   const a=await sessions.verifyAccess(jwt,{kind:'driver'},c);
   if(!eligible(a))throw failure(403,'Only approved individual Captains can receive nearby requests.');
   if(!body.onDuty){await c.query('UPDATE asan_app.captain_dispatch_availability SET '+clearAvailabilitySQL+' WHERE driver_id=$1',[a._id,date]);return {onDuty:false};}
   const lease=randomBytes(32).toString('hex'),until=new Date(+date+LEASE_MS);
   await c.query(`INSERT INTO asan_app.captain_dispatch_availability(driver_id,session_id,lease_hash,on_duty,latitude,longitude,accuracy_m,sampled_at,lease_until,changed_at)
    VALUES($1,$2,$3,true,$4,$5,$6,$7,$8,$9) ON CONFLICT(driver_id) DO UPDATE SET session_id=EXCLUDED.session_id,lease_hash=EXCLUDED.lease_hash,on_duty=true,
     latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,accuracy_m=EXCLUDED.accuracy_m,sampled_at=EXCLUDED.sampled_at,lease_until=EXCLUDED.lease_until,changed_at=EXCLUDED.changed_at`,[a._id,a.sid,hash(lease),p.latitude,p.longitude,p.accuracy,p.sampledAt,until,date]);
   return {onDuty:true,lease,leaseUntil:until.toISOString(),heartbeatMs:HEARTBEAT_MS};
  });
 }
 async function heartbeat(lease,body){
  if(!tokenPattern.test(lease??''))throw failure(401,'Availability session expired.');
  const date=now(),p=validateDispatchPosition(body?.position,date);
  const {rows}=await pool.query(`UPDATE asan_app.captain_dispatch_availability a SET latitude=$2,longitude=$3,accuracy_m=$4,sampled_at=$5
   FROM asan_app.drivers d,asan_app.authsessions s WHERE a.lease_hash=$1 AND d."_id"=a.driver_id AND s."_id"=a.session_id
   AND ${activeDispatchAvailabilitySQL('a','d','s','$6')} AND $5>a.sampled_at AND $5>=a.sampled_at-interval '1 second' RETURNING a.driver_id`,[hash(lease),p.latitude,p.longitude,p.accuracy,p.sampledAt,date]);
  if(rows.length!==1)throw failure(409,'Availability session expired or location already recorded. Reopen Captain app.');
  return {onDuty:true};
 }
 async function stop(lease){
  if(!tokenPattern.test(lease??''))throw failure(401,'Availability session expired.');
  await pool.query('UPDATE asan_app.captain_dispatch_availability SET '+clearAvailabilitySQL+' WHERE lease_hash=$1',[hash(lease),now()]);
  return {onDuty:false};
 }
 async function state(jwt){
  const a=await sessions.verifyAccess(jwt,{kind:'driver'});
  if(!eligible(a))return {onDuty:false};
  const {rows:[r]}=await pool.query(`SELECT a.sampled_at FROM asan_app.captain_dispatch_availability a JOIN asan_app.drivers d ON d."_id"=a.driver_id
   JOIN asan_app.authsessions s ON s."_id"=a.session_id WHERE a.driver_id=$1 AND a.session_id=$2 AND ${activeDispatchAvailabilitySQL('a','d','s','$3')}`,[a._id,a.sid,now()]);
  return {onDuty:Boolean(r),...(r?{lastUpdatedAt:new Date(r.sampled_at).toISOString()}:{}),heartbeatMs:HEARTBEAT_MS};
 }
 return Object.freeze({toggle,heartbeat,stop,state});
}
export function mountCaptainDispatchAvailability(app,pool,options){
 const routes=express.Router(),svc=createCaptainDispatchAvailability(pool,options);
 const handle=fn=>async(req,res)=>{res.set('Cache-Control','private,no-store');try{res.json({success:true,data:await fn(bearer(req),req.body)});}catch(e){const status=[400,401,403,409].includes(e?.status)?e.status:503;res.status(status).json({success:false,message:status===503?'Availability temporarily unavailable.':e.message});}};
 routes.get('/',handle(svc.state));routes.put('/',handle(svc.toggle));routes.post('/heartbeat',handle(svc.heartbeat));routes.post('/stop',handle(svc.stop));
 app.use('/api/driver/dispatch-availability',express.json({limit:4096}),routes);
}
