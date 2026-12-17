import express from 'express';

const objectId=/^[0-9a-f]{24}$/;
const safeDriver=/^[A-Z0-9][A-Z0-9-]{2,99}$/;
const MAX_AGE=15000,FUTURE_SKEW=2000,MIN_SAMPLE_GAP=750;
const fail=(code,status=403,message='Live tracking is unavailable for this trip.')=>Object.assign(new Error(message),{code,status});
const monthAt=date=>{
 const parts=new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',timeZone:'Asia/Kolkata'}).formatToParts(date);
 return parts.find(p=>p.type==='year').value+'-'+parts.find(p=>p.type==='month').value;
};
const iso=date=>new Date(date).toISOString();
const key=value=>typeof value==='string'&&objectId.test(value);
const driverKey=value=>typeof value==='string'&&safeDriver.test(value);
const numeric=(v,low,high)=>typeof v==='number'&&Number.isFinite(v)&&v>=low&&v<=high;
const regularEligibility=`(
  (c."activeBookingId" IS NOT NULL AND EXISTS(
    SELECT 1 FROM asan_app.bookings b JOIN asan_app.bookingpayments bp ON bp."_id"=b."paymentId"
    WHERE b."_id"=c."activeBookingId" AND b."parentId"=p."_id" AND b."assignedDriverId"=r.driver_id
      AND (b."childId"=c."_id" OR b."childIds" ? c."_id") AND b.status='active'
      AND b."serviceStartsAt"<=$2 AND b."serviceEndsAt">$2
      AND bp."bookingId"=b."_id" AND bp."parentId"=p."_id" AND bp.currency='INR'
      AND ((b."paidAt" IS NOT NULL AND b."paidAt"<=$2 AND bp.status='PAID' AND bp."paidAt" IS NOT NULL AND bp."paidAt"<=$2
            AND bp.amount>0 AND nullif(bp."paymentId",'') IS NOT NULL AND bp.provider IN ('razorpay','cashfree'))
        OR (b."couponAppliedAt" IS NOT NULL AND b."couponAppliedAt"<=$2 AND bp.status='WAIVED' AND bp.provider='coupon' AND bp.amount=0))))
  OR (c."activeBookingId" IS NULL AND EXISTS(
    SELECT 1 FROM asan_app.invoices i WHERE i."parentId"=p."_id" AND i."childId"=c."_id" AND i."driverId"=r.driver_id
      AND i."instituteId" IS NULL AND i."billingSource"='distance' AND i.month=$3
      AND i.status='Paid' AND i."paymentStatus"='Success' AND i."paidAt"<=$2 AND i."totalAmount">0))
)`;
const managedFee=`i."parentId"=p."_id" AND i."childId"=c."_id" AND i."driverId"=d."driverId"
  AND i."instituteId"=p."instituteId" AND i."billingSource"='institute_fixed' AND i.month=$3
  AND i.status='Paid' AND i."paymentStatus"='Success' AND i."paidAt"<=$2
  AND i."totalAmount" BETWEEN 1 AND 1000000 AND i."totalAmount"=trunc(i."totalAmount",2)
  AND i."totalAmount"=i."baseAmount" AND i."ratePerKm"=0 AND i."platformCommission"=0`;
const validManagedRoute=`rr.module='Routes' AND rr."instituteName"=ins.name AND rr.id=c."assignedRouteId"
  AND rr."routeDriverId"=d."driverId"
  AND rr.data->>'Assigned driver ID'=d."driverId"`;
