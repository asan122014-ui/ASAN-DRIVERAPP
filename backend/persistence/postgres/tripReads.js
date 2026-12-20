import express from 'express';
import jwt from 'jsonwebtoken';

const problem=(message,status=400,code='TRIP_READ_INVALID')=>Object.assign(new Error(message),{status,code});
const oid=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
const number=value=>value!==null&&value!==undefined&&Number.isFinite(Number(value))?Number(value):null;
const label=value=>typeof value==='string'?value.slice(0,512):'';
const columns=`t.tracking_run_id,t."_id",t."driverId",t.parent,t.child,t."tripType",t.status,t."pickupStatus",t."pickupTime",t."dropStatus",t."dropTime",t."childName",t.route,t."routeDistanceKm",t.amount,t."paymentReceived",t."paymentMethod",t."paymentReceivedAt",t."startTime",t."endTime",t.duration,t."createdAt",t."updatedAt",t."instituteId",t."instituteRouteName",c.name AS child_name,c.status AS child_status,c.school AS child_school,c.grade AS child_grade,p.name AS parent_name,d.name AS driver_name,d."vehicleNumber" AS driver_vehicle,d."vehicleType" AS driver_vehicle_type`;
const joins=` JOIN asan_app.children c ON c."_id"=t.child AND c."parentId"=t.parent JOIN asan_app.parents p ON p."_id"=t.parent LEFT JOIN asan_app.drivers d ON d."driverId"=t."driverId" AND d."instituteId" IS NOT DISTINCT FROM t."instituteId"`;
function dto(row){return {_id:row._id,id:row._id,trackingRunId:row.tracking_run_id,driverId:row.driverId,parent:{_id:row.parent,name:label(row.parent_name)},child:{_id:row.child,name:label(row.child_name),status:row.child_status,school:label(row.child_school),grade:label(row.child_grade)},tripType:row.tripType,status:row.status,pickupStatus:row.pickupStatus===true,pickupTime:row.pickupTime,dropStatus:row.dropStatus===true,dropTime:row.dropTime,childName:label(row.child_name),route:{from:label(row.route?.from),to:label(row.route?.to)},routeDistanceKm:number(row.routeDistanceKm),amount:number(row.amount),paymentReceived:row.paymentReceived===true,paymentMethod:row.paymentMethod,paymentReceivedAt:row.paymentReceivedAt,startTime:row.startTime,endTime:row.endTime,duration:number(row.duration),createdAt:row.createdAt,updatedAt:row.updatedAt,instituteId:row.instituteId,instituteRouteName:label(row.instituteRouteName),driver:row.driver_name?{driverId:row.driverId,name:label(row.driver_name),vehicleNumber:label(row.driver_vehicle),vehicleType:row.driver_vehicle_type}:null};}
const rosterColumns=',c.location AS pickup_point,c."dropLocationCoords" AS drop_point,c."pickupLocation" AS pickup_label,c."dropoffLocation" AS drop_label,c."pickupTime" AS planned_pickup,c."dropoffTime" AS planned_drop,c."eveningPickup" AS evening_pickup,c."eveningDrop" AS evening_drop';
function point(raw){
 const [lat,lng]=raw?.type==='Point'&&Array.isArray(raw.coordinates)?[raw.coordinates[1],raw.coordinates[0]]:[raw?.lat,raw?.lng];
 return typeof lat==='number'&&Math.abs(lat)<=90&&typeof lng==='number'&&Math.abs(lng)<=180?{lat,lng}:null;
}
function rosterDto(row){
 const evening=row.tripType==='afternoon';
 return {_id:row.child,tripId:row._id,name:label(row.child_name),status:row.child_status,runId:row.tracking_run_id,
  tripType:row.tripType,startTime:row.startTime,location:point(row.pickup_point),dropLocationCoords:point(row.drop_point),
  pickupLocation:label(row.pickup_label),dropoffLocation:label(row.drop_label),
  pickupTime:label(evening?row.evening_pickup:row.planned_pickup),dropoffTime:label(evening?row.evening_drop:row.planned_drop),
  actualPickupTime:row.pickupTime,actualDropTime:row.dropTime};
}
function dayBounds(input){
 const value=input instanceof Date?new Date(+input+330*60000).toISOString().slice(0,10):input;
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||Number(value.slice(0,4))<100)throw problem('Invalid date. Use YYYY-MM-DD.');
 const check=new Date(value+'T00:00:00.000Z');if(!Number.isFinite(+check)||check.toISOString().slice(0,10)!==value)throw problem('Invalid date.');
 const start=new Date(+check-330*60000);return {start,end:new Date(+start+86400000)};
}

