import {randomBytes} from 'node:crypto';
import {allAvailableCaptains} from './nearbyDispatchSelection.js';
import {activeDispatchAvailabilitySQL} from './captainDispatchAvailability.js';
import {schoolRoutePreview} from './schoolOfferRoutePreview.js';
import {queueCaptainNotice} from './captainNotices.js';
const id=()=>randomBytes(12).toString('hex');
const validId=x=>/^[a-f0-9]{24}$/.test(x??'');
const unavailable=()=>Object.assign(Error('This ride is no longer available.'),{status:409,code:'NEARBY_OFFER_UNAVAILABLE'});
const scope=`jsonb_build_object('childId',b."childId",'childIds',b."childIds",'quote',b.quote,'route',b.route)`;
const safeAuth=d=>d?.status==='approved'&&d.isActive===true&&d.accountSource==='individual'&&!d.instituteId;
async function parentNotice(c,parent,booking,key,title,message,date){
 await c.query(`INSERT INTO asan_app.notifications("_id",parent,"recipientType",title,message,type,priority,"notificationKey",meta,"createdAt","updatedAt") VALUES($1,$2,'parent',$3,$4,CASE WHEN $5='BOOKING_DRIVER_ACCEPTED' THEN 'driver_request_accepted' ELSE 'general' END,CASE WHEN $5='BOOKING_DRIVER_ACCEPTED' THEN 'high' ELSE 'low' END,$5,$6::jsonb,$7,$7)`,[id(),parent,title,message,key,JSON.stringify({bookingId:booking}),date]);
}
// Called exactly once in the authenticated Parent booking transaction. All
// eligible Captains are snapshotted and notified in a single commit. No retry
// or new audience is added after an individual's decline.
export async function broadcastNearbySchoolOffer(c,{parentId,booking,request,date}){
 const candidates=await allAvailableCaptains(c,{requestId:request._id,vehicle:booking.quote.vehicleType.toLowerCase(),route:booking.route,date});
 if(candidates.length>1000)throw Object.assign(Error('Too many nearby Captains. Please try again shortly.'),{status:503});
 if(!candidates.length)return {broadcastCount:0};
 const expiry=new Date(+date+120000);
 await c.query(`INSERT INTO asan_app.nearby_dispatch_batches(request_id,booking_id,parent_id,booking_scope,issued_at,expires_at,state)
  SELECT $1,b."_id",$3,${scope},$4,$5,'open' FROM asan_app.bookings b WHERE b."_id"=$2`,[request._id,booking._id,parentId,date,expiry]);
 const refs=[];
 for(const driver of candidates){
  const offerId=id();refs.push(driver.driverId);
  await c.query('INSERT INTO asan_app.nearby_dispatch_recipients(offer_id,request_id,driver_id,driver_ref) VALUES($1,$2,$3,$4)',[offerId,request._id,driver._id,driver.driverId]);
  await queueCaptainNotice(c,{driverRef:driver.driverId,key:'CAPTAIN_NEARBY_RIDE_REQUEST',sourceId:offerId,generation:1,at:date,detail:'A nearby school ride is available. The first Captain to accept gets the request.'});
 }
 await c.query(`UPDATE asan_app.driverrequests SET "matchingStatus"='Offered',"currentOfferDriverIds"=$2::jsonb,"offeredDriverIds"=$2::jsonb,"offerExpiresAt"=$3,"updatedAt"=$4 WHERE "_id"=$1`,[request._id,JSON.stringify(refs),expiry,date]);
 return {broadcastCount:refs.length,expiresAt:expiry.toISOString()};
}
const current=`x.state='open' AND x.expires_at>$2 AND r.status='Pending' AND r."matchingStatus"='Offered' AND r."offerExpiresAt"=x.expires_at AND r."requestType"='new_driver'
 AND b.status='driver_searching' AND b."driverChoice"='new' AND b."assignedDriverId"='' AND COALESCE(b."requestedDriverId",'')='' AND b."paidAt" IS NULL AND b."paymentId" IS NULL AND b."couponAppliedAt" IS NULL
 AND x.booking_scope=${scope}`;
