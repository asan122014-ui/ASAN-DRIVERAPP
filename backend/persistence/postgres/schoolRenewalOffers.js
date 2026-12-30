import {createHash} from 'node:crypto';
import express from 'express';
import {parentPushPreview} from '../../runtime/postgres/parentPushMessages.js';
import {captainPushPreview} from '../../runtime/postgres/captainPushMessages.js';

export const RENEWAL_WINDOW_MS=7*86400000;
const oid=/^[a-f0-9]{24}$/;
const ref=/^[A-Z0-9][A-Z0-9-]{2,49}$/;
const fail=(message,status=409,code='RENEWAL_NOT_AVAILABLE')=>Object.assign(new Error(message),{status,code});
const nowFrom=clock=>{const at=new Date(clock());if(!Number.isFinite(+at))throw TypeError('Invalid renewal clock');return at;};
export function renewalWindow(endsAt){
 const expiresAt=new Date(endsAt);if(!Number.isFinite(+expiresAt))throw TypeError('Invalid service end');
 return {opensAt:new Date(+expiresAt-RENEWAL_WINDOW_MS),expiresAt};
}
export function renewalOfferMode(env={}){
 const value=env.ASAN_SCHOOL_RENEWAL_OFFERS??'disabled';
 if(!['disabled','enabled'].includes(value))throw Error('SQL_SCHOOL_RENEWAL_MODE_INVALID');
 return value==='enabled';
}
const paidEvidence=`EXISTS(SELECT 1 FROM asan_app.bookingpayments bp
 WHERE bp."_id"=b."paymentId" AND bp."bookingId"=b."_id" AND bp."parentId"=b."parentId" AND bp.currency='INR'
 AND ((b."paidAt" IS NOT NULL AND bp."paidAt" IS NOT NULL AND bp.status='PAID' AND bp.amount>0 AND nullif(bp."paymentId",'') IS NOT NULL AND bp.provider IN ('razorpay','cashfree'))
 OR (b."couponAppliedAt" IS NOT NULL AND bp.status='WAIVED' AND bp.provider='coupon' AND bp.amount=0)))`;
const eligible=`b.status IN ('active','expired') AND b."serviceStartsAt" IS NOT NULL AND b."serviceEndsAt" IS NOT NULL
 AND b."serviceEndsAt">b."serviceStartsAt" AND b."renewalDecision" IS DISTINCT FROM 'end'
 AND p."accountSource"='individual' AND p."instituteId" IS NULL AND p."isActive"=true AND p."deletedAt" IS NULL
 AND d."accountSource"='individual' AND d."instituteId" IS NULL AND d."isActive"=true AND d."deletedAt" IS NULL AND d.status='approved'
 AND ${paidEvidence}`;
const candidate=`SELECT b."_id" AS source_booking_id,b."parentId" AS parent_id,b."assignedDriverId" AS driver_ref,b."serviceEndsAt" AS expires_at,
 d."_id" AS driver_account_id FROM asan_app.bookings b JOIN asan_app.parents p ON p."_id"=b."parentId"
 JOIN asan_app.drivers d ON d."driverId"=b."assignedDriverId" WHERE ${eligible}`;
