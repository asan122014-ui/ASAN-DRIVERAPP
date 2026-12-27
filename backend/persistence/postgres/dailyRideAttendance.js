import {createHash} from 'node:crypto';
import express from 'express';
import {parentPushPreview} from '../../runtime/postgres/parentPushMessages.js';
import {captainPushPreview} from '../../runtime/postgres/captainPushMessages.js';

const dayMs=86400000,ist=19800000,oid=/^[a-f0-9]{24}$/;
const fail=(status,message)=>Object.assign(new Error(message),{status});
const digest=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24);
export function rideAttendanceWindow(now){
 const ms=+new Date(now); if(!Number.isFinite(ms))throw TypeError('Invalid attendance clock');
 const local=new Date(ms+ist),hour=local.getUTCHours();
 const today=Math.floor((ms+ist)/dayMs)*dayMs-ist;
 const start=hour>=21?today+dayMs:today;
 return {rideDay:new Date(start+ist).toISOString().slice(0,10),open:hour>=21||hour<6,
  serverNow:new Date(ms).toISOString(),opensAt:new Date(start-3*3600000).toISOString(),closesAt:new Date(start+6*3600000).toISOString(),
  startsAt:new Date(start).toISOString(),endsAt:new Date(start+dayMs).toISOString()};
}
// Match active paid school bookings or validated paid institute route assignments.
// Do not infer office/tuition or holiday calendars from unrelated pending requests.
const eligible=`
 SELECT c."_id" AS child_id,c.name AS customer_name,p."_id" AS parent_id,
 d."_id" AS driver_account_id,d."driverId" AS driver_ref,d.name AS captain_name
 FROM asan_app.children c
 JOIN asan_app.parents p ON p."_id"=c."parentId" AND p."accountSource"=c."accountSource" AND p."instituteId" IS NOT DISTINCT FROM c."instituteId"
 JOIN asan_app.drivers d ON d."driverId"=c."driverId" AND d."accountSource"=c."accountSource" AND d."instituteId" IS NOT DISTINCT FROM c."instituteId"
 WHERE c."isActive"=true AND c."deletedAt" IS NULL AND p."isActive"=true AND p."deletedAt" IS NULL
 AND d."isActive"=true AND d."deletedAt" IS NULL AND d.status='approved'
 AND c."_id" ~ '^[0-9a-f]{24}$' AND p."_id" ~ '^[0-9a-f]{24}$' AND d."_id" ~ '^[0-9a-f]{24}$' AND d."driverId" ~ '^[A-Z0-9][A-Z0-9-]{2,49}$'
 AND ($4::text IS NULL OR p."_id"=$4) AND ($5::text IS NULL OR d."_id"=$5)
 AND ($6::text IS NULL OR c."_id"=$6)
 AND (($7::text IS NULL) OR (c."accountSource"=$7 AND c."instituteId" IS NOT DISTINCT FROM $8::text))
 AND (
  (c."accountSource"='individual' AND c."instituteId" IS NULL AND (
   (c."activeBookingId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM asan_app.bookings b JOIN asan_app.bookingpayments bp ON bp."_id"=b."paymentId"
    WHERE b."_id"=c."activeBookingId" AND b."parentId"=p."_id" AND b."assignedDriverId"=d."driverId"
    AND (b."childId"=c."_id" OR b."childIds" ? c."_id") AND b.status='active'
    AND b."serviceStartsAt"<$2::timestamptz AND b."serviceEndsAt">$1::timestamptz
    AND bp."bookingId"=b."_id" AND bp."parentId"=p."_id" AND bp.currency='INR'
    AND ((b."paidAt" <=$10::timestamptz AND bp."paidAt" <=$10::timestamptz AND bp.status='PAID' AND bp.amount>0 AND nullif(bp."paymentId",'') IS NOT NULL AND bp.provider IN ('razorpay','cashfree'))
    OR (b."couponAppliedAt" <=$10::timestamptz AND bp.status='WAIVED' AND bp.provider='coupon' AND bp.amount=0))))
   OR (c."activeBookingId" IS NULL AND EXISTS (
    SELECT 1 FROM asan_app.invoices i WHERE i."parentId"=p."_id" AND i."childId"=c."_id" AND i."driverId"=d."driverId"
    AND i."instituteId" IS NULL AND i."billingSource"='distance' AND i.month=$3 AND i.status='Paid' AND i."paymentStatus"='Success'
    AND i."paidAt" <=$10::timestamptz AND i."totalAmount">0))))
  OR (c."accountSource"='institute' AND EXISTS (
   SELECT 1 FROM asan_app.institutes ins JOIN asan_app.institute_records rr ON rr."instituteName"=ins.name
   WHERE ins."_id"=c."instituteId" AND rr.module='Routes' AND rr.id=c."assignedRouteId" AND rr."routeDriverId"=d."driverId" AND rr.data->>'Assigned driver ID'=d."driverId")
   AND EXISTS (
    SELECT 1 FROM asan_app.invoices i WHERE i."parentId"=p."_id" AND i."childId"=c."_id" AND i."driverId"=d."driverId"
    AND i."instituteId"=p."instituteId" AND i."billingSource"='institute_fixed' AND i.month=$3 AND i.status='Paid' AND i."paymentStatus"='Success'
    AND i."paidAt" <=$10::timestamptz AND i."totalAmount" BETWEEN 1 AND 1000000 AND i."totalAmount"=trunc(i."totalAmount",2)
    AND i."totalAmount"=i."baseAmount" AND i."ratePerKm"=0 AND i."platformCommission"=0))
 )`;
