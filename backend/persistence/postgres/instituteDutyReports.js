import express from 'express';

// Read-only stable-run projection. No providers, maps, proofs, legacy DB, timers
// or listener. Imported unscoped trips never gain a tenant through display names.
const DAY=86400000,OFFSET=330*60000;
const roles=new Set(['Institute Admin','Transport Manager','Accounts/Admin Staff','Viewer']);
const identifier=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
const mongoId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
const fail=(message,status=400,code='INSTITUTE_REPORT_INVALID')=>Object.assign(new Error(message),{status,code});
const iso=value=>value?new Date(value).toISOString():'';
const localTime=value=>value?new Date(+new Date(value)+OFFSET).toISOString().slice(0,16):'';
const localDay=value=>new Date(+value+OFFSET).toISOString().slice(0,10);
const count=value=>{const n=Number(value);if(!Number.isSafeInteger(n)||n<0)throw fail('Trip report needs review.',503,'INSTITUTE_REPORT_DATA_HOLD');return n;};
const dayStart=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw fail('Use calendar dates in YYYY-MM-DD format.');
 const date=new Date(value+'T00:00:00.000Z');
 if(!Number.isFinite(+date)||date.toISOString().slice(0,10)!==value)throw fail('Use a valid calendar date.');
 return +date-OFFSET;
};
function pageLimit(value){
 if(value===undefined)return 50;
 if(!(typeof value==='number'&&Number.isInteger(value)||typeof value==='string'&&/^[1-9]\d{0,2}$/.test(value)))throw fail('Choose a report limit between 1 and 100.');
 const n=Number(value);if(n<1||n>100)throw fail('Choose a report limit between 1 and 100.');return n;
}
function cursor(value){
 if(value===undefined)return null;
 if(typeof value!=='string'||value.length>512||!/^[A-Za-z0-9_-]+$/.test(value))throw fail('Invalid report cursor.');
 try{
  const d=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
  if(d.v!==1||!identifier(d.id)||typeof d.at!=='string'||iso(d.at)!==d.at)throw Error();
  return d;
 }catch{throw fail('Invalid report cursor.');}
}
function rowDto(run){
 const total=count(run.total),picked=count(run.picked),dropped=count(run.dropped),active=count(run.active),finished=count(run.finished),cancelled=count(run.cancelled);
 if(!total||[picked,dropped,active,finished,cancelled].some(n=>n>total))throw fail('Trip report needs review.',503,'INSTITUTE_REPORT_DATA_HOLD');
 const end=run.ended_at?+new Date(run.ended_at):null,start=+new Date(run.started_at);
 if(!Number.isFinite(start)||end!==null&&(!Number.isFinite(end)||end<start))throw fail('Trip timestamps need review.',503,'INSTITUTE_REPORT_DATA_HOLD');
 const status=active&&end===null?'On route':cancelled===total?'Cancelled':finished===total&&end!==null?'Completed':finished===total||end!==null?'Needs review':'Scheduled';
 return {id:'captain-'+run.id,runId:run.id,source:'captain',readOnly:true,created:localDay(new Date(start)),data:{
  'Trip ID':'CAP-'+run.id.slice(-10).toUpperCase(),'Run ID':run.id,Route:run.route_id,'Route ID':run.route_id,
  Driver:run.driver_id,'Driver ASAN ID':run.driver_id,Vehicle:'-','Trip type':run.trip_type,
  'Start time':localTime(run.started_at),'End time':localTime(run.ended_at),Students:total+' students',
  'Pickup status':picked+' / '+total+' picked up','Drop status':dropped+' / '+total+' dropped off',
  'Trip distance':'-','Trip duration':end===null?'In progress':Math.max(0,Math.round((end-start)/60000))+' mins','Trip status':status
 }};
}
export function createInstituteDutyReports(pool,{sessions,clock=()=>new Date()}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function'||typeof clock!=='function')throw TypeError('Owned SQL pool, verified staff sessions and clock are required');
 const now=()=>{const d=new Date(clock());if(!Number.isFinite(+d))throw TypeError('Invalid report clock');return d;};
 async function tx(work){const c=await pool.connect();try{await c.query('BEGIN');const value=await work(c);await c.query('COMMIT');return value;}catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}}
 async function actorScope(c,actor){
  if(!mongoId(String(actor?._id??actor?.id??''))||!mongoId(actor?.instituteId)||actor.sessionVersion==null||!Number.isSafeInteger(Number(actor.sessionVersion)))throw fail('Institute sign-in required.',401,'SESSION_INVALID');
  const row=(await c.query('SELECT u."_id",u.role,u."sessionVersion",u."isActive",u."deletedAt",i."_id" AS "instituteId" FROM asan_app.institute_users u JOIN asan_app.institutes i ON i.name=u."instituteName" AND i.code=u."instituteCode" WHERE u."_id"=$1 FOR SHARE OF u,i',[String(actor._id??actor.id)])).rows[0];
  if(!row||row.isActive!==true||row.deletedAt||!roles.has(row.role)||Number(row.sessionVersion)!==Number(actor.sessionVersion)||row.instituteId!==actor.instituteId)throw fail('Institute membership is unavailable.',403,'INSTITUTE_REPORT_SCOPE');
  return row.instituteId;
 }
 function options(query={},current=false){
  if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(k=>!['limit','cursor','from','through'].includes(k)))throw fail('Invalid report filters.');
  const date=now(),today=localDay(date),limit=pageLimit(query.limit),after=cursor(query.cursor);
  if(current&&(query.from!==undefined||query.through!==undefined||query.cursor!==undefined))throw fail('The current board uses its verified current-day window.');
  const through=current?today:query.through??today,from=current?today:query.from??localDay(new Date(+date-29*DAY));
  const starts=dayStart(from),ends=dayStart(through)+DAY;
  if(ends<=starts||ends-starts>93*DAY)throw fail('Choose a report window of at most 93 days.');
  if(after&&(Date.parse(after.at)<starts||Date.parse(after.at)>=ends))throw fail('Cursor is outside this report window.');
  return {date,from,through,starts:new Date(starts),ends:new Date(ends),limit,after};
 }
 async function project(c,instituteId,query,current=false){
  const o=options(query,current),params=[instituteId,o.starts,o.ends,o.after?.at??null,o.after?.id??null,o.limit+1,o.date];
  const currentScope=current?`
   AND r.ended_at IS NULL
   AND EXISTS(SELECT 1 FROM asan_app.trips live WHERE live.tracking_run_id=r.id AND live."instituteId"=r.institute_id AND live."driverId"=r.driver_id AND live."tripType"=r.trip_type AND live.status='in_transit' AND live."endTime" IS NULL AND live."startTime"=r.started_at)
   AND r.started_at>$7::timestamptz-INTERVAL '3 hours'
   AND EXISTS(SELECT 1 FROM asan_app.drivers d WHERE d."_id"=r.driver_account_id AND d."driverId"=r.driver_id AND d."instituteId"=r.institute_id AND d."accountSource"='institute' AND d."isActive"=true AND d."deletedAt" IS NULL AND d.status='approved')
   AND EXISTS(SELECT 1 FROM asan_app.institute_records route JOIN asan_app.institutes i ON i."_id"=r.institute_id WHERE route."_id"=r.route_record_id AND route.id=r.route_id AND route.module='Routes' AND route."instituteName"=i.name AND route."routeDriverId"=r.driver_id AND route.data->>'Assigned driver ID'=r.driver_id AND route."assignmentRevision"=r.route_revision)`:'';
  const sql=`
   SELECT r.id,r.driver_id,r.route_id,r.route_record_id,r.route_revision,r.trip_type,r.started_at,r.ended_at,
    count(t."_id")::int AS total,count(t."_id") FILTER(WHERE t."pickupStatus"=true)::int AS picked,
    count(t."_id") FILTER(WHERE t."dropStatus"=true)::int AS dropped,
    count(t."_id") FILTER(WHERE t.status='in_transit')::int AS active,
    count(t."_id") FILTER(WHERE t.status IN ('completed','cancelled'))::int AS finished,
    count(t."_id") FILTER(WHERE t.status='cancelled')::int AS cancelled
   FROM asan_app.tracking_runs r
   JOIN asan_app.trips t ON t.tracking_run_id=r.id AND t."instituteId"=r.institute_id AND t."driverId"=r.driver_id AND t."tripType"=r.trip_type
   WHERE r.institute_id=$1 AND r.route_id IS NOT NULL AND r.route_record_id IS NOT NULL AND r.started_at>=$2 AND r.started_at<$3 AND r.started_at<=$7
    AND ($4::timestamptz IS NULL OR (r.started_at,r.id)<($4::timestamptz,$5::text))
    @@CURRENT@@
   GROUP BY r.id,r.driver_id,r.route_id,r.route_record_id,r.route_revision,r.trip_type,r.started_at,r.ended_at
   ORDER BY r.started_at DESC,r.id DESC LIMIT $6`.replace('@@CURRENT@@',currentScope);
  const runs=(await c.query(sql,params)).rows,hasMore=runs.length>o.limit,visible=runs.slice(0,o.limit),last=visible.at(-1);
  return {rows:visible.map(rowDto),pagination:{limit:o.limit,hasMore,nextCursor:hasMore&&last?Buffer.from(JSON.stringify({v:1,at:iso(last.started_at),id:last.id})).toString('base64url'):null},
   coverage:{from:o.from,through:o.through,timeZone:'Asia/Kolkata',policy:'stable-tenant-runs-only',excludesUnattestedLegacy:true},
   currentOnly:current,preciseGpsIncluded:false,privateProofsIncluded:false};
 }
 async function withToken(token,query,current){return tx(async c=>{const actor=await sessions.verifyAccess(token,{kind:'institute'},c);return project(c,await actorScope(c,actor),query,current);});}
 // Internal hooks: actor must come from the verified Institute middleware,
 // never body/URL data. Current role, version and membership are read again.
 async function forActor(actor,query,current){return tx(async c=>project(c,await actorScope(c,actor),query,current));}
 const reports=(token,query={})=>withToken(token,query,false),current=(token,query={})=>withToken(token,query,true);
 const listRowsForActor=async(actor,query={})=>(await forActor(actor,query,false)).rows;
 const currentForActor=(actor,query={})=>forActor(actor,query,true);
 const router=express.Router(),route=currentOnly=>async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  try{
   const token=req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];
   if(!token)throw fail('Institute sign-in required.',401,'SESSION_INVALID');
   const result=await(currentOnly?current:reports)(token,req.query);
   if(currentOnly)return res.json({success:true,data:result});
   res.set('X-ASAN-Has-More',String(result.pagination.hasMore));if(result.pagination.nextCursor)res.set('X-ASAN-Next-Cursor',result.pagination.nextCursor);
   res.set('X-ASAN-Coverage-From',result.coverage.from);res.set('X-ASAN-Coverage-Through',result.coverage.through);res.set('X-ASAN-Report-Policy',result.coverage.policy);
   return res.json(result.rows);
  }catch(error){const status=[400,401,403].includes(error?.status)?error.status:503;return res.status(status).json({success:false,code:status===503?'INSTITUTE_REPORT_UNAVAILABLE':error.code??'INSTITUTE_REPORT_INVALID',message:status===503?'Institute trip reports are temporarily unavailable.':error.message});}
 };
 const readOnly=(_req,res)=>res.status(405).set('Allow','GET, HEAD').set('Cache-Control','private, no-store').json({success:false,code:'INSTITUTE_REPORT_READ_ONLY',message:'Trip reports are read-only.'});
 router.get('/records/Trips',route(false));router.all('/records/Trips',readOnly);router.all('/records/Trips/:id',readOnly);
 router.get('/duty/current',route(true));router.all('/duty/current',readOnly);
 return Object.freeze({router,reports,current,listRowsForActor,currentForActor});
}
export function createInstituteDutyReportsRouter(pool,options){return createInstituteDutyReports(pool,options).router;}
