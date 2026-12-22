import express from 'express';
const statuses=new Set(['pending','approved','rejected','awaiting_payment','completed']);
const error=(message,status,code)=>Object.assign(new Error(message),{status,code});
const bearer=req=>req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];
const safeColumns='"_id","parentName","parentPhone","childName","locationType",reason,status,"decidedAt","decisionNote","createdAt","updatedAt"';
/** Read-only operator view. Keep payment and location writes held until the full workflow is available. */
export function createAdminLocationChangesRouter(pool,{sessions}={}){
 if(typeof pool?.query!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('PostgreSQL pool and authenticated admin sessions required');
 const router=express.Router();
 const respond=work=>async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  try{
   const token=bearer(req);
   if(!token)throw error('Admin authentication required.',401,'SESSION_INVALID');
   const actor=await sessions.verifyAccess(token,{kind:'admin'});
   if(!['superadmin','reviewer'].includes(actor?.role))throw error('Admin access required.',403,'LOCATION_CHANGE_ADMIN_REQUIRED');
   await work(req,res);
  }catch(e){
   const status=[400,401,403,409,503].includes(e?.status)?e.status:503;
   const known=typeof e?.code==='string'&&/^(?:SESSION_|LOCATION_CHANGE_)[A-Z0-9_]+$/.test(e.code);
   res.status(status).json({success:false,code:known?e.code:'LOCATION_CHANGE_UNAVAILABLE',message:status===503&&!known?'Unable to load location requests. Please retry.':e.message});
  }
 };
 router.get('/admin',respond(async(req,res)=>{
  const status=statuses.has(req.query.status)?req.query.status:'pending';
  const {rows}=await pool.query('SELECT '+safeColumns+' FROM asan_app.childlocationchangerequests WHERE status=$1 ORDER BY "createdAt" ASC NULLS LAST,"_id" ASC LIMIT 501',[status]);
  if(rows.length>500)throw error('More than 500 location requests need paginated review.',409,'LOCATION_CHANGE_REVIEW_LIMIT');
  res.json({success:true,data:rows,decisionAvailable:false});
 }));
 router.patch('/admin/:requestId/decision',respond(async(req,res)=>{
  throw error('Location-change decisions are temporarily unavailable while the payment-safe location update workflow is being restored. No decision was recorded.',503,'LOCATION_CHANGE_DECISION_HOLD');
 }));
 return router;
}

const oid=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
// The same history is consumed by Billing and the location-request status screen.
// Return only the parent's own request metadata and receiptable payment fields.
const parentColumns=[
 '"_id"','"childId"','"childName"','"locationType"','status','reason','"decisionNote"','"decidedAt"',
 '"proposedAddress"','"proposedSchoolAddress"','"proposedDurationMinutes"','"oldDistanceKm"','"newDistanceKm"',
 '"addedDistanceKm"','"remainingServiceDays"','"extraDistanceDailyCharge"','"distanceChargeDue"','"platformFeeDue"',
 '"oldMonthlyPrice"','"newMonthlyPrice"','"amountDue"','"driverAmountDue"','"waivedAmount"','"chargeWaivedAt"',
 '"paidAt"','"appliedAt"','"createdAt"','"updatedAt"',
 'CASE WHEN status=\'completed\' AND "paidAt" IS NOT NULL AND "amountDue">0 THEN "paymentId" ELSE \'\' END AS "paymentId"'
].join(',');

/** Current Parent's own location-change history; no payment or approval mutation. */
export function createParentLocationChangesRouter(pool,{sessions}={}){
 if(typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('PostgreSQL pool and authenticated Parent sessions required');
 const router=express.Router();
 router.get('/children/:childId',async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  const deny=(status,code,message)=>res.status(status).json({success:false,code,message});
  const token=bearer(req);
  if(!token)return deny(401,'SESSION_INVALID','Please sign in again.');
  const childId=req.params.childId;
  if(!oid(childId))return deny(400,'LOCATION_CHANGE_INVALID_CHILD','Invalid child ID.');
  let c;
  try{
   c=await pool.connect();
   await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
   const actor=await sessions.verifyAccess(token,{kind:'parent'},c);
   const parentId=actor?.id,source=actor?.accountSource,tenant=actor?.instituteId??null;
   if(!oid(parentId)||!['individual','institute'].includes(source)||(source==='institute'?!oid(tenant):tenant!==null))
    throw error('This account is unavailable.',403,'LOCATION_CHANGE_PARENT_REQUIRED');
   const child=(await c.query('SELECT "_id" FROM asan_app.children WHERE "_id"=$1 AND "parentId"=$2 AND "accountSource"=$3 AND "instituteId" IS NOT DISTINCT FROM $4::text AND "deletedAt" IS NULL AND "isActive"=true',[childId,parentId,source,tenant])).rows[0];
   if(!child)throw error('Child not found.',404,'LOCATION_CHANGE_CHILD_NOT_FOUND');
   const {rows}=await c.query('SELECT '+parentColumns+' FROM asan_app.childlocationchangerequests WHERE "childId"=$1 AND "parentId"=$2 ORDER BY "createdAt" DESC NULLS LAST,"_id" DESC LIMIT 501',[childId,parentId]);
   if(rows.length>500)throw error('Too many location requests to display safely.',409,'LOCATION_CHANGE_HISTORY_LIMIT');
   await c.query('COMMIT');
   return res.json({success:true,data:rows,locationChangeWritesAvailable:false});
  }catch(e){
   if(c)await c.query('ROLLBACK').catch(()=>{});
   const status=[400,401,403,404,409].includes(e?.status)?e.status:503;
   const known=typeof e?.code==='string'&&/^(?:SESSION_|LOCATION_CHANGE_)[A-Z0-9_]+$/.test(e.code);
   return deny(status,known?e.code:'LOCATION_CHANGE_UNAVAILABLE',status===503?'Unable to load location change history. Please retry.':known?e.message:'Unable to access location change history.');
  }finally{c?.release();}
 });
 return router;
}