const eligibleSql=`
  SELECT r.id AS "runId",r.driver_id AS "driverId",r.trip_type AS "tripType",
         c."_id" AS "childId",p."_id" AS "parentId",r.institute_id AS "instituteId",t."_id" AS "tripId"
  FROM asan_app.tracking_runs r
  JOIN asan_app.drivers d ON d."_id"=r.driver_account_id AND d."driverId"=r.driver_id
  JOIN asan_app.trips t ON t.tracking_run_id=r.id AND t."driverId"=r.driver_id AND t."tripType"=r.trip_type
  JOIN asan_app.children c ON c."_id"=t.child AND c."parentId"=t.parent AND c."driverId"=r.driver_id
  JOIN asan_app.parents p ON p."_id"=t.parent
  LEFT JOIN asan_app.institutes ins ON ins."_id"=r.institute_id
  LEFT JOIN asan_app.institute_records rr ON rr."_id"=r.route_record_id
  WHERE ($1::text IS NULL OR r.id=$1) AND ($4::text IS NULL OR p."_id"=$4)
    AND ($5::text[] IS NULL OR c."_id"=ANY($5)) AND ($6::text IS NULL OR r.driver_id=$6)
    AND r.ended_at IS NULL AND r.started_at<=$2 AND r.started_at>$2::timestamptz-INTERVAL '3 hours'
    AND t.status='in_transit' AND t."endTime" IS NULL AND t."dropStatus" IS NOT TRUE AND t."startTime">=r.started_at AND t."startTime"<=$2
    AND d.status='approved' AND d."isActive"=true AND d."deletedAt" IS NULL
    AND p."isActive"=true AND p."deletedAt" IS NULL AND c."isActive"=true AND c."deletedAt" IS NULL
    AND t."instituteId" IS NOT DISTINCT FROM r.institute_id
    AND c."instituteId" IS NOT DISTINCT FROM r.institute_id AND p."instituteId" IS NOT DISTINCT FROM r.institute_id
    AND d."instituteId" IS NOT DISTINCT FROM r.institute_id
    AND (
      (r.institute_id IS NULL AND c."accountSource"='individual' AND p."accountSource"='individual' AND d."accountSource"='individual' AND ${regularEligibility})
      OR
      (r.institute_id IS NOT NULL AND c."accountSource"='institute' AND p."accountSource"='institute' AND d."accountSource"='institute'
        AND rr.id=r.route_id AND rr."assignmentRevision"=r.route_revision AND ${validManagedRoute}
        AND EXISTS(SELECT 1 FROM asan_app.invoices i WHERE ${managedFee}))
    )
  ORDER BY c."_id",r.id LIMIT $7`;

