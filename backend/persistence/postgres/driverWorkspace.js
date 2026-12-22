import express from 'express';
import {createSchoolOfferList} from './schoolOfferList.js';
import {createSchoolOfferAcceptance,createSchoolOfferTerminal,createSchoolNomineeRead,createSchoolOfferDispatch} from './schoolOfferAcceptance.js';
const fail=(status,code)=>Object.assign(new Error(code),{status,code});
const token=req=>{const t=req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/)?.[1];if(!t)throw fail(401,'SESSION_INVALID');return t;};
// Opt-in read/offer bridge. Counts are scoped SQL history, never cached GPS or
// inferred live duty. Acceptance/decline reuse exact finite issuance proofs.
export function createDriverWorkspace(pool,{testOnly,driverAuth,sessions,clock=()=>new Date()}={}){
 if(testOnly!==true||!pool?.connect||!driverAuth?.authenticate||!sessions?.verifyAccess)throw TypeError('Explicit isolated driver workspace required');
 const accept=createSchoolOfferAcceptance(pool,{testOnly:true,driverAuth,clock}),terminal=createSchoolOfferTerminal(pool,{testOnly:true,driverAuth,clock}),nominees=createSchoolNomineeRead(pool,{testOnly:true,sessions}),dispatch=createSchoolOfferDispatch(pool,{testOnly:true,sessions,clock});
 const driver=express.Router(),requests=express.Router();
 const handle=fn=>async(req,res)=>{res.set('Cache-Control','private, no-store');try{res.json({success:true,data:await fn(req)});}catch(e){const status=[400,401,403,404,409,429].includes(e.status)?e.status:503;res.status(status).json({success:false,code:/^[A-Z_]+$/.test(e.code??'')?e.code:'DRIVER_WORKSPACE_UNAVAILABLE',message:status===503?'Driver workspace temporarily unavailable.':e.message});}};
 driver.use(createCaptainDashboardRouter(pool,{driverAuth,clock}));
 const offers=createSchoolOfferList(pool,{testOnly:true,driverAuth,clock,includeDetails:true});
 requests.get('/offers',handle(req=>offers.list(token(req))));
 for(const action of ['accept','decline'])requests.put('/:id/'+action,express.json({limit:'4kb'}),handle(async req=>{
  if(Object.keys(req.body??{}).some(k=>k!=='generation'))throw fail(400,'SCHOOL_OFFER_SCOPE_INVALID');const t=token(req),{row:d}=await driverAuth.authenticate(t);
  const rows=(await pool.query('SELECT generation FROM asan_app.school_offer_issuance WHERE request_id=$1 AND driver_id=$2',[req.params.id,d._id])).rows;if(rows.length!==1)throw fail(409,'SCHOOL_OFFER_NOT_AVAILABLE');
  const generation=req.body?.generation??rows[0].generation;if(generation!==rows[0].generation)throw fail(409,'SCHOOL_OFFER_NOT_AVAILABLE');return action==='accept'?accept.accept(t,req.params.id,generation):terminal.decline(t,req.params.id,generation);
 }));
 requests.get('/:id/eligible-drivers',handle(req=>nominees.list(token(req),req.params.id)));
 requests.put('/:id/dispatch',express.json({limit:'4kb'}),handle(req=>{if(Object.keys(req.body??{}).some(k=>!['driverId','previousGeneration'].includes(k)))throw fail(400,'SCHOOL_OFFER_SCOPE_INVALID');return dispatch.issue(token(req),{requestId:req.params.id,driverRef:req.body?.driverId,previousGeneration:req.body?.previousGeneration});}));
 return {driverRouter:driver,requestRouter:requests};
}

export function createCaptainDashboardRouter(pool,{driverAuth,clock=()=>new Date()}={}){
 if(typeof pool?.connect!=='function'||typeof driverAuth?.authenticate!=='function')throw TypeError('SQL Captain dashboard requires authenticated pool');
 const router=express.Router();
 const handle=fn=>async(req,res)=>{res.set('Cache-Control','private, no-store');try{res.json({success:true,data:await fn(req)});}catch(e){const status=[400,401,403,404,409,429].includes(e?.status)?e.status:503;res.status(status).json({success:false,code:/^[A-Z_]+$/.test(e?.code??'')?e.code:'DRIVER_WORKSPACE_UNAVAILABLE',message:status===503?'Driver dashboard temporarily unavailable.':e.message});}};
 async function snapshot(t,read){const c=await pool.connect();try{await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');const {row:d}=await driverAuth.authenticate(t,c);if(d.status!=='approved'||d.isActive!==true||d.deletedAt)throw fail(403,'DRIVER_WORKSPACE_APPROVAL_REQUIRED');const value=await read(c,d);await c.query('COMMIT');return value;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
 router.get('/dashboard/:driverId',handle(req=>snapshot(token(req),async(c,d)=>{
  if(req.params.driverId!==d.driverId)throw fail(403,'DRIVER_SCOPE_MISMATCH');const date=new Date(clock());if(!Number.isFinite(+date))throw TypeError('Invalid workspace clock');const day=Math.floor((+date+19800000)/86400000)*86400000-19800000;
  const stats=(await c.query(`SELECT
   (SELECT count(*)::int FROM asan_app.trips t JOIN asan_app.children ch ON ch."_id"=t.child AND ch."parentId"=t.parent WHERE t."driverId"=$1 AND ch."accountSource"=$2 AND ch."instituteId" IS NOT DISTINCT FROM $3::text) AS "totalTrips",
   (SELECT count(*)::int FROM asan_app.trips t JOIN asan_app.children ch ON ch."_id"=t.child AND ch."parentId"=t.parent WHERE t."driverId"=$1 AND ch."accountSource"=$2 AND ch."instituteId" IS NOT DISTINCT FROM $3::text AND t."createdAt">=$4 AND t."createdAt"<$5) AS "todayTrips",
   (SELECT count(*)::int FROM asan_app.children ch WHERE ch."driverId"=$1 AND ch."isActive"=true AND ch."deletedAt" IS NULL AND ch."accountSource"=$2 AND ch."instituteId" IS NOT DISTINCT FROM $3::text) AS "studentsAssigned"`,[d.driverId,d.accountSource,d.instituteId??null,new Date(day),new Date(day+86400000)])).rows[0];
  return {driverId:d.driverId,name:d.name,vehicleNumber:d.vehicleNumber,vehicleType:d.vehicleType,vehicleModel:d.vehicleModel??'',profilePhoto:'',rating:d.rating??0,status:d.status,...stats,liveDutyVerified:false};
 })));
 return router;
}
