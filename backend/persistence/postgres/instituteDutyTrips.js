import {queueCaptainNotice} from './captainNotices.js';
import express from 'express';
import multer from 'multer';
import {randomBytes} from 'node:crypto';
import {effectivePickupMode} from '../../institute/pickupPolicy.js';
import {queueParentTripNotice} from './parentTripNotices.js';

const ID=/^[a-f0-9]{24}$/,types=new Set(['morning','afternoon']),maxRoster=200;
const fail=(message,status=409,code='INSTITUTE_DUTY_HOLD')=>Object.assign(new Error(message),{status,code});
const id=()=>randomBytes(12).toString('hex');
const day=date=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
const hour=date=>Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',hourCycle:'h23'}).format(date));
const dto=trip=>Object.fromEntries(['_id','instituteId','instituteRouteName','instituteDriverName','instituteVehicleNumber','driverId','parent','child','tripType','status','pickupStatus','pickupTime','dropStatus','dropTime','students','totalStudents','childName','route','routeDistanceKm','startTime','endTime','duration','createdAt','updatedAt','tracking_run_id'].map(k=>[k,['duration','totalStudents','routeDistanceKm'].includes(k)&&trip[k]!==null?Number(trip[k]):trip[k]]));
const validPhoto=(photo,run,date)=>photo&&photo.uploadStatus==='uploaded'&&photo.verified===true&&typeof photo.imageUrl==='string'&&/^https:\/\//.test(photo.imageUrl)&&typeof photo.publicId==='string'&&photo.publicId.length>0&&photo.capturedAt&&Number.isFinite(+new Date(photo.capturedAt))&&+new Date(photo.capturedAt)>=+new Date(run.started_at)&&+new Date(photo.capturedAt)<=+date&&photo.uploadedAt&&+new Date(photo.uploadedAt)>=+new Date(photo.capturedAt)&&+new Date(photo.uploadedAt)<=+date;

