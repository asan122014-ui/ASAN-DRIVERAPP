import {isSchoolNomineeRef} from './schoolOfferAcceptance.js';

const cap=200;
const validId=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const fail=(status,code)=>Object.assign(new Error(code),{status,code});
function bearer(req){
 const h=req.get('authorization');
 const match=typeof h==='string'&&h.length<=8192&&/^Bearer ([A-Za-z0-9_.-]+)$/i.exec(h);
 if(!match)throw fail(401,'ADMIN_SESSION_REQUIRED');
 return match[1];
}
function replyError(res,error){
 const status=[400,401,403,404,409].includes(error?.status)?error.status:503;
 const codes={400:'DRIVER_REQUEST_INVALID',401:'ADMIN_SESSION_REQUIRED',403:'SUPERADMIN_REQUIRED',404:'DRIVER_REQUEST_NOT_AVAILABLE',409:'DRIVER_REQUEST_NOT_AVAILABLE',503:'DRIVER_REQUEST_UNAVAILABLE'};
 const messages={400:'Invalid driver request input.',401:'Admin sign-in required.',403:'Super Admin access is required.',404:'Driver request is unavailable.',409:'This request or nominee is no longer eligible. Refresh before retrying.',503:'Driver requests temporarily unavailable.'};
 return res.status(status).json({success:false,code:codes[status],message:messages[status]});
}

// Legacy Admin needs the request DTO, but not precise locations, child details,
// payment records, authentication data, or the raw booking. Restrict contact
// data to the Super Admin and only individual, active, matching parent accounts.
export function mountAdminDriverRequests(app,pool,{sessions,clock=()=>new Date(),testOnly,productionEnabled}={}){
 if((testOnly===true)===(productionEnabled===true)||typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('Explicit Admin driver-request mode required');

 app.get('/api/driver-request',async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  let c;
  try{
   if(Object.keys(req.query).length)throw fail(400,'DRIVER_REQUEST_INVALID');
   const token=bearer(req);
   c=await pool.connect();
   await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
   const actor=await sessions.verifyAccess(token,{kind:'admin'},c);
   if(!validId(actor?._id)||actor.role!=='superadmin')throw fail(403,'SUPERADMIN_REQUIRED');
   const {rows}=await c.query(`SELECT dr."_id",dr."createdAt",dr.status,dr."matchingStatus",dr."requestType",
      dr."requestedDriverId",dr."assignedDriverId",
      p.name,p.email,p.phone,
      b."driverChoice" AS "driverChoice"
     FROM asan_app.driverrequests dr
     JOIN asan_app.parents p ON p."_id"=dr."parentId"
       AND p."isActive"=true AND p."deletedAt" IS NULL
       AND p."accountSource"='individual' AND p."instituteId" IS NULL
     LEFT JOIN asan_app.bookings b ON b."_id"=dr."bookingId" AND b."parentId"=dr."parentId" AND b."driverRequestId"=dr."_id"
     WHERE (dr."bookingId" IS NULL OR b."_id" IS NOT NULL)
     ORDER BY dr."createdAt" DESC NULLS LAST,dr."_id" DESC LIMIT $1`,[cap+1]);
   await c.query('COMMIT');
   const data=rows.slice(0,cap).map(r=>({
     _id:r._id,createdAt:r.createdAt,status:r.status,matchingStatus:r.matchingStatus,requestType:r.requestType,
     requestedDriverId:r.requestedDriverId,assignedDriverId:r.assignedDriverId,
     rejectedDriverIds:r.rejectedDriverIds??[],delayedDriverIds:r.delayedDriverIds??[],
     parentId:{name:r.name,email:r.email,phone:r.phone},
     ...(r.driverChoice?{booking:{driverChoice:r.driverChoice}}:{}),
     assignmentAvailable:false
   }));
   return res.json({success:true,data,hasMore:rows.length>cap});
  }catch(e){await c?.query('ROLLBACK').catch(()=>{});return replyError(res,e);}
  finally{c?.release();}
 });
 // Legacy Admin cannot prove a receiving Captain supports admin-issued generations.
 // Do not issue an offer here. Keep the separately reviewed v1 dispatch intact.
 app.put('/api/driver-request/:id/assign',async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  try{
   const token=bearer(req),id=req.params.id,b=req.body;
   if(!validId(id)||Object.keys(req.query).length||!b||Array.isArray(b)||Object.getPrototypeOf(b)!==Object.prototype||
      Object.keys(b).some(k=>!['driverId','previousGeneration'].includes(k))||!isSchoolNomineeRef(b.driverId)||
      (Object.hasOwn(b,'previousGeneration')&&(!Number.isInteger(b.previousGeneration)||b.previousGeneration<1||b.previousGeneration>2)))
     throw fail(400,'DRIVER_REQUEST_INVALID');
   const c=await pool.connect();
   try{
    await c.query('BEGIN');
    const actor=await sessions.verifyAccess(token,{kind:'admin'},c);
    if(!validId(actor?._id)||actor.role!=='superadmin')throw fail(403,'SUPERADMIN_REQUIRED');
    await c.query('COMMIT');
   }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
   return res.status(409).json({success:false,code:'DRIVER_REQUEST_APP_UPDATE_REQUIRED',message:'This assignment needs the updated generation-aware Admin and Captain workflow. No driver offer was sent.'});
  }catch(e){return replyError(res,e);}
 });
}