export function createNearbyBroadcastService(pool,{sessions,clock=()=>new Date()}){
 const now=()=>new Date(clock());
 async function tx(fn){const c=await pool.connect();try{await c.query('BEGIN');const r=await fn(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
 async function list(token){
  const actor=await sessions.verifyAccess(token,{kind:'driver'});if(!safeAuth(actor))return [];
  const {rows}=await pool.query(`SELECT v.offer_id,x.expires_at,b.route->'distanceKm' AS "distanceKm",b.route->'durationMinutes' AS "durationMinutes",b.quote->'distanceCharge' AS amount,b.quote->>'vehicleType' AS vehicle,b."startDate",
   b.route->>'pickup' AS pickup,b.route->>'dropoff' AS school,b.route->'pickupCoordinates'=b.route->'dropoffCoordinates' AS same
   FROM asan_app.nearby_dispatch_recipients v JOIN asan_app.nearby_dispatch_batches x ON x.request_id=v.request_id JOIN asan_app.driverrequests r ON r."_id"=x.request_id
   JOIN asan_app.bookings b ON b."_id"=x.booking_id AND b."parentId"=x.parent_id AND b."driverRequestId"=x.request_id JOIN asan_app.parents p ON p."_id"=x.parent_id
   JOIN asan_app.drivers d ON d."_id"=v.driver_id AND d."driverId"=v.driver_ref JOIN asan_app.captain_dispatch_availability a ON a.driver_id=d."_id" JOIN asan_app.authsessions s ON s."_id"=a.session_id
   WHERE v.driver_id=$1 AND v.declined_at IS NULL AND s."_id"=$3 AND ${activeDispatchAvailabilitySQL('a','d','s','$2')} AND ${current}
   AND p."isActive" AND p."deletedAt" IS NULL AND p."accountSource"='individual' AND p."instituteId" IS NULL
   AND lower(b.quote->>'vehicleType')=d."vehicleType" AND r."currentOfferDriverIds" ? v.driver_ref
   ORDER BY x.expires_at,v.offer_id LIMIT 50`,[actor._id,now(),actor.sid]);
  return rows.map(r=>({requestId:r.offer_id+'-nearby',generation:1,rideType:'school',expiresAt:new Date(r.expires_at).toISOString(),monthlyRouteAmount:Number(r.amount),vehicleType:r.vehicle,route:{distanceKm:Number(r.distanceKm),durationMinutes:Number(r.durationMinutes),...schoolRoutePreview(r.pickup,r.school,r.same)},child:{name:'School ride request',school:'Details private until service starts'},startDate:r.startDate}));
 }
 async function lockScope(c,offerId){
  const hint=(await c.query('SELECT x.request_id,x.booking_id,x.parent_id FROM asan_app.nearby_dispatch_recipients v JOIN asan_app.nearby_dispatch_batches x ON x.request_id=v.request_id WHERE v.offer_id=$1',[offerId])).rows[0];
  if(!hint)throw unavailable();
  const p=(await c.query(`SELECT "_id" FROM asan_app.parents WHERE "_id"=$1 AND "isActive" AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL FOR UPDATE`,[hint.parent_id])).rows[0];
  if(!p)throw unavailable();
  const b=(await c.query('SELECT * FROM asan_app.bookings WHERE "_id"=$1 AND "parentId"=$2 AND "driverRequestId"=$3 FOR UPDATE',[hint.booking_id,p._id,hint.request_id])).rows[0];
  const r=b&&(await c.query('SELECT * FROM asan_app.driverrequests WHERE "_id"=$1 AND "bookingId"=$2 AND "parentId"=$3 FOR UPDATE',[hint.request_id,b._id,p._id])).rows[0];
  const x=r&&(await c.query(`SELECT x.*,x.booking_scope=${scope} AS valid_scope FROM asan_app.nearby_dispatch_batches x JOIN asan_app.bookings b ON b."_id"=x.booking_id WHERE x.request_id=$1 FOR UPDATE OF x`,[r._id])).rows[0];
  const v=x&&(await c.query('SELECT * FROM asan_app.nearby_dispatch_recipients WHERE offer_id=$1 AND request_id=$2 FOR UPDATE',[offerId,r._id])).rows[0];
  if(!b||!r||!x||!v||!x.valid_scope)throw unavailable();
  return {p,b,r,x,v};
 }
 function isOpen({b,r,x},date){return x.state==='open'&&+new Date(x.expires_at)>+date&&b.status==='driver_searching'&&b.driverChoice==='new'&&!b.requestedDriverId&&!b.assignedDriverId&&!b.paidAt&&!b.paymentId&&!b.couponAppliedAt&&r.requestType==='new_driver'&&r.status==='Pending'&&r.matchingStatus==='Offered'&&!r.assignedDriverId&&+new Date(r.offerExpiresAt)===+new Date(x.expires_at);}
 async function closeIfDone(c,{p,b,r,x},date,force=false){
  if(!force&&(await c.query('SELECT 1 FROM asan_app.nearby_dispatch_recipients WHERE request_id=$1 AND declined_at IS NULL LIMIT 1',[r._id])).rows.length)return false;
  await c.query("UPDATE asan_app.nearby_dispatch_batches SET state='closed' WHERE request_id=$1 AND state='open'",[r._id]);
  if(r.status==='Pending'&&r.matchingStatus==='Offered'&&b.status==='driver_searching'){
   await c.query(`UPDATE asan_app.driverrequests SET "matchingStatus"='Exhausted',"currentOfferDriverIds"='[]',"offerExpiresAt"=NULL,"respondedAt"=$2,"updatedAt"=$2,"rejectionReason"='No nearby Captain accepted' WHERE "_id"=$1`,[r._id,date]);
   await parentNotice(c,p._id,b._id,'NEARBY_SEARCH_CLOSED','No Captain accepted','No nearby Captain accepted this request. You can try again or request a specific Captain.',date);
  }
  return true;
 }
 async function act(token,offerId,action){
  if(!validId(offerId)||!['accept','decline'].includes(action))throw unavailable();
  const identity=await sessions.verifyAccess(token,{kind:'driver'});if(!safeAuth(identity))throw unavailable();
  return tx(async c=>{
   const ctx=await lockScope(c,offerId),{p,b,r,x,v}=ctx;
   if(v.driver_id!==identity._id||v.driver_ref!==identity.driverId)throw unavailable();
   const date=now();
   if(!isOpen(ctx,date)||v.declined_at)throw unavailable();
   const driver=await sessions.verifyAccess(token,{kind:'driver'},c);
   if(!safeAuth(driver)||driver._id!==identity._id||driver.vehicleType!==b.quote?.vehicleType?.toLowerCase?.())throw unavailable();
   if(action==='decline'){
    await c.query('UPDATE asan_app.nearby_dispatch_recipients SET declined_at=$2 WHERE offer_id=$1',[offerId,date]);
    await c.query(`UPDATE asan_app.driverrequests SET "currentOfferDriverIds"="currentOfferDriverIds"-$2,"rejectedDriverIds"="rejectedDriverIds"||to_jsonb(ARRAY[$2]::text[]),"updatedAt"=$3 WHERE "_id"=$1`,[r._id,driver.driverId,date]);
    await closeIfDone(c,ctx,date);return {requestId:offerId+'-nearby',disposition:'declined'};
   }
   // The Parent, booking, request and batch locks serialize all competing
   // accepts, cancels and declines. The availability lock serializes OFF.
   const eligible=(await c.query(`SELECT a.driver_id FROM asan_app.captain_dispatch_availability a JOIN asan_app.drivers d ON d."_id"=a.driver_id JOIN asan_app.authsessions s ON s."_id"=a.session_id WHERE a.driver_id=$1 AND s."_id"=$3 AND ${activeDispatchAvailabilitySQL('a','d','s','$2')} FOR UPDATE OF a`,[driver._id,date,driver.sid])).rows;
   if(eligible.length!==1||!r.currentOfferDriverIds?.includes(driver.driverId))throw unavailable();
   const ids=b.childIds;
   if(!Array.isArray(ids)||!ids.includes(b.childId)||!ids.every(validId)||new Set(ids).size!==ids.length||ids.length!==Number(b.quote?.childCount)||ids.length>20)throw unavailable();
   const children=(await c.query(`SELECT "_id","activeBookingId","driverId" FROM asan_app.children WHERE "_id"=ANY($1::text[]) AND "parentId"=$2 AND "isActive" AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL ORDER BY "_id" FOR UPDATE`,[ids,p._id])).rows;
   if(children.length!==ids.length||children.some(ch=>ch.activeBookingId||ch.driverId&&ch.driverId!==driver.driverId))throw unavailable();
   if((await c.query('SELECT 1 FROM asan_app.booking_checkout_intents WHERE booking_id=$1 UNION ALL SELECT 1 FROM asan_app.bookingpayments WHERE "bookingId"=$1 LIMIT 1',[b._id])).rows.length)throw unavailable();
   const winner=(await c.query("UPDATE asan_app.nearby_dispatch_batches SET state='accepted',winner_id=$2 WHERE request_id=$1 AND state='open' AND winner_id IS NULL RETURNING request_id",[r._id,driver._id])).rows;
   if(winner.length!==1)throw unavailable();
   await c.query(`UPDATE asan_app.driverrequests SET status='Assigned',"matchingStatus"='Accepted',"assignedDriverId"=$2,"assignedAt"=$3,"respondedAt"=$3,"offerExpiresAt"=NULL,"currentOfferDriverIds"='[]',"rejectionReason"='',"updatedAt"=$3 WHERE "_id"=$1`,[r._id,driver.driverId,date]);
   await c.query(`UPDATE asan_app.bookings SET status='awaiting_payment',"assignedDriverId"=$2,"updatedAt"=$3 WHERE "_id"=$1`,[b._id,driver.driverId,date]);
   await parentNotice(c,p._id,b._id,'BOOKING_DRIVER_ACCEPTED','Driver accepted your request','Complete payment to start the service.',date);
   await queueCaptainNotice(c,{driverRef:driver.driverId,key:'CAPTAIN_REQUEST_ACCEPTED',sourceId:offerId,generation:1,at:date});
   return {requestId:offerId+'-nearby',bookingId:b._id,status:'awaiting_payment'};
  });
 }
 async function expireBatch(){
  const date=now(),{rows}=await pool.query(`SELECT DISTINCT ON(x.request_id) v.offer_id FROM asan_app.nearby_dispatch_batches x JOIN asan_app.nearby_dispatch_recipients v ON v.request_id=x.request_id WHERE x.state='open' AND x.expires_at<=$1 ORDER BY x.request_id,v.offer_id LIMIT 25`,[date]);
  for(const row of rows)await tx(async c=>{try{const ctx=await lockScope(c,row.offer_id);if(ctx.x.state==='open'&&+new Date(ctx.x.expires_at)<=+date)await closeIfDone(c,ctx,date,true);}catch(e){if(e.code!=='NEARBY_OFFER_UNAVAILABLE')throw e;}});
  return rows.length;
 }
 return Object.freeze({list,act,expireBatch});
}