/** SQL-only read router, mounted at /api/trip before legacy handlers. */
export function createTripReadsRouter(pool,{authenticate,clock=()=>new Date()}={}){
 if(typeof pool?.connect!=='function'||typeof pool?.query!=='function'||typeof authenticate!=='function')throw new TypeError('An SQL pool and current-session authenticator are required');
 const router=express.Router();
 const token=req=>{const match=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')??'');if(!match||match[1].length>8192)throw problem('Authentication required.',401,'SESSION_INVALID');return match[1];};
 const now=()=>{const d=new Date(clock());if(!Number.isFinite(+d))throw TypeError('Invalid trip clock');return d;};
 const kindFor=req=>{let hint;try{hint=jwt.decode(token(req));}catch{}if(!['parent','driver','admin'].includes(hint?.tokenType))throw problem('Authentication required.',401,'SESSION_INVALID');return hint.tokenType;};
 async function read(req,kind,work){const client=await pool.connect();try{await client.query('BEGIN');const actor=await authenticate(token(req),{kind},client);if(kind!=='admin'&&(!['individual','institute'].includes(actor.accountSource)||actor.accountSource==='individual'&&actor.instituteId||actor.accountSource==='institute'&&!oid(String(actor.instituteId??''))))throw problem('Account membership needs review.',403,'TRIP_TENANT_INVALID');const result=await work(client,actor);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 const handler=work=>async(req,res)=>{res.set('Cache-Control','private, no-store');try{res.json(await work(req));}catch(error){const status=[400,401,403,404,409,503].includes(error?.status)?error.status:503;res.status(status).json({success:false,code:status===503?'TRIP_READ_UNAVAILABLE':error.code??'TRIP_READ_INVALID',message:status===503?'Trip history temporarily unavailable.':error.message});}};
 function scope(actor,kind,values){
  if(kind==='admin')return 'true';
  values.push(kind==='parent'?String(actor.id??actor._id):actor.driverId);const own=kind==='parent'?`t.parent=$${values.length}`:`t."driverId"=$${values.length}`;
  if(actor.accountSource==='individual')return `${own} AND t."instituteId" IS NULL AND c."instituteId" IS NULL AND c."accountSource"='individual' AND p."instituteId" IS NULL AND p."accountSource"='individual'`;
  values.push(String(actor.instituteId));return `${own} AND t."instituteId"=$${values.length} AND c."instituteId"=$${values.length} AND c."accountSource"='institute' AND p."instituteId"=$${values.length} AND p."accountSource"='institute'`;
 }
 function ownDriver(req,actor){const requested=typeof req.params.driverId==='string'?req.params.driverId.trim().toUpperCase():'';if(!requested||requested!==actor.driverId)throw problem('You cannot access another Driver\'s trips.',403);}
 function page(query){
  const limit=query.limit===undefined?50:Number(query.limit);if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw problem('Invalid page size.');
  let cursor;if(query.cursor!==undefined){if(typeof query.cursor!=='string'||query.cursor.length>512)throw problem('Invalid cursor.');try{cursor=JSON.parse(Buffer.from(query.cursor,'base64url').toString('utf8'));}catch{throw problem('Invalid cursor.');}if(!Array.isArray(cursor)||cursor.length!==2||!oid(cursor[1])||typeof cursor[0]!=='string'||!Number.isFinite(+new Date(cursor[0])))throw problem('Invalid cursor.');}
  return {limit,cursor};
 }
 async function list(req,kind,{active=false,details=false}={}){return read(req,kind,async(c,actor)=>{
  if(kind==='driver')ownDriver(req,actor);else if(String(req.params.parentId)!==String(actor.id??actor._id))throw problem('You cannot access another Parent\'s trip history.',403);
  const values=[],where=[scope(actor,kind,values)],{limit,cursor}=page(req.query);
  const roster=active&&kind==='driver'&&req.query.roster==='1';
  if(active){
   if(actor.status!=='approved')throw problem('Driver approval is required.',403);
   const at=now();values.push(String(actor.id??actor._id),actor.driverId,at,new Date(+at-10800000));const base=values.length-3;
   where.push(`t.status='in_transit' AND t."endTime" IS NULL AND c."isActive"=true AND c."deletedAt" IS NULL AND p."isActive"=true AND p."deletedAt" IS NULL AND c."driverId"=$${base+1} AND EXISTS(SELECT 1 FROM asan_app.tracking_runs r WHERE r.id=t.tracking_run_id AND r.driver_account_id=$${base} AND r.driver_id=$${base+1} AND r.institute_id IS NOT DISTINCT FROM t."instituteId" AND r.trip_type=t."tripType" AND r.ended_at IS NULL AND r.started_at<=$${base+2} AND r.started_at>$${base+3} AND t."startTime"=r.started_at AND t."createdAt">=r.started_at AND t."createdAt"<=$${base+2}`+(actor.accountSource==='institute'?` AND c."assignedRouteId"=r.route_id AND EXISTS(SELECT 1 FROM asan_app.institute_records rr WHERE rr."_id"=r.route_record_id AND rr.id=r.route_id AND rr.module='Routes' AND rr."instituteName"=$${values.push(actor.instituteName)} AND rr."routeDriverId"=r.driver_id AND rr."assignmentRevision"=r.route_revision AND EXISTS(SELECT 1 FROM asan_app.institutes ii WHERE ii."_id"=r.institute_id AND ii.name=rr."instituteName"))`:'')+')');
  }
  if(details){const type=String(req.params.tripType??'').trim().toLowerCase();if(!['morning','afternoon'].includes(type))throw problem('Invalid trip type.');const bounds=dayBounds(req.params.date);values.push(type,bounds.start,bounds.end);where.push(`t."tripType"=$${values.length-2} AND t."createdAt">=$${values.length-1} AND t."createdAt"<$${values.length}`);}
  const order=details?'ASC':'DESC',comparator=details?'>':'<';if(cursor){values.push(new Date(cursor[0]),cursor[1]);where.push(`(COALESCE(t."createdAt",'epoch'::timestamptz),t."_id") ${comparator} ($${values.length-1}::timestamptz,$${values.length}::text)`);}
  values.push(limit+1);const rows=(await c.query(`SELECT ${columns}${roster?rosterColumns:''} FROM asan_app.trips t${joins} WHERE ${where.join(' AND ')} ORDER BY COALESCE(t."createdAt",'epoch'::timestamptz) ${order},t."_id" ${order} LIMIT $${values.length}`,values)).rows,hasMore=rows.length>limit;rows.length=Math.min(rows.length,limit);const last=rows.at(-1);
  return {success:true,message:'Success',data:rows.map(roster?rosterDto:dto),pagination:{limit,hasMore,nextCursor:hasMore?Buffer.from(JSON.stringify([last.createdAt??new Date(0),last._id])).toString('base64url'):null}};
 });}
 router.get('/parent/:parentId',handler(req=>{if(!oid(req.params.parentId))throw problem('Invalid Parent ID.');return list(req,'parent');}));
 router.get('/history/:driverId',handler(req=>list(req,'driver')));
 router.get('/active/:driverId',handler(req=>list(req,'driver',{active:true})));
 router.get('/details/:driverId/:tripType/:date',handler(req=>list(req,'driver',{details:true})));
 router.get('/today-status/:driverId',handler(req=>read(req,'driver',async(c,actor)=>{
  ownDriver(req,actor);const {start,end}=dayBounds(now()),values=[],where=scope(actor,'driver',values);values.push(start,end);
  const row=(await c.query(`SELECT count(*) FILTER(WHERE t."tripType"='morning')::int AS morning,count(*) FILTER(WHERE t."tripType"='afternoon')::int AS afternoon,count(*) FILTER(WHERE t."tripType"='morning' AND t.status<>'completed')::int AS morning_open,count(*) FILTER(WHERE t."tripType"='afternoon' AND t.status<>'completed')::int AS afternoon_open FROM asan_app.trips t${joins} WHERE ${where} AND t."createdAt">=$${values.length-1} AND t."createdAt"<$${values.length}`,values)).rows[0];
  return {success:true,message:'Success',data:{morningTrips:Number(row.morning),afternoonTrips:Number(row.afternoon),morningCompleted:Number(row.morning)>0&&Number(row.morning_open)===0,afternoonCompleted:Number(row.afternoon)>0&&Number(row.afternoon_open)===0}};
 })));
 router.get('/progress/:driverId',handler(req=>read(req,'driver',async(c,actor)=>{
  ownDriver(req,actor);if(actor.status!=='approved')throw problem('Driver approval is required.',403);
  const values=[actor.driverId],tenant=actor.accountSource==='institute';if(tenant)values.push(String(actor.instituteId),actor.instituteName);
  const where=tenant?`c."accountSource"='institute' AND c."instituteId"=$2 AND p."accountSource"='institute' AND p."instituteId"=$2 AND EXISTS(SELECT 1 FROM asan_app.institute_records r WHERE r.module='Routes' AND r."instituteName"=$3 AND r.id=c."assignedRouteId" AND r."routeDriverId"=$1 AND EXISTS(SELECT 1 FROM asan_app.institutes ii WHERE ii."_id"=$2 AND ii.name=r."instituteName"))`:`c."accountSource"='individual' AND c."instituteId" IS NULL AND p."accountSource"='individual' AND p."instituteId" IS NULL`;
  const row=(await c.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE c.status='onboard')::int AS picked,count(*) FILTER(WHERE c.status='dropped')::int AS dropped,count(*) FILTER(WHERE c.status='absent')::int AS absent,count(*) FILTER(WHERE c.status IN('waiting','onboard'))::int AS remaining FROM asan_app.children c JOIN asan_app.parents p ON p."_id"=c."parentId" WHERE c."driverId"=$1 AND c."isActive"=true AND c."deletedAt" IS NULL AND p."isActive"=true AND p."deletedAt" IS NULL AND ${where}`,values)).rows[0];
  return {success:true,message:'Success',data:{totalStudents:Number(row.total),pickedStudents:Number(row.picked),droppedStudents:Number(row.dropped),absentStudents:Number(row.absent),remainingStudents:Number(row.remaining)}};
 })));
 router.get('/:tripId',handler(req=>{if(!oid(req.params.tripId))throw problem('Invalid Trip ID.');const kind=kindFor(req);return read(req,kind,async(c,actor)=>{const values=[req.params.tripId],where=scope(actor,kind,values);const rows=(await c.query(`SELECT ${columns} FROM asan_app.trips t${joins} WHERE t."_id"=$1 AND ${where} LIMIT 1`,values)).rows;if(!rows.length)throw problem('Trip not found.',404);return {success:true,message:'Success',data:dto(rows[0])};});}));
 return router;
}