const stable=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24);
async function tx(pool,work){
 const c=await pool.connect();try{await c.query('BEGIN');const result=await work(c);await c.query('COMMIT');return result;}
 catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
async function parentBookingLock(c,parentId,bookingId){
 await c.query('SELECT "_id" FROM asan_app.parents WHERE "_id"=$1 FOR UPDATE',[parentId]);
 return (await c.query('SELECT * FROM asan_app.bookings WHERE "_id"=$1 AND "parentId"=$2 FOR UPDATE',[bookingId,parentId])).rows[0];
}
async function notice(c,role,row,key,at){
 const preview=role==='parent'?parentPushPreview(key):captainPushPreview(key);
 await c.query(`INSERT INTO asan_app.notifications("_id",parent,driver,"recipientType","notificationKey",title,message,type,priority,meta,"createdAt","updatedAt")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,'low',$9::jsonb,$10,$10) ON CONFLICT ("_id") DO NOTHING`,
 [stable('school-renewal-v1',row.source_booking_id,key),role==='parent'?row.parent_id:null,role==='driver'?row.driver_ref:null,role,key,preview.title,preview.body,preview.type,JSON.stringify({bookingId:row.source_booking_id}),at]);
}
export function renewalOfferView(row,at){
 if(!row)return null;
 const state=row.state==='pending'&&+new Date(row.expires_at)<=+at?'expired':row.state;
 return {bookingId:row.source_booking_id,status:state,opensAt:new Date(row.opens_at).toISOString(),expiresAt:new Date(row.expires_at).toISOString(),decidedAt:row.decided_at?new Date(row.decided_at).toISOString():null};
}
// Do not grant an old auto-reused Captain an implicit acceptance. All new renewal
// orders and coupons need exact accepted proof for the same previous service.
export async function assertAcceptedRenewal(c,source,at){
 if(!source||source.renewalDecision==='end'||!['active','expired'].includes(source.status)||!(source.paidAt||source.couponAppliedAt)||!source.serviceEndsAt)throw fail('This ride is not eligible for renewal.');
 const row=(await c.query(`SELECT o.* FROM asan_app.school_renewal_offers o JOIN asan_app.drivers d ON d."_id"=o.driver_account_id AND d."driverId"=o.driver_ref
 WHERE o.source_booking_id=$1 AND o.parent_id=$2 AND o.driver_ref=$3 AND o.expires_at=$4 AND o.state='accepted'
 AND o.decided_at>=o.opens_at AND o.decided_at<o.expires_at AND d.status='approved' AND d."isActive"=true AND d."deletedAt" IS NULL AND d."accountSource"='individual' AND d."instituteId" IS NULL`,
 [source._id,source.parentId,source.assignedDriverId,source.serviceEndsAt])).rows[0];
 if(!row)throw fail('Renewal payment is available only after your Captain accepts. If they decline or the offer expires, book with another Captain.',409,'CAPTAIN_RENEWAL_ACCEPTANCE_REQUIRED');
 return renewalOfferView(row,at);
}
export async function assertRenewalCheckout(c,booking,at){
 if(!booking.renewedFromBookingId)return;
 const source=(await c.query('SELECT * FROM asan_app.bookings WHERE "_id"=$1 AND "parentId"=$2',[booking.renewedFromBookingId,booking.parentId])).rows[0];
 if(!source||source.assignedDriverId!==booking.assignedDriverId)throw fail('The renewal Captain changed; please contact support.');
 await assertAcceptedRenewal(c,source,at);
}
export async function renewalOffersForParent(c,parentId,ids,at){
 if(!ids.length)return new Map();
 const rows=(await c.query('SELECT * FROM asan_app.school_renewal_offers WHERE parent_id=$1 AND source_booking_id=ANY($2::text[])',[parentId,ids])).rows;
 return new Map(rows.map(row=>[row.source_booking_id,renewalOfferView(row,at)]));
}
export async function processRenewalOffers(pool,{clock=()=>new Date(),batchSize=100}={}){
 if(!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>200)throw TypeError('Invalid renewal batch size');
 const at=nowFrom(clock),future=new Date(+at+RENEWAL_WINDOW_MS),past=new Date(+at-RENEWAL_WINDOW_MS);
 // Only newly due cycles or cycles expiring during the just-ended window are inspected.
 // A missed scheduler tick cannot shift the seven-day cutoff or create a late acceptance.
 const candidates=(await pool.query(candidate+` AND b."serviceEndsAt"<=$1 AND b."serviceEndsAt">=$2
 AND NOT EXISTS(SELECT 1 FROM asan_app.school_renewal_offers o WHERE o.source_booking_id=b."_id")
 AND NOT EXISTS(SELECT 1 FROM asan_app.bookings n WHERE n."renewedFromBookingId"=b."_id" AND n.status<>'cancelled')
 ORDER BY b."serviceEndsAt",b."_id" LIMIT $3`,[future,past,batchSize])).rows;
 let issued=0,expired=0;
 for(const item of candidates)await tx(pool,async c=>{
  await parentBookingLock(c,item.parent_id,item.source_booking_id);
  const row=(await c.query(candidate+` AND b."_id"=$1 AND b."parentId"=$2 AND b."serviceEndsAt"<=$3 AND b."serviceEndsAt">=$4
   AND NOT EXISTS(SELECT 1 FROM asan_app.bookings n WHERE n."renewedFromBookingId"=b."_id" AND n.status<>'cancelled')`,[item.source_booking_id,item.parent_id,future,past])).rows[0];
  if(!row||!oid.test(row.source_booking_id)||!oid.test(row.parent_id)||!oid.test(row.driver_account_id)||!ref.test(row.driver_ref))return;
  const {opensAt,expiresAt}=renewalWindow(row.expires_at),time=nowFrom(clock);
  const late=+expiresAt<=+time;
  const added=(await c.query(`INSERT INTO asan_app.school_renewal_offers(source_booking_id,parent_id,driver_account_id,driver_ref,opens_at,expires_at,state,decided_at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(source_booking_id) DO NOTHING RETURNING *`,
   [row.source_booking_id,row.parent_id,row.driver_account_id,row.driver_ref,opensAt,expiresAt,late?'expired':'pending',late?time:null])).rows[0];
  if(!added)return;
  if(late){await notice(c,'parent',added,'BOOKING_RENEWAL_EXPIRED',time);expired++;}
  else{await notice(c,'driver',added,'CAPTAIN_RENEWAL_OFFER',time);issued++;}
 });
 const due=(await pool.query("SELECT source_booking_id,parent_id FROM asan_app.school_renewal_offers WHERE state='pending' AND expires_at<=$1 ORDER BY expires_at,source_booking_id LIMIT $2",[at,batchSize])).rows;
 for(const item of due)await tx(pool,async c=>{
  const source=await parentBookingLock(c,item.parent_id,item.source_booking_id);
  const time=nowFrom(clock),row=(await c.query("UPDATE asan_app.school_renewal_offers SET state='expired',decided_at=$2 WHERE source_booking_id=$1 AND state='pending' AND expires_at<=$2 RETURNING *",[item.source_booking_id,time])).rows[0];
  if(row){if(source?.renewalDecision!=='end')await notice(c,'parent',row,'BOOKING_RENEWAL_EXPIRED',time);expired++;}
 });
 return {issued,expired,examined:candidates.length+due.length};
}
const actorId=actor=>String(actor?.id??actor?._id??'');
async function driverActor(sessions,token,c){
 const actor=await sessions.verifyAccess(token,{kind:'driver'},c),id=actorId(actor);
 if(!oid.test(id)||actor.accountSource!=='individual'||actor.instituteId||actor.status!=='approved')throw fail('Captain access required.',403);
 const driver=(await c.query(`SELECT "_id","driverId" FROM asan_app.drivers WHERE "_id"=$1 AND status='approved' AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL`,[id])).rows[0];
 if(!driver||!ref.test(driver.driverId))throw fail('Captain unavailable.',403);
 return driver;
}
export async function getCaptainRenewalOffers(pool,{sessions,token,clock=()=>new Date()}){
 const d=await driverActor(sessions,token,pool),at=nowFrom(clock);
 const rows=(await pool.query(`SELECT o.*,b.child,b.children,b."serviceEndsAt" FROM asan_app.school_renewal_offers o JOIN asan_app.bookings b ON b."_id"=o.source_booking_id AND b."parentId"=o.parent_id AND b."assignedDriverId"=o.driver_ref AND b."serviceEndsAt"=o.expires_at
 WHERE o.driver_account_id=$1 AND o.driver_ref=$2 AND o.state='pending' AND o.opens_at<=$3 AND o.expires_at>$3 AND b."renewalDecision" IS DISTINCT FROM 'end'
 ORDER BY o.expires_at,o.source_booking_id LIMIT 201`,[d._id,d.driverId,at])).rows;
 if(rows.length>200)throw fail('Too many renewal offers. Contact support.',503);
 return rows.map(row=>({...renewalOfferView(row,at),customers:(Array.isArray(row.children)&&row.children.length?row.children:[row.child]).map(child=>({name:String(child?.name??'').slice(0,100),school:String(child?.school??'').slice(0,160)}))}));
}
export async function respondCaptainRenewal(pool,{sessions,token,bookingId,decision,clock=()=>new Date()}){
 if(!oid.test(bookingId??'')||!['accepted','declined'].includes(decision))throw fail('Invalid renewal response.',400);
 const d=await driverActor(sessions,token,pool),initial=(await pool.query('SELECT parent_id FROM asan_app.school_renewal_offers WHERE source_booking_id=$1 AND driver_account_id=$2 AND driver_ref=$3',[bookingId,d._id,d.driverId])).rows[0];
 if(!initial)throw fail('Renewal offer unavailable.',404);
 return tx(pool,async c=>{
  const b=await parentBookingLock(c,initial.parent_id,bookingId),current=await driverActor(sessions,token,c),at=nowFrom(clock);
  if(!b||b.assignedDriverId!==current.driverId||current._id!==d._id)throw fail('Renewal offer unavailable.',404);
  const row=(await c.query('SELECT * FROM asan_app.school_renewal_offers WHERE source_booking_id=$1 AND parent_id=$2 AND driver_account_id=$3 AND driver_ref=$4 FOR UPDATE',[bookingId,initial.parent_id,current._id,current.driverId])).rows[0];
  if(!row||+new Date(row.expires_at)!==+new Date(b.serviceEndsAt))throw fail('Renewal offer changed.');
  if(row.state===decision)return renewalOfferView(row,at);
  const eligibleNow=(await c.query(candidate+' AND b."_id"=$1 AND b."parentId"=$2',[bookingId,initial.parent_id])).rows[0];
  if(!eligibleNow||b.status!=='active')throw fail('This ride is no longer eligible for renewal.');
  if(row.state!=='pending'||+at<+new Date(row.opens_at)||+at>=+new Date(row.expires_at)||b.renewalDecision==='end')throw fail('This renewal offer is closed.',409);
  const updated=(await c.query("UPDATE asan_app.school_renewal_offers SET state=$2,decided_at=$3 WHERE source_booking_id=$1 AND state='pending' AND expires_at>$3 RETURNING *",[bookingId,decision,at])).rows[0];
  if(!updated)throw fail('This renewal offer is closed.');
  await notice(c,'parent',updated,decision==='accepted'?'BOOKING_RENEWAL_ACCEPTED':'BOOKING_RENEWAL_DECLINED',at);
  return renewalOfferView(updated,at);
 });
}
export function mountSchoolRenewals(app,pool,{sessions,enabled}){
 if(enabled!==true)return;
 const router=express.Router();
 const wrap=work=>async(req,res)=>{
  res.set('Cache-Control','private,no-store');const token=/^Bearer ([^\s]{1,8192})$/i.exec(req.get('authorization')??'')?.[1];
  if(!token)return res.status(401).json({success:false,message:'Please sign in again.'});
  try{return res.json({success:true,data:await work(req,token)});}catch(e){const status=[400,401,403,404,409,503].includes(e?.status)?e.status:503;return res.status(status).json({success:false,message:status===503?'Renewals are temporarily unavailable.':e.message,code:e.code??'RENEWAL_UNAVAILABLE'});}
 };
 router.get('/api/school-renewals/captain',wrap((_req,token)=>getCaptainRenewalOffers(pool,{sessions,token})));
 router.post('/api/school-renewals/captain/:bookingId',wrap((req,token)=>{
  if(!req.body||Object.keys(req.body).length!==1)throw fail('Invalid renewal response.',400);
  return respondCaptainRenewal(pool,{sessions,token,bookingId:req.params.bookingId,decision:req.body.decision});
 }));
 app.use(router);
}
export function createRenewalSupervisor(pool,{intervalMs=30000,onError=()=>{}}={}){
 let timer,work,stopped=false;const tick=()=>{if(stopped||work)return;work=processRenewalOffers(pool).catch(()=>onError('SQL_SCHOOL_RENEWAL_WORKER_FAILED')).finally(()=>{work=null;});};
 return {start(){if(timer||stopped)return;tick();timer=setInterval(tick,intervalMs);timer.unref?.();},async stop(){stopped=true;clearInterval(timer);await work;}};
}
export async function assertRenewalAcl(pool){
 const {rows:[r]}=await pool.query(`SELECT has_table_privilege(current_user,'asan_app.school_renewal_offers','SELECT')
 AND has_column_privilege(current_user,'asan_app.school_renewal_offers','source_booking_id','INSERT')
 AND has_column_privilege(current_user,'asan_app.school_renewal_offers','state','UPDATE')
 AND has_column_privilege(current_user,'asan_app.school_renewal_offers','decided_at','UPDATE')
 AND NOT has_column_privilege(current_user,'asan_app.school_renewal_offers','parent_id','UPDATE')
 AND NOT has_column_privilege(current_user,'asan_app.school_renewal_offers','driver_account_id','UPDATE')
 AND NOT has_column_privilege(current_user,'asan_app.school_renewal_offers','expires_at','UPDATE')
 AND NOT has_table_privilege(current_user,'asan_app.school_renewal_offers','DELETE')
 AND NOT has_table_privilege(current_user,'asan_app.school_renewal_offers','TRUNCATE') AS ready`);
 if(r?.ready!==true)throw Error('SQL_SCHOOL_RENEWAL_ACL_REQUIRED');
}
