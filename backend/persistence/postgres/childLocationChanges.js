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