export function createTrackingLocation(pool,{sessions,clock=Date.now}={}){
 if(typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw new TypeError('Current SQL sessions and PostgreSQL pool required.');
 const time=()=>{
  const now=new Date(clock());
  if(!Number.isFinite(+now))throw new TypeError('Tracking clock unavailable.');
  return now;
 };
 async function tx(work){
  const c=await pool.connect();
  try{await c.query('BEGIN');const result=await work(c);await c.query('COMMIT');return result;}
  catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}
  finally{c.release();}
 }
 function assertScope({childId,runId,driverId},requireRun=true){
  if(!key(childId)||(requireRun&&!key(runId))||(!requireRun&&runId!=null&&!key(runId))||(driverId!=null&&!driverKey(driverId)))throw fail('TRACKING_SCOPE_INVALID',400,'Choose a valid child and trip.');
 }
 const eligible=async(c,{runId=null,childIds=null,parentId=null,driverId=null,now,limit=2})=>
  (await c.query(eligibleSql,[runId,now,monthAt(now),parentId,childIds,driverId,limit])).rows;
 async function parentSession(c,token){
  const actor=await sessions.verifyAccess(token,{kind:'parent'},c);
  if(!key(actor._id)||actor.isActive!==true)throw fail('TRACKING_SCOPE_DENIED');
  return actor;
 }
 async function authorized(c,{token,childId,runId=null,driverId=null,now},includePoint=false){
  const actor=await parentSession(c,token);
  const args={runId,childIds:[childId],parentId:actor._id,driverId,now};
  // A sample and all non-session scope checks share a single SQL snapshot.
  // Parent/session SHARE locks also fence the current credentials during this read.
  const rows=includePoint?(await c.query(
    `WITH authorized AS (${eligibleSql})
      SELECT a.*,l.observed_at_ms,l.received_at,l.latitude,l.longitude,l.accuracy,l.speed,l.heading
      FROM authorized a LEFT JOIN asan_app.tracking_latest l ON l.run_id=a."runId"`,
    [runId,now,monthAt(now),actor._id,[childId],driverId,2])).rows:await eligible(c,args);
  if(rows.length!==1)throw fail('TRACKING_SCOPE_DENIED');
  return rows[0];
 }
 async function canSubscribe(args){
  assertScope(args);const now=time();
  return tx(c=>authorized(c,{...args,now}));
 }
 function getPoint(scope,now,expected){
  if(scope.observed_at_ms==null||scope.received_at==null)return null;
  const observedAtMs=Number(scope.observed_at_ms),receiptTime=+new Date(scope.received_at);
  if(!Number.isSafeInteger(observedAtMs)||observedAtMs>+now+FUTURE_SKEW||observedAtMs<+now-MAX_AGE||
    !Number.isFinite(receiptTime)||receiptTime<+now-MAX_AGE||receiptTime>+now||
    (expected!==undefined&&observedAtMs!==expected))return null;
  return {runId:scope.runId,driverId:scope.driverId,lat:scope.latitude,lng:scope.longitude,
   accuracy:scope.accuracy,speed:scope.speed,heading:scope.heading,eta:'--',observedAtMs,updatedAt:iso(receiptTime)};
 }
 async function pointForParent(args){
  assertScope(args);if(!Number.isSafeInteger(args.observedAtMs))throw fail('TRACKING_OBSERVATION_INVALID',400);
  return tx(async c=>{
   const now=time(),scope=await authorized(c,{...args,now},true);
   const point=getPoint(scope,time(),args.observedAtMs);
   if(!point)throw fail('TRACKING_POINT_NOT_CURRENT',409);
   return point;
  });
 }
 async function snapshotForParent(args){
  assertScope(args,false);
  return tx(async c=>{
   const now=time(),scope=await authorized(c,{...args,now},true);
   const lastLocation=getPoint(scope,time());
   return {driverId:scope.driverId,runId:scope.runId,activeTripType:scope.tripType,
     isOnline:Boolean(lastLocation),currentStatus:lastLocation?'on_trip':'unknown',
     liveLocationAvailable:Boolean(lastLocation),lastLocation,location:null,routeStops:[]};
  });
 }
 async function submitPoint({token,connectionId,runId,observedAtMs,lat,lng,accuracy,speed=null,heading=null}={}){
  if(!key(runId)||typeof connectionId!=='string'||connectionId.length<1||connectionId.length>256||
     !Number.isSafeInteger(observedAtMs)||!numeric(lat,-90,90)||!numeric(lng,-180,180)||
     !numeric(accuracy,0,150)||(speed!==null&&!numeric(speed,0,100))||(heading!==null&&!numeric(heading,0,360)))
   throw fail('TRACKING_OBSERVATION_INVALID',400);
  return tx(async c=>{
   const actor=await sessions.verifyAccess(token,{kind:'driver'},c),now=time();
   if(!key(actor._id)||actor.status!=='approved'||actor.isActive!==true||!driverKey(actor.driverId))
    throw fail('TRACKING_SENDER_DENIED');
   const run=(await c.query(`SELECT * FROM asan_app.tracking_runs WHERE id=$1 AND driver_account_id=$2 AND driver_id=$3
      AND institute_id IS NOT DISTINCT FROM $4::text AND ended_at IS NULL AND started_at<=$5
      AND started_at>$5::timestamptz-INTERVAL '3 hours' FOR UPDATE`,[runId,actor._id,actor.driverId,actor.instituteId??null,now])).rows[0];
   if(!run)throw fail('TRACKING_RUN_UNAVAILABLE');
   const connection=(await c.query(`SELECT 1 FROM asan_app.tracking_connections WHERE connection_id=$1 AND account_id=$2
     AND actor_kind='driver' AND session_id=$3 AND driver_id=$4 AND revoked_at IS NULL AND lease_until>$5
     AND access_expires_at>$5 FOR SHARE`,[connectionId,actor._id,actor.sid,actor.driverId,now])).rows[0];
   if(!connection)throw fail('TRACKING_CONNECTION_EXPIRED');
   if(observedAtMs<+now-MAX_AGE||observedAtMs>+now+FUTURE_SKEW||observedAtMs<+new Date(run.started_at))
    throw fail('TRACKING_OBSERVATION_STALE',409);
   if(!(await eligible(c,{runId,now,limit:1})).length)throw fail('TRACKING_NO_ELIGIBLE_TRIP');
   const saved=await c.query(`INSERT INTO asan_app.tracking_latest
       (run_id,observed_at_ms,received_at,latitude,longitude,accuracy,speed,heading)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (run_id) DO UPDATE SET observed_at_ms=EXCLUDED.observed_at_ms,received_at=EXCLUDED.received_at,
       latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,accuracy=EXCLUDED.accuracy,speed=EXCLUDED.speed,heading=EXCLUDED.heading
     WHERE asan_app.tracking_latest.observed_at_ms<EXCLUDED.observed_at_ms
       AND asan_app.tracking_latest.received_at <= $9 RETURNING run_id`,
    [runId,observedAtMs,now,lat,lng,accuracy,speed,heading===360?0:heading,new Date(+now-MIN_SAMPLE_GAP)]);
   if(!saved.rows.length)throw fail('TRACKING_SAMPLE_REPLAY_OR_RATE',409);
   return Object.freeze({runId,driverId:actor.driverId,observedAtMs});
  });
 }
 async function trackingAccess({client,actor,children,now=time()}){
  const result=new Map();
  if(actor?.accountSource!=='institute'||!actor.instituteId||!key(actor._id)||!Array.isArray(children)||children.length>100)return result;
  const ids=children.map(row=>row._id).filter(key);
  if(!ids.length)return result;
  now=new Date(now);
  const values=[actor._id,now,monthAt(now),ids,actor.instituteId];
  const context=(await client.query(`SELECT c."_id",
      (d."_id" IS NOT NULL AND rr."_id" IS NOT NULL AND (${validManagedRoute}) IS TRUE) AS assigned,
      EXISTS(SELECT 1 FROM asan_app.invoices i WHERE ${managedFee}) AS paid
    FROM asan_app.children c JOIN asan_app.parents p ON p."_id"=c."parentId" JOIN asan_app.institutes ins ON ins."_id"=p."instituteId"
    LEFT JOIN asan_app.drivers d ON d."driverId"=c."driverId" AND d."instituteId"=ins."_id" AND d."accountSource"='institute'
      AND d.status='approved' AND d."isActive"=true AND d."deletedAt" IS NULL
    LEFT JOIN asan_app.institute_records rr ON rr.id=c."assignedRouteId" AND rr.module='Routes' AND rr."instituteName"=ins.name
    WHERE p."_id"=$1 AND p."isActive"=true AND p."deletedAt" IS NULL AND p."accountSource"='institute'
      AND p."instituteId"=$5 AND c."_id"=ANY($4::text[]) AND c."instituteId"=ins."_id" AND c."accountSource"='institute'
      AND c."isActive"=true AND c."deletedAt" IS NULL`,values)).rows;
  const live=await eligible(client,{parentId:actor._id,childIds:ids,now,limit:201});
  for(const item of context){
   const matches=live.filter(scope=>scope.childId===item._id),scope=matches.length===1?matches[0]:null;
   const canTrack=Boolean(item.assigned&&item.paid&&scope);
   result.set(item._id,{paymentConfirmed:Boolean(item.paid),tripStarted:canTrack,canTrack,
    reason:!item.assigned?'assignment_pending':!item.paid?'payment_required':!canTrack?'trip_not_started':'live',
    tripId:canTrack?scope.tripId:null,runId:canTrack?scope.runId:null});
  }
  return result;
 }
 // Explicit, bounded maintenance; no timers. No exact point older than fifteen
 // seconds is ever sent, even if the pruning operation has not run.
 async function pruneLatest({batchSize=100}={}){
  if(!Number.isInteger(batchSize)||batchSize<1||batchSize>1000)throw new TypeError('Invalid tracking prune batch');
  const now=time();
  return tx(async c=>{
   // Prune after the acceptance window plus skew, so removed observations
   // are already too old to be accepted again.
   const rows=await c.query(`DELETE FROM asan_app.tracking_latest WHERE run_id IN (
     SELECT l.run_id FROM asan_app.tracking_latest l JOIN asan_app.tracking_runs r ON r.id=l.run_id
     WHERE r.started_at <= $1::timestamptz-INTERVAL '3 hours' OR r.ended_at IS NOT NULL OR l.received_at < $1::timestamptz-INTERVAL '30 seconds'
     ORDER BY l.received_at,l.run_id LIMIT $2 FOR UPDATE OF l SKIP LOCKED
   ) RETURNING run_id`,[now,batchSize]);
   return {pruned:rows.rows.length};
  });
 }
 return Object.freeze({canSubscribe,pointForParent,submitPoint,snapshotForParent,trackingAccess,pruneLatest});
}

export function createTrackingSnapshotRouter(tracking) {
 const router=express.Router();
 for(const path of ['/location','/tracking']){
  router.get(path,async(req,res)=>{
   res.set('Cache-Control','private, no-store');
   try{
    const token=req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];
    if(!token)throw fail('TRACKING_SIGN_IN_REQUIRED',401,'Please sign in again.');
    if(!driverKey(req.query.driverId))throw fail('TRACKING_SCOPE_INVALID',400,'Choose a valid child and trip.');
    const data=await tracking.snapshotForParent({token,childId:req.query.childId,runId:req.query.runId,driverId:req.query.driverId});
    res.json({success:true,data});
   }catch(error){
    const status=[400,401,403,409].includes(error?.status)?error.status:503;
    res.status(status).json({success:false,code:status===503?'TRACKING_SERVICE_UNAVAILABLE':error.code??'TRACKING_SCOPE_DENIED',
     message:status===503?'Live tracking is temporarily unavailable.':error.message});
   }
  });
 }
 return router;
}