const join='a.ride_day=$9::date AND a.child_id=e.child_id AND a.parent_id=e.parent_id AND a.driver_account_id=e.driver_account_id AND a.driver_ref=e.driver_ref';
const selectRows=`SELECT e.*,a.parent_response,a.captain_response,a.reminded_at FROM (${eligible}) e LEFT JOIN asan_app.daily_ride_attendance a ON ${join}`;
const scope=(window,actor,role,child=null)=>[window.startsAt,window.endsAt,window.rideDay.slice(0,7),role==='parent'?actor.id:null,role==='driver'?actor.id:null,child,actor?.accountSource??null,actor?.instituteId??null,window.rideDay,window.serverNow];
const rowKey=(w,r)=>[w.rideDay,r.child_id,r.parent_id,r.driver_account_id,r.driver_ref];
const keyWhere='ride_day=$1::date AND child_id=$2 AND parent_id=$3 AND driver_account_id=$4 AND driver_ref=$5';
const ensureRow=(c,w,r)=>c.query('INSERT INTO asan_app.daily_ride_attendance(ride_day,child_id,parent_id,driver_account_id,driver_ref) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',rowKey(w,r));
const transaction=async(pool,fn)=>{
 for(let i=0;i<3;i++){let c;try{c=await pool.connect();await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');const out=await fn(c);await c.query('COMMIT');return out;}
 catch(e){if(c)await c.query('ROLLBACK').catch(()=>{});if(e?.code==='40001'&&i<2)continue;throw e;}finally{c?.release();}}
};
async function clock(c){return (await c.query('SELECT clock_timestamp() AS now')).rows[0].now;}
function validateActor(actor,role){
 if(!oid.test(actor?.id??'')||!['individual','institute'].includes(actor?.accountSource)||
 (actor.accountSource==='institute'?!oid.test(actor.instituteId??''):actor.instituteId!=null)||
 (role==='driver'&&actor.status!=='approved'))throw fail(403,'Attendance is unavailable for this account.');
 return actor;
}
const publicRows=rows=>rows.map(r=>({customerId:r.child_id,customerName:r.customer_name,captainName:r.captain_name,parentResponse:r.parent_response??'pending',captainResponse:r.captain_response??'pending'}));
// Deterministic IDs dedupe reminder retries and no-op repeated responses. Private names live only in authenticated inbox.
async function notice(c,{role,row,w,event,revision=0,detail,at,group=false}){
 const key=event,preview=role==='parent'?parentPushPreview(key):captainPushPreview(key);
 const target=role==='parent'?row.parent_id:row.driver_ref;
 const id=digest(['attendance-v1',role,key,target,w.rideDay,group?null:row.child_id,group?null:row.driver_account_id,revision]);
 await c.query(`INSERT INTO asan_app.notifications("_id",driver,parent,child,"recipientType","notificationKey",title,message,type,priority,meta,"createdAt","updatedAt")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'low',$10::jsonb,$11,$11) ON CONFLICT ("_id") DO NOTHING`,
 [id,role==='driver'?target:null,role==='parent'?target:null,group?null:row.child_id,role,key,preview.title,detail??preview.body,preview.type,JSON.stringify({rideDay:w.rideDay}),at]);
}
export async function getDailyAttendance(pool,{role,token,sessions}){
 return transaction(pool,async c=>{
  const actor=validateActor(await sessions.verifyAccess(token,{kind:role},c),role);
  const w=rideAttendanceWindow(await clock(c));
  const {rows}=await c.query(selectRows+' ORDER BY e.customer_name,e.child_id LIMIT 501',scope(w,actor,role));
  if(rows.length>500)throw fail(503,'Attendance list is too large. Contact support.');
  return {window:w,customers:publicRows(rows)};
 });
}
export async function submitDailyAttendance(pool,{role,token,sessions,body}){
 if(!body||typeof body!=='object'||Array.isArray(body)||!['coming','not_coming'].includes(body.response)||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(body.rideDay??'')||
 (role==='parent'?!oid.test(body.customerId??''):body.customerId!==undefined)||
 Object.keys(body).some(k=>!['response','rideDay','customerId'].includes(k)))throw fail(400,'Invalid attendance response.');
 return transaction(pool,async c=>{
  const actor=validateActor(await sessions.verifyAccess(token,{kind:role},c),role);
  const at=await clock(c),w=rideAttendanceWindow(at);
  if(!w.open||body.rideDay!==w.rideDay)throw fail(409,'The attendance window is closed. Responses are accepted from 9 PM to 6 AM IST.');
  const args=scope(w,actor,role,role==='parent'?body.customerId:null);
  const {rows}=await c.query(selectRows+' ORDER BY e.child_id LIMIT 501',args);
  if(!rows.length)throw fail(404,'No assigned ride is available for confirmation.');
  if(rows.length>500)throw fail(503,'Attendance list is too large. Contact support.');
  const prefix=role==='parent'?'parent':'captain';
  for(const r of rows){
   await ensureRow(c,w,r);
   const {rows:changed}=await c.query(`UPDATE asan_app.daily_ride_attendance SET ${prefix}_response=$6,${prefix}_responded_at=$7,${prefix}_revision=${prefix}_revision+1 WHERE ${keyWhere} AND ${prefix}_response IS DISTINCT FROM $6 RETURNING ${prefix}_revision AS revision`,[...rowKey(w,r),body.response,at]);
   if(!changed.length)continue;
   const coming=body.response==='coming',label=coming?'confirmed availability':'reported unavailable';
   if(role==='parent')await notice(c,{role:'driver',row:r,w,event:coming?'CAPTAIN_CUSTOMER_COMING':'CAPTAIN_CUSTOMER_NOT_COMING',revision:changed[0].revision,at,detail:`${String(r.customer_name).slice(0,100)}: ${coming?'Coming':'Not coming'} on ${w.rideDay}. Review your route before departure.`});
   else await notice(c,{role:'parent',row:r,w,event:coming?'CAPTAIN_AVAILABILITY_CONFIRMED':'CAPTAIN_AVAILABILITY_UNAVAILABLE',revision:changed[0].revision,at,detail:`Your Captain ${label} for ${String(r.customer_name).slice(0,100)} on ${w.rideDay}. ${coming?'Your ride plan remains unchanged.':'Contact Asanrides for assistance; this is not a cancellation.'}`});
  }
  const {rows:updated}=await c.query(selectRows+' ORDER BY e.customer_name,e.child_id LIMIT 501',scope(w,actor,role));
  return {window:w,customers:publicRows(updated)};
 });
}
export async function queueAttendanceReminders(pool,{batchSize=100}={}){
 if(!Number.isInteger(batchSize)||batchSize<1||batchSize>200)throw TypeError('Invalid batch size');
 return transaction(pool,async c=>{
  const at=await clock(c),w=rideAttendanceWindow(at);if(!w.open)return 0;
  const {rows}=await c.query(selectRows+' WHERE a.reminded_at IS NULL ORDER BY e.child_id LIMIT $11',[...scope(w,null,null),batchSize]);
  for(const r of rows){
   await ensureRow(c,w,r);
   const {rows:claimed}=await c.query('UPDATE asan_app.daily_ride_attendance SET reminded_at=$6 WHERE '+keyWhere+' AND reminded_at IS NULL RETURNING child_id',[...rowKey(w,r),at]);
   if(!claimed.length)continue;
   if(!r.parent_response)await notice(c,{role:'parent',row:r,w,event:'RIDE_ATTENDANCE_CONFIRM',at,group:true});
   if(!r.captain_response)await notice(c,{role:'driver',row:r,w,event:'CAPTAIN_AVAILABILITY_CONFIRM',at,group:true});
  }
  return rows.length;
 });
}
export function mountDailyRideAttendance(app,pool,{sessions}){
 const router=express.Router();
 for(const role of ['parent','driver']){
  const path='/api/daily-attendance/'+role;
  const wrap=fn=>async(req,res)=>{
   res.set('Cache-Control','private,no-store');
   const token=/^Bearer ([^\s]{1,8192})$/i.exec(req.get('authorization')??'')?.[1];
   if(!token)return res.status(401).json({success:false,message:'Please sign in again.'});
   try{
    if(Object.keys(req.query??{}).length)throw fail(400,'Invalid attendance request.');
    const result=await fn(pool,{role,token,sessions,body:req.body});return res.json({success:true,...result});
   }catch(e){const status=[400,401,403,404,409,503].includes(e?.status)?e.status:503;return res.status(status).json({success:false,message:status===503?'Attendance is temporarily unavailable. Please retry.':e.message});}
  };
  router.get(path,wrap(getDailyAttendance));router.post(path,wrap(submitDailyAttendance));
 }
 app.use(router);
}
export function createAttendanceSupervisor(pool,{intervalMs=30000,onError=()=>{}}={}){
 let timer=null,run=null,stopped=false;
 const tick=()=>{if(stopped||run)return;run=(async()=>{try{for(let i=0;i<5&&!stopped;i++)if(await queueAttendanceReminders(pool)<100)break;}catch{onError('DAILY_ATTENDANCE_REMINDER_FAILED');}finally{run=null;}})();};
 return {start(){if(timer||stopped)return;tick();timer=setInterval(tick,intervalMs);timer.unref?.();},async stop(){stopped=true;if(timer)clearInterval(timer);await run;}};
}

// Start fail-closed until the additive migration and exact column grants have been reviewed.
export async function assertDailyAttendanceAcl(pool){
 const reads={daily_ride_attendance:['ride_day','child_id','parent_id','driver_account_id','driver_ref','parent_response','captain_response','parent_revision','captain_revision','reminded_at'],
 children:['_id','name','parentId','driverId','accountSource','instituteId','isActive','deletedAt','activeBookingId','assignedRouteId'],
 parents:['_id','accountSource','instituteId','isActive','deletedAt'],drivers:['_id','driverId','name','accountSource','instituteId','isActive','deletedAt','status'],
 bookings:['_id','parentId','assignedDriverId','childId','childIds','status','serviceStartsAt','serviceEndsAt','paymentId','paidAt','couponAppliedAt'],
 bookingpayments:['_id','bookingId','parentId','currency','paidAt','status','amount','paymentId','provider'],
 invoices:['parentId','childId','driverId','instituteId','billingSource','month','status','paymentStatus','paidAt','totalAmount','baseAmount','ratePerKm','platformCommission'],
 institutes:['_id','name'],institute_records:['instituteName','module','id','routeDriverId','data']};
 const fields=Object.entries(reads).flatMap(([table,columns])=>columns.map(column=>({table,column,privilege:'SELECT'})));
 for(const column of ['ride_day','child_id','parent_id','driver_account_id','driver_ref'])fields.push({table:'daily_ride_attendance',column,privilege:'INSERT'});
 for(const column of ['parent_response','captain_response','parent_revision','captain_revision','parent_responded_at','captain_responded_at','reminded_at'])fields.push({table:'daily_ride_attendance',column,privilege:'UPDATE'});
 for(const column of ['_id','driver','parent','child','recipientType','notificationKey','title','message','type','priority','meta','createdAt','updatedAt'])fields.push({table:'notifications',column,privilege:'INSERT'});
 const {rows}=await pool.query("SELECT bool_and(has_column_privilege(current_user,format('asan_app.%I',wanted.\"table\"),wanted.\"column\",wanted.privilege)) AS ready FROM jsonb_to_recordset($1::jsonb) AS wanted(\"table\" text,\"column\" text,privilege text)",[JSON.stringify(fields)]);
 if(rows[0]?.ready!==true)throw new Error('SQL_DAILY_ATTENDANCE_COLUMN_ACL_REQUIRED');
}