// Duty lifecycle and owner confirmation of previously stored photo evidence.
export function createPostgresInstituteDutyTrips(pool,{sessions,authenticate=sessions?.verifyAccess,clock=()=>new Date(),maxRunAgeMs=10800000,photoStorage,productionRouteLock=false}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function'||typeof authenticate!=='function'||typeof clock!=='function')throw TypeError('An owned SQL pool, current Captain verifier and clock are required');
 if(!Number.isSafeInteger(maxRunAgeMs)||maxRunAgeMs<1||maxRunAgeMs>10800000)throw TypeError('Invalid Institute duty lifetime');
 const now=()=>{const value=new Date(clock());if(!Number.isFinite(+value))throw TypeError('Invalid Institute duty time');return value;};
 async function transaction(work){const c=await pool.connect();try{await c.query('BEGIN');const result=await work(c);await c.query('COMMIT');return result;}catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}}
 async function scope(token,body,work){
  const first=await authenticate(token,{kind:'driver'},pool);
  if(first.accountSource!=='institute'||!ID.test(first.instituteId??''))throw fail('Institute Captain access required.',403,'INSTITUTE_DUTY_SCOPE');
  return transaction(async c=>{
   // Enrollment uses this lock before editing children/driver/route assignments.
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[first.instituteId+':enrollment']);
   await c.query('SELECT "_id" FROM asan_app.drivers WHERE "_id"=$1 FOR UPDATE',[first._id]);
   const actor=await authenticate(token,{kind:'driver'},c);
   if(actor._id!==first._id||actor.accountSource!=='institute'||actor.instituteId!==first.instituteId||actor.status!=='approved')throw fail('Approved current Institute Captain access required.',403,'INSTITUTE_DUTY_SCOPE');
   if(body?.driverId!==undefined&&body.driverId!==actor.driverId)throw fail('Driver identity does not match the current session.',403,'INSTITUTE_DUTY_OWNER');
   if(body&&Object.keys(body).some(k=>!['driverId','tripType','routeId','runId'].includes(k)))throw fail('Unsupported duty operation. Physical attendance and verification require their protected workflows.',400,'INSTITUTE_DUTY_ACTION_HOLD');
   const institute=(await c.query('SELECT * FROM asan_app.institutes WHERE "_id"=$1 FOR SHARE',[actor.instituteId])).rows[0];
   if(!institute||institute.name!==actor.instituteName)throw fail('The Institute membership needs review.',403,'INSTITUTE_DUTY_SCOPE');
   // The production routine acquires the same row locks without granting
   // UPDATE on route data to the runtime role. No fallback on production.
   const routes=productionRouteLock
    ? (await c.query('SELECT * FROM asan_app.lock_institute_duty_routes($1,$2,$3)',[institute._id,actor._id,actor.driverId])).rows
    : (await c.query(`SELECT * FROM asan_app.institute_records WHERE module='Routes' AND "instituteName"=$1 AND ("routeDriverId"=$2 OR data->>'Assigned driver ID'=$2) ORDER BY "_id" LIMIT 2 FOR SHARE`,[institute.name,actor.driverId])).rows;
   if(routes.length!==1)throw fail('Assign exactly one stable enrolled route before starting duty.');
   const route=routes[0],driverId=route.routeDriverId,visibleDriverId=route.data?.['Assigned driver ID'];
   if(!route.id||route.id.length>128||driverId!==actor.driverId||visibleDriverId!==actor.driverId||!route.data?.['Route name']||(body?.routeId!==undefined&&body.routeId!==route.id))throw fail('The stable route/driver assignment needs review.');
   const revision=Number(route.assignmentRevision);if(!Number.isSafeInteger(revision)||revision<0)throw fail('The route revision needs review.');
   if(route.data['Assigned vehicle']&&route.data['Assigned vehicle']!==actor.vehicleNumber)throw fail('The route vehicle assignment needs review.');
   return work(c,{actor,institute,route,revision});
  });
 }
 async function roster(c,{actor,institute,route},date){
  const candidates=(await c.query(`SELECT "_id","parentId" FROM asan_app.children WHERE "driverId"=$1 AND "instituteId"=$2 AND "accountSource"='institute' AND "isActive"=true AND "deletedAt" IS NULL ORDER BY "_id" LIMIT $3`,[actor.driverId,institute._id,maxRoster+1])).rows;
  if(!candidates.length||candidates.length>maxRoster)throw fail('The assigned student roster needs review.');
  const parentIds=[...new Set(candidates.map(row=>row.parentId))].sort();
  const parents=(await c.query(`SELECT "_id" FROM asan_app.parents WHERE "_id"=ANY($1::text[]) AND "instituteId"=$2 AND "accountSource"='institute' AND "isActive"=true AND "deletedAt" IS NULL ORDER BY "_id" FOR SHARE`,[parentIds,institute._id])).rows;
  if(parents.length!==parentIds.length)throw fail('An assigned student has no active Parent in this Institute.');
  const children=(await c.query(`SELECT * FROM asan_app.children WHERE "_id"=ANY($1::text[]) AND "driverId"=$2 AND "instituteId"=$3 AND "accountSource"='institute' AND "isActive"=true AND "deletedAt" IS NULL ORDER BY "_id" FOR UPDATE`,[candidates.map(r=>r._id),actor.driverId,institute._id])).rows;
  if(children.length!==candidates.length||children.some(child=>child.assignedRouteId!==route.id||child.assignedRouteName!==route.data['Route name']||(child.assignedVehicleNumber&&child.assignedVehicleNumber!==actor.vehicleNumber)||!['door_to_door','route_stops'].includes(child.pickupMode)))throw fail('A student route or vehicle assignment needs review.');
  const mode=effectivePickupMode(institute,route);
  for(const child of children){
   if(child.pickupMode!==mode)throw fail('A student pickup policy needs review.');
   if(mode==='route_stops'&&(!child.pickupStopId||!Array.isArray(route.stops)||route.stops.filter(s=>s.id===child.pickupStopId).length!==1))throw fail('A student pickup stop needs review.');
   if(!child.pickupLocation||!child.dropoffLocation)throw fail('A student pickup/dropoff location needs review.');
  }
  // Physical duty is not a payment action. Per-child fee status gates precise
  // Parent tracking separately; an unpaid family never blocks a safe trip end.
  return children;
 }
 const bound=(run,context)=>run.driver_account_id===context.actor._id&&run.driver_id===context.actor.driverId&&run.institute_id===context.institute._id&&run.route_id===context.route.id&&run.route_record_id===context.route._id&&Number(run.route_revision)===context.revision;
 async function runTrips(c,run){return (await c.query('SELECT * FROM asan_app.trips WHERE tracking_run_id=$1 ORDER BY "_id" LIMIT $2 FOR UPDATE',[run.id,maxRoster+1])).rows;}
 function validatedTrips(run,trips,children){
  if(!trips.length||trips.length!==children.length||trips.length>maxRoster)throw fail('The saved duty roster needs review.');
  const ids=children.map(child=>child._id).sort();
  for(const trip of trips){const child=children.find(c=>c._id===trip.child);if(!child||trip.driverId!==run.driver_id||trip.instituteId!==run.institute_id||trip.parent!==child.parentId||trip.tripType!==run.trip_type||trip.tracking_run_id!==run.id||+new Date(trip.startTime)!==+new Date(run.started_at)||!Array.isArray(trip.students)||trip.students.length!==ids.length||[...trip.students].sort().some((id,index)=>id!==ids[index]))throw fail('The saved per-duty trip identity needs review.');}
 }
 const response=(run,trips,message)=>({success:true,message,runId:run.id,data:trips.map(trip=>({...dto(trip),runId:run.id,trackingRunId:run.id})),pickupDropVerification:'requires_protected_physical_workflow'});
 async function start(token,body={}){return scope(token,body,async(c,context)=>{
  if(body.runId!==undefined)throw fail('Duty run identifiers are issued by the server.',400,'INSTITUTE_DUTY_RUN_REQUIRED');
  const date=now(),type=body.tripType;
  if(!types.has(type))throw fail('Choose morning or afternoon duty.',400,'INSTITUTE_DUTY_TYPE');
  const open=(await c.query('SELECT * FROM asan_app.tracking_runs WHERE driver_account_id=$1 AND ended_at IS NULL FOR UPDATE',[context.actor._id])).rows;
  if(open.length){const run=open[0];if(open.length!==1||!bound(run,context)||run.trip_type!==type||day(new Date(run.started_at))!==day(date)||+date-+new Date(run.started_at)>=maxRunAgeMs)throw fail('The previous duty must be reviewed or completed before starting another.');const children=await roster(c,context,date),trips=await runTrips(c,run);validatedTrips(run,trips,children);if(trips.some(t=>t.status!=='in_transit'||t.endTime))throw fail('The current duty state needs review.');return response(run,trips,'Duty is already active.');}
  const localHour=hour(date);if(type==='morning'&&localHour>=12||type==='afternoon'&&(localHour<12||localHour>=18))throw fail(type==='morning'?'Morning trip is no longer available.':'Afternoon trip is not currently available.',400,'INSTITUTE_DUTY_TIME');
  const previous=(await c.query('SELECT id FROM asan_app.tracking_runs WHERE driver_account_id=$1 AND trip_type=$2 AND (started_at AT TIME ZONE \'Asia/Kolkata\')::date=$3::date LIMIT 1',[context.actor._id,type,day(date)])).rows;
  if(previous.length)throw fail('This duty has already been started today.');
  if((await c.query('SELECT "_id" FROM asan_app.trips WHERE "driverId"=$1 AND status=\'in_transit\' LIMIT 1',[context.actor.driverId])).rows.length)throw fail('Existing trip history must be reconciled before a fresh duty starts.');
  const children=await roster(c,context,date),childIds=children.map(c=>c._id);
  const run=(await c.query('INSERT INTO asan_app.tracking_runs(id,driver_account_id,driver_id,institute_id,route_id,route_record_id,route_revision,trip_type,started_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[id(),context.actor._id,context.actor.driverId,context.institute._id,context.route.id,context.route._id,context.revision,type,date])).rows[0];
  for(const child of children){const morning=type==='morning';await c.query(`INSERT INTO asan_app.trips("_id","instituteId","instituteRouteName","instituteDriverName","instituteVehicleNumber","driverId",parent,child,"tripType",status,"pickupStatus","dropStatus",students,"totalStudents","childName",route,"routeDistanceKm","startTime","createdAt","updatedAt",tracking_run_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'in_transit',false,false,$10::jsonb,$11,$12,$13::jsonb,$14,$15,$15,$15,$16)`,[id(),context.institute._id,context.route.data['Route name'],context.actor.name,context.actor.vehicleNumber,context.actor.driverId,child.parentId,child._id,type,JSON.stringify(childIds),children.length,child.name,JSON.stringify({from:morning?child.pickupLocation:child.dropoffLocation,to:morning?child.dropoffLocation:child.pickupLocation}),Number(child.routeDistance)>0?Number(child.routeDistance):null,date,run.id]);}
  await c.query('UPDATE asan_app.children SET status=\'waiting\',"updatedAt"=$2 WHERE "_id"=ANY($1::text[])',[childIds,date]);
  await c.query('UPDATE asan_app.drivers SET "currentStatus"=\'on_trip\',"updatedAt"=$2 WHERE "_id"=$1',[context.actor._id,date]);
  const startedTrips=await runTrips(c,run);
  for(const trip of startedTrips)await queueParentTripNotice(c,{trip,key:type==='morning'?'TRIP_STARTED':'RETURN_TRIP_STARTED',at:date,detail:`${trip.childName}: ${type==='morning'?'Morning ride':'Return ride'} started. Driver: ${trip.instituteDriverName}. View today's ride details.`});
  await queueCaptainNotice(c,{driverRef:context.actor.driverId,key:"CAPTAIN_DUTY_STARTED",sourceId:run.id,at:date,detail:`Your ${type} duty has started. Follow your assigned pickup sequence.`});
  return response(run,startedTrips,'Trip started successfully.');
 });}
 async function end(token,body={}){return scope(token,body,async(c,context)=>{
  if(!ID.test(body.runId??''))throw fail('The exact current duty run is required.',400,'INSTITUTE_DUTY_RUN_REQUIRED');
  const run=(await c.query('SELECT * FROM asan_app.tracking_runs WHERE id=$1 AND driver_account_id=$2 FOR UPDATE',[body.runId,context.actor._id])).rows[0];
  if(!run||!bound(run,context)||(body.tripType!==undefined&&body.tripType!==run.trip_type))throw fail('This duty does not match the current stable assignment.');
  const children=await roster(c,context,now()),trips=await runTrips(c,run);validatedTrips(run,trips,children);
  if(run.ended_at){if(trips.some(t=>t.status!=='completed'||!t.endTime))throw fail('The completed duty state needs review.');return response(run,trips,'Trip already ended.');}
  const date=now();
  for(const trip of trips){if(trip.status!=='in_transit'||trip.endTime||!trip.pickupStatus||!trip.dropStatus||!trip.pickupTime||!trip.dropTime||+new Date(trip.pickupTime)<+new Date(run.started_at)||+new Date(trip.dropTime)<+new Date(trip.pickupTime)||+new Date(trip.dropTime)>+date||!validPhoto(run.trip_type==='morning'?trip.morningDrop:trip.afternoonPickup,run,date))throw fail('Pickup, drop-off and protected photo verification must be completed before ending this duty.',409,'INSTITUTE_DUTY_VERIFICATION_HOLD');}
  const duration=Math.max(1,Math.round((+date-+new Date(run.started_at))/60000));
  await c.query('UPDATE asan_app.trips SET status=\'completed\',"endTime"=$2,duration=$3,"updatedAt"=$2 WHERE tracking_run_id=$1',[run.id,date,duration]);
  await c.query('UPDATE asan_app.tracking_runs SET ended_at=$2 WHERE id=$1 AND ended_at IS NULL',[run.id,date]);
  await c.query('UPDATE asan_app.children SET status=\'waiting\',"updatedAt"=$2 WHERE "_id"=ANY($1::text[])',[children.map(c=>c._id),date]);
  await c.query('UPDATE asan_app.drivers SET "currentStatus"=\'idle\',"updatedAt"=$2 WHERE "_id"=$1',[context.actor._id,date]);
  // A recently delivered drop-off already communicates completion; avoid a second alert at the same moment.
  for(const trip of trips)if(+date-+new Date(trip.dropTime)>=5*60*1000)await queueParentTripNotice(c,{trip,key:'TRIP_COMPLETED',at:date,detail:`${trip.childName}: the scheduled ride has been completed.`});
  await queueCaptainNotice(c,{driverRef:context.actor.driverId,key:"CAPTAIN_DUTY_COMPLETED",sourceId:run.id,at:date,detail:`Your ${run.trip_type} duty has been completed. Check your trip summary.`});
  return response({...run,ended_at:date},await runTrips(c,run),'Trip ended successfully.');
 });}
 async function current(token){return scope(token,{},async(c,context)=>{const rows=(await c.query('SELECT * FROM asan_app.tracking_runs WHERE driver_account_id=$1 AND ended_at IS NULL FOR UPDATE',[context.actor._id])).rows;if(rows.length!==1||!bound(rows[0],context)||+now()-+new Date(rows[0].started_at)>=maxRunAgeMs)throw fail('No current eligible duty is available.',404,'INSTITUTE_DUTY_NOT_ACTIVE');const children=await roster(c,context,now()),trips=await runTrips(c,rows[0]);validatedTrips(rows[0],trips,children);return response(rows[0],trips,'Current duty.');});}
 async function attendance(token,tripId,action){
  if(!ID.test(tripId??'')||!['pickup','drop'].includes(action))throw fail('Invalid attendance action.',400);
  return scope(token,{},async(c,context)=>{
   const date=now();
   const run=(await c.query(`SELECT r.* FROM asan_app.tracking_runs r
    JOIN asan_app.trips t ON t.tracking_run_id=r.id
    WHERE t."_id"=$1 AND r.driver_account_id=$2 AND r.ended_at IS NULL FOR UPDATE OF r`,
    [tripId,context.actor._id])).rows[0];
   if(!run||!bound(run,context)||+date-+new Date(run.started_at)>=maxRunAgeMs)throw fail('Current trip not found.',404);
   const children=await roster(c,context,date),trips=await runTrips(c,run);
   validatedTrips(run,trips,children);
   const trip=trips.find(row=>row._id===tripId), child=children.find(row=>row._id===trip?.child);
   if(!trip||!child||trip.status!=='in_transit'||trip.endTime)throw fail('Current trip not found.',404);
   const pickup=action==='pickup';
   const statusField=pickup?'pickupStatus':'dropStatus', timeField=pickup?'pickupTime':'dropTime';
   if(trip[statusField])return {success:true,data:dto(trip)};
   if(child.status!==(pickup?'waiting':'onboard')||(!pickup&&(!trip.pickupStatus||!trip.pickupTime)))throw fail('Student attendance is out of sequence.');
   const photo=pickup&&run.trip_type==='afternoon'?trip.afternoonPickup:!pickup&&run.trip_type==='morning'?trip.morningDrop:null;
   if((pickup&&run.trip_type==='afternoon'||!pickup&&run.trip_type==='morning')&&!validPhoto({...photo,verified:true},run,date))throw fail('Upload a current verification photo first.');
   const updated=(await c.query(`UPDATE asan_app.trips SET "${statusField}"=true,"${timeField}"=$2,"updatedAt"=$2 WHERE "_id"=$1 RETURNING *`,[tripId,date])).rows[0];
   await c.query('UPDATE asan_app.children SET status=$2,"updatedAt"=$3 WHERE "_id"=$1',[child._id,pickup?'onboard':'dropped',date]);
   const key=pickup?(run.trip_type==='morning'?'CHILD_PICKED_UP':'PICKED_UP_FROM_SCHOOL'):(run.trip_type==='morning'?'DROPPED_AT_SCHOOL':'DROPPED_AT_HOME');
   await queueParentTripNotice(c,{trip:updated,key,at:date,detail:`${child.name}: ${pickup?'Pickup':'Drop-off'} confirmed at ${date.toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:true})}.`});
   await queueCaptainNotice(c,{driverRef:context.actor.driverId,key:pickup?"CAPTAIN_PICKUP_CONFIRMED":"CAPTAIN_DROPOFF_CONFIRMED",sourceId:tripId,at:date});
   return {success:true,data:dto(updated)};
  });
 }
 async function verifyPhoto(token,tripId,type,{view=false}={}){
  if(!ID.test(tripId??'')||!types.has(type))throw fail('Invalid trip.',400);
  return transaction(async c=>{
   const parent=await authenticate(token,{kind:'parent'},c);
   const run=(await c.query(`SELECT r.* FROM asan_app.tracking_runs r
    JOIN asan_app.trips t ON t.tracking_run_id=r.id
    WHERE t."_id"=$1 AND t.parent=$2 AND r.institute_id=$3
    AND r.trip_type=$4 AND ($5 OR r.ended_at IS NULL) FOR UPDATE OF r`,[tripId,parent._id,parent.instituteId,type,view])).rows[0];
   if(!run)throw fail('Current trip not found.',404);
   const trip=(await c.query(`SELECT t.* FROM asan_app.trips t
    JOIN asan_app.children ch ON ch."_id"=t.child AND ch."parentId"=t.parent
    WHERE t."_id"=$1 AND t.tracking_run_id=$2 AND t.parent=$3
      AND t."instituteId"=$4 AND t."driverId"=$5 AND t."tripType"=$6
      AND (t.status='in_transit' OR ($7 AND t.status='completed'))
      AND ch."isActive" AND ch."deletedAt" IS NULL
      AND ch."instituteId"=$4 FOR UPDATE OF t`,[tripId,run.id,parent._id,run.institute_id,run.driver_id,type,view])).rows[0];
   if(!trip)throw fail('Current trip not found.',404);
   const field=type==='morning'?'morningDrop':'afternoonPickup';
   const photo=trip[field],date=now();
   const evidenceEnd=view&&run.ended_at?new Date(run.ended_at):date;
   if((!run.ended_at&&+date-+new Date(run.started_at)>=maxRunAgeMs)||
      !validPhoto({...photo,verified:true},run,evidenceEnd))throw fail('An uploaded photo is required.');
   if(view){
    if(typeof photoStorage?.read!=='function')throw fail('Protected photo storage is unavailable.',503);
    const url=await photoStorage.read({tripId,runId:run.id,type,publicId:photo.publicId});
    if(typeof url!=='string'||!/^https:\/\//.test(url))throw fail('Protected photo storage is unavailable.',503);
    return {success:true,url};
   }
   if(photo.verified!==true){
    const verified={...photo,verified:true,verifiedAt:date.toISOString()};
    await c.query(`UPDATE asan_app.trips SET "${field}"=$2::jsonb,"updatedAt"=$3 WHERE "_id"=$1`,[tripId,JSON.stringify(verified),date]);
    await queueParentTripNotice(c,{trip,key:type==='morning'?'MORNING_DROP_VERIFIED':'AFTERNOON_PICKUP_VERIFIED',at:date,detail:`${trip.childName}: ${type==='morning'?'Arrival':'Pickup'} confirmation verified.`});
   }
   return {success:true,data:dto(trip),message:'Photo verified.'};
  });
 }
 async function uploadPhoto(token,tripId,type,file){
  if(!ID.test(tripId??'')||!types.has(type)||!Buffer.isBuffer(file?.buffer)||file.buffer.length<1||
    file.buffer.length>5*1024*1024||!['image/jpeg','image/png','image/webp'].includes(file.mimetype))throw fail('A supported photo is required.',400);
  if(typeof photoStorage?.upload!=='function'||typeof photoStorage?.remove!=='function')throw fail('Protected photo storage is unavailable.',503);
  let receipt, persistenceAttempted=false;
  try{
   return await scope(token,{},async(c,context)=>{
    const capturedAt=now();
    const run=(await c.query(`SELECT r.* FROM asan_app.tracking_runs r
     JOIN asan_app.trips t ON t.tracking_run_id=r.id
     WHERE t."_id"=$1 AND r.driver_account_id=$2 AND r.trip_type=$3 AND r.ended_at IS NULL FOR UPDATE OF r`,
     [tripId,context.actor._id,type])).rows[0];
    if(!run||!bound(run,context)||+capturedAt-+new Date(run.started_at)>=maxRunAgeMs)throw fail('Current trip not found.',404);
    const children=await roster(c,context,capturedAt),trips=await runTrips(c,run);
    validatedTrips(run,trips,children);
    const trip=trips.find(row=>row._id===tripId);
    const field=type==='morning'?'morningDrop':'afternoonPickup';
    if(!trip||trip.status!=='in_transit'||trip.endTime||trip[field]?.publicId||
      (type==='morning'?(!trip.pickupStatus||trip.dropStatus):trip.pickupStatus))throw fail('Photo is out of sequence or already stored.');
    receipt=await photoStorage.upload({tripId,runId:run.id,type,buffer:file.buffer,mimeType:file.mimetype,signal:AbortSignal.timeout(10000)});
    const uploadedAt=now();
    const photo={imageUrl:receipt?.imageUrl,publicId:receipt?.publicId,uploadStatus:'uploaded',verified:false,capturedAt,uploadedAt};
    if(receipt?.private!==true||!validPhoto({...photo,verified:true},run,uploadedAt))throw fail('Protected photo storage did not confirm upload.',503);
    persistenceAttempted=true;
    await c.query(`UPDATE asan_app.trips SET "${field}"=$2::jsonb,"updatedAt"=$3 WHERE "_id"=$1`,[tripId,JSON.stringify(photo),uploadedAt]);
    await queueParentTripNotice(c,{trip,key:type==='morning'?'MORNING_DROP_PHOTO_UPLOADED':'AFTERNOON_PICKUP_PHOTO_UPLOADED',at:uploadedAt,detail:`${trip.childName}: ${type==='morning'?'Arrival':'Pickup'} confirmation is ready for your review.`});
    return {success:true,data:dto(trip),message:'Photo uploaded.'};
   });
  }catch(error){
   if(receipt?.publicId&&!persistenceAttempted)await photoStorage.remove(receipt).catch(()=>{});
   throw error;
  }
 }
 const router=express.Router(),bearer=req=>{const match=/^Bearer ([^\s]+)$/.exec(req.get('Authorization')??'');if(!match||match[1].length>8192)throw fail('Captain sign-in required.',401,'SESSION_INVALID');return match[1];};
 const handle=fn=>async(req,res)=>{res.set('Cache-Control','private, no-store');try{res.json(await fn(bearer(req),req.body));}catch(error){const status=[400,401,403,404,409,429].includes(error.status)?error.status:503;res.status(status).json({success:false,code:error.code??'INSTITUTE_DUTY_UNAVAILABLE',message:status===503?'Institute duty is temporarily unavailable.':error.message});}};
 router.post('/start',handle(start));router.post('/end',handle(end));
 router.post('/pickup/:tripId',(req,res)=>handle(token=>attendance(token,req.params.tripId,'pickup'))(req,res));
 router.post('/drop/:tripId',(req,res)=>handle(token=>attendance(token,req.params.tripId,'drop'))(req,res));
 router.patch('/verify/morning-drop/:tripId',(req,res)=>handle(token=>verifyPhoto(token,req.params.tripId,'morning'))(req,res));
 router.patch('/verify/afternoon-pickup/:tripId',(req,res)=>handle(token=>verifyPhoto(token,req.params.tripId,'afternoon'))(req,res));
 router.get('/photo/morning-drop/:tripId',(req,res)=>handle(token=>verifyPhoto(token,req.params.tripId,'morning',{view:true}))(req,res));
 router.get('/photo/afternoon-pickup/:tripId',(req,res)=>handle(token=>verifyPhoto(token,req.params.tripId,'afternoon',{view:true}))(req,res));
 const parsePhoto=multer({storage:multer.memoryStorage(),limits:{files:1,fileSize:5*1024*1024,fields:0,parts:2}}).single('photo');
 const upload=type=>async(req,res)=>{
  try{await authenticate(bearer(req),{kind:'driver'},pool);}
  catch{return res.status(401).json({success:false,message:'Captain sign-in required.'});}
  parsePhoto(req,res,error=>{
   if(error)return res.status(400).json({success:false,message:'Upload one supported photo.'});
   return handle(token=>uploadPhoto(token,req.params.tripId,type,req.file))(req,res);
  });
 };
 router.post('/morning-drop-photo/:tripId',upload('morning'));
 router.post('/afternoon-pickup-photo/:tripId',upload('afternoon'));
 return Object.freeze({router,start,end,current,attendance,verifyPhoto,uploadPhoto});
}
