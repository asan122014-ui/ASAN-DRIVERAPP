import {assertAcceptedRenewal,renewalOffersForParent} from './schoolRenewalOffers.js';
import {broadcastNearbySchoolOffer} from './nearbyDispatchBroadcast.js';
import {queueCaptainNotice} from './captainNotices.js';
import {readParentSchoolOfferOutcomes,parentClosedSchoolOffer,validClosedOfferExpectation,matchesClosedOfferExpectation} from './parentSchoolOfferOutcome.js';
import {randomBytes,createHash} from 'node:crypto';
import express from 'express';
import {quoteForDistance,CURRENT_PRICING_VERSION} from '../../services/bookingPricing.js';
import {isSchoolNomineeRef} from './schoolOfferAcceptance.js';
import {monthEnd} from '../../services/paymentRules.js';
import {overlappingBookingChildren} from '../../services/bookingChildOverlap.js';

const id=()=>randomBytes(12).toString('hex');
const ongoing=['quoted','awaiting_driver','driver_searching','driver_accepted','awaiting_payment','active'];
const problem=(message,status=400,code='BOOKING_INVALID')=>Object.assign(new Error(message),{status,code});
const held=message=>problem(message,503,'POSTGRES_BOOKING_HOLD');
const validId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
const text=(value,max,label)=>{if(typeof value!=='string'||!value.trim()||value.length>max)throw problem('Enter a valid '+label+'.');return value.trim();};
const point=value=>{if(!value||typeof value!=='object'||Array.isArray(value)||!['lat','lng'].every(k=>(typeof value[k]==='number'||typeof value[k]==='string'&&value[k].trim())&&Number.isFinite(Number(value[k]))))throw problem('Pickup and drop-off map locations are required.');const p={lat:Number(value.lat),lng:Number(value.lng)};if(Math.abs(p.lat)>90||Math.abs(p.lng)>180)throw problem('Invalid route coordinates.');return p;};
const paid=booking=>Boolean(booking.paidAt||booking.couponAppliedAt);
const ended=(booking,date)=>booking.status==='expired'||booking.serviceEndsAt&&+new Date(booking.serviceEndsAt)<=+date;
const dateValue=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value.startsWith('0000-'))throw problem('Choose a valid preferred start date.',400,'PREFERRED_START_DATE_REQUIRED');
 const date=new Date(value+'T00:00:00.000Z');
 if(!Number.isFinite(+date)||date.toISOString().slice(0,10)!==value)throw problem('Choose a valid preferred start date.',400,'PREFERRED_START_DATE_REQUIRED');
 return date;
};
function normalizeChildren(body){
 const source=Array.isArray(body?.children)&&body.children.length?body.children:body?.child?[body.child]:[];
 if(!source.length||source.length>20)throw problem('Complete each child\'s name, age and school.');
 const children=source.map(item=>{const name=text(item?.name,100,'child name'),school=text(item?.school,160,'school'),age=Number(item?.age);if(!Number.isInteger(age)||age<1||age>17)throw problem('Child age must be between 1 and 17.');return {name,age,school,gender:typeof item?.gender==='string'?item.gender.trim().slice(0,50):'',grade:typeof item?.grade==='string'?item.grade.trim().slice(0,80):'',section:typeof item?.section==='string'?item.section.trim().slice(0,80):''};});
 if(overlappingBookingChildren(children,children.map((child,i)=>({children:children.slice(0,i)}))).length&&new Set(children.map(c=>JSON.stringify([c.name.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase(),c.school.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase()]))).size!==children.length)throw problem('Each child can appear only once in a request.');
 return children;
}
function savedDetails(source,date){
 if(!['active','expired'].includes(source.status)||!paid(source)||!ended(source,date))throw problem('You can continue this ride after its paid service period ends.',409);
 if(!source.assignedDriverId)throw problem('The previous driver is unavailable. Please book a new ride.',409);
 const children=normalizeChildren(source),route={...source.route};
 for(const key of ['pickup','dropoff','pickupTime','schoolPickupTime'])route[key]=text(route[key],key.includes('Time')?32:2000,'saved route');
 route.pickupCoordinates=point(route.pickupCoordinates);route.dropoffCoordinates=point(route.dropoffCoordinates);
 if(!(Number.isFinite(Number(route.distanceKm))&&Number(route.distanceKm)>0))throw problem('Your saved route needs updating. Please book a new ride.',409);
 const quote={...quoteForDistance(route.distanceKm,source.quote?.vehicleType||'AUTO',children.length,source.quote?.workingDays||26),expiresAt:new Date(+date+900000).toISOString()};
 return {children,child:children[0],route,quote};
}

/** Opt-in SQL-only router for /api/bookings. No listener/provider starts on import. */
export function createSchoolBookingsRouter(pool,{authenticate,routeEstimator,directSchoolOffers=false,directSchoolOfferLedger=false,nearbyDispatch=false,renewalGate=false,renewalsEnabled=false,clock=()=>new Date(),providerTimeoutMs=10000}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function'||typeof authenticate!=='function')throw new TypeError('SQL pool and current-session authenticator are required');
 if(!Number.isSafeInteger(providerTimeoutMs)||providerTimeoutMs<1||providerTimeoutMs>30000)throw new TypeError('Invalid route timeout');
 const router=express.Router(),now=()=>{const d=new Date(clock());if(!Number.isFinite(+d))throw TypeError('Invalid booking clock');return d;};
 const token=req=>{const match=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')??'');if(!match||match[1].length>8192)throw problem('Parent authentication required.',401);return match[1];};
 async function parent(req,c=pool,lock=false){
  const actor=lock?req.schoolActor:await authenticate(token(req),{kind:'parent'},c);
  const parentId=String(actor?.id??actor?._id??'');if(!validId(parentId))throw problem('Parent authentication required.',401);
  const row=(await c.query('SELECT * FROM asan_app.parents WHERE "_id"=$1'+(lock?' FOR UPDATE':''),[parentId])).rows[0];
  if(!row||row.isActive!==true||row.deletedAt)throw problem('Parent account unavailable.',403);
  if(row.accountSource==='institute')throw problem('Your Institute manages transport booking. Contact your transport coordinator.',403);
  if(lock)await authenticate(token(req),{kind:'parent'},c);return row;
 }
 function error(res,e){const status=[400,401,403,404,409,429,503].includes(e?.status)?e.status:e?.code==='23505'?409:503;return res.status(status).json({success:false,code:e?.code??'POSTGRES_BOOKING_UNAVAILABLE',message:status===503?'This booking action is temporarily unavailable.':status===409&&e?.code==='23505'?'Booking already exists. Refresh your bookings.':e.message});}
 const handler=work=>async(req,res)=>{try{await work(req,res);}catch(e){error(res,e);}};
 router.use(async(req,res,next)=>{try{const row=await parent(req);req.schoolActor={id:row._id};res.set('Cache-Control','no-store');next();}catch(e){error(res,e);}});
 async function tx(req,work){const c=await pool.connect();try{await c.query('BEGIN');const p=await parent(req,c,true),result=await work(c,p);await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
 async function budget(parentId,purpose,limit){
  const time=+now(),slot=Math.floor(time/60000),key=createHash('sha256').update(JSON.stringify(['school-budget',parentId,purpose,slot])).digest('hex');
  const result=await pool.query('INSERT INTO asan_app.loginbudgets ("_id",count,"expiresAt") VALUES($1,1,$2) ON CONFLICT("_id") DO UPDATE SET count=asan_app.loginbudgets.count+1 WHERE asan_app.loginbudgets.count<$3 RETURNING "_id"',[key,new Date((slot+3)*60000),limit]);
  if(!result.rows.length)throw problem('Too many requests. Try again in a minute.',429,'SCHOOL_RATE_LIMITED');
 }
 async function estimate(pickup,dropoff){
  if(typeof routeEstimator!=='function')throw held('A verified road-distance adapter is required.');
  const controller=new AbortController();let timer;
  try{const route=await Promise.race([Promise.resolve().then(()=>routeEstimator(pickup,dropoff,{signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(held('Driving distance is unavailable.'));},providerTimeoutMs);})]);
   if(!route||!Number.isFinite(Number(route.distanceKm))||Number(route.distanceKm)<0.001||!Number.isFinite(Number(route.durationMinutes))||Number(route.durationMinutes)<=0)throw held('Verified driving distance is unavailable.');
   // The installed Parent app requires integer meters as well as kilometers.
   const distanceMeters=Math.round(Number(route.distanceKm)*1000);
   if(!Number.isSafeInteger(distanceMeters)||distanceMeters<=0)throw held('Verified driving distance is unavailable.');
   return {distanceMeters,distanceKm:Number(route.distanceKm),durationMinutes:Math.max(1,Math.round(Number(route.durationMinutes))),...(typeof route.distanceText==='string'?{distanceText:route.distanceText.slice(0,100)}:{}),...(typeof route.durationText==='string'?{durationText:route.durationText.slice(0,100)}:{})};
  }catch{controller.abort();throw held('Accurate driving distance is temporarily unavailable.');}finally{clearTimeout(timer);}
 }
 async function calculate(body){
  const children=normalizeChildren(body),input=body?.route??{},pickup=point(input.pickupCoordinates),dropoff=point(input.dropoffCoordinates);
  const route={pickup:text(input.pickup,2000,'pickup'),dropoff:text(input.dropoff,2000,'drop-off'),pickupTime:text(input.pickupTime,32,'pickup time'),schoolPickupTime:text(input.schoolPickupTime,32,'return time'),pickupCoordinates:pickup,dropoffCoordinates:dropoff,...await estimate(pickup,dropoff)};
  const workingDays=Number(body.workingDays??body.quote?.workingDays??26);if(!Number.isInteger(workingDays)||workingDays<1||workingDays>366)throw problem('Invalid working days.');
  let pricing;try{pricing=quoteForDistance(route.distanceKm,body.vehicleType??body.quote?.vehicleType??'AUTO',children.length,workingDays);}catch{throw problem('Invalid pricing inputs.');}
  return {child:children[0],children,route,quote:{...pricing,expiresAt:new Date(+now()+900000).toISOString()}};
 }
 async function booking(c,parentId,bookingId){if(!validId(bookingId))throw problem('Invalid booking ID.',400);const row=(await c.query('SELECT * FROM asan_app.bookings WHERE "_id"=$1 AND "parentId"=$2 FOR UPDATE',[bookingId,parentId])).rows[0];if(!row)throw problem('Booking not found.',404);return row;}
 // A ride opened from the saved-child card must use that one authenticated profile.
 // Older clients omit this field and retain the existing booking path.
 const selectedProfileId=body=>{
  if(body?.selectedChildProfileId===undefined)return null;
  if(!validId(body.selectedChildProfileId))throw problem('Choose a valid saved child.');
  return body.selectedChildProfileId;
 };
 async function verifySelectedProfile(c,parentId,details,profileId,lock=false){
  const row=(await c.query('SELECT "_id",name,age,school,status,"driverId","activeBookingId" FROM asan_app.children WHERE "_id"=$1 AND "parentId"=$2 AND "accountSource"=\'individual\' AND "instituteId" IS NULL AND "deletedAt" IS NULL AND "isActive"=true'+(lock?' FOR UPDATE':''),[profileId,parentId])).rows[0];
  if(!row)throw problem('Saved child not found.',404);
  const first=details.children[0];
  if(row.name!==first.name||Number(row.age)!==first.age||row.school!==first.school)throw problem('Your saved child details changed. Return to Children and choose the profile again.',409,'BOOKING_CHILD_PROFILE_CHANGED');
  if(row.activeBookingId||row.driverId||row.status==='onboard')throw problem('This child already has an assigned or active ride. Review the current booking on Home.',409,'BOOKING_CHILD_OVERLAP');
 }
 async function childRecords(c,p,details,sourceId){
  const records=[];
  for(const item of details.children){
   let row=(await c.query(`SELECT * FROM asan_app.children WHERE "parentId"=$1 AND name=$2 AND age=$3 AND school=$4 AND "accountSource"='individual' AND "deletedAt" IS NULL AND "isActive"=true ORDER BY "_id" LIMIT 2 FOR UPDATE`,[p._id,item.name,item.age,item.school])).rows;
   if(row.length>1)throw problem('Duplicate saved child profiles need review.',409);row=row[0];
   if(details.selectedChildProfileId&&records.length===0&&row?._id!==details.selectedChildProfileId)throw problem('The saved profile could not be matched. Choose the child again.',409,'BOOKING_CHILD_PROFILE_CHANGED');
   if(row?.activeBookingId&&row.activeBookingId!==sourceId)throw problem('This child already has an active paid ride.',409);
   const args=[row?._id??id(),p._id,item.name,item.age,item.school,item.grade,JSON.stringify(details.route.pickupCoordinates),JSON.stringify(details.route.dropoffCoordinates),details.route.pickupTime,details.route.schoolPickupTime,details.route.pickup,details.route.dropoff,Number(details.route.distanceKm),Number(details.route.durationMinutes)||0,now()];
   const saved=(await c.query(`INSERT INTO asan_app.children("_id","parentId",name,age,school,grade,location,"dropLocationCoords","pickupTime","eveningPickup","pickupLocation","dropoffLocation","routeDistance","estimatedDuration","createdAt","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$15) ON CONFLICT("_id") DO UPDATE SET name=EXCLUDED.name,age=EXCLUDED.age,school=EXCLUDED.school,grade=EXCLUDED.grade,location=EXCLUDED.location,"dropLocationCoords"=EXCLUDED."dropLocationCoords","pickupTime"=EXCLUDED."pickupTime","eveningPickup"=EXCLUDED."eveningPickup","pickupLocation"=EXCLUDED."pickupLocation","dropoffLocation"=EXCLUDED."dropoffLocation","routeDistance"=EXCLUDED."routeDistance","estimatedDuration"=EXCLUDED."estimatedDuration","updatedAt"=EXCLUDED."updatedAt" RETURNING *`,args)).rows[0];records.push(saved);
  }return records;
 }
 async function insertBooking(c,p,details,{sourceId=null,driverId='',status='driver_searching',startDate=null}={}){
  const children=await childRecords(c,p,details,sourceId),bookingId=id(),requestId=id(),date=now(),choice=driverId?'existing':'new';
  const row=(await c.query(`INSERT INTO asan_app.bookings("_id","parentId","renewedFromBookingId","childId","childIds",child,children,route,quote,"driverChoice","requestedDriverId","assignedDriverId",status,"startDate","driverRequestId","createdAt","updatedAt") VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$16) RETURNING *`,[bookingId,p._id,sourceId,children[0]._id,JSON.stringify(children.map(r=>r._id)),JSON.stringify(details.child),JSON.stringify(details.children),JSON.stringify(details.route),JSON.stringify(details.quote),choice,driverId,sourceId?driverId:'',status,startDate,requestId,date])).rows[0];
  const request=(await c.query(`INSERT INTO asan_app.driverrequests("_id","parentId","childId","bookingId","requestType","requestedDriverId","assignedDriverId",status,"matchingStatus",notes,"createdAt","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING *`,[requestId,p._id,children[0]._id,bookingId,choice==='existing'?'existing_driver':'new_driver',driverId,sourceId?driverId:'',sourceId?'Assigned':'Pending',sourceId?'Accepted':'Searching',sourceId?'Renewal of booking '+sourceId+'; continuing with the previously accepted driver.':'Booking '+bookingId+'; institute review queue.',date])).rows[0];
  return {booking:row,request};
 }
 async function notice(c,p,booking,key,title,message){
  await c.query(`INSERT INTO asan_app.notifications("_id",parent,"recipientType",title,message,type,"notificationKey",meta,"createdAt","updatedAt") VALUES($1,$2,'parent',$3,$4,'general',$5,$6::jsonb,$7,$7)`,[id(),p._id,title,message,key,JSON.stringify({bookingId:booking._id}),now()]);
 }
 router.post('/route-estimate',handler(async(req,res)=>{await budget(req.schoolActor.id,'road',12);res.json({success:true,data:await estimate(point(req.body?.pickupCoordinates),point(req.body?.dropoffCoordinates))});}));
 router.post('/quote',handler(async(req,res)=>{
  const profileId=selectedProfileId(req.body);
  await budget(req.schoolActor.id,'road',12);
  const details=await calculate(req.body);
  if(profileId){await verifySelectedProfile(pool,req.schoolActor.id,details,profileId);details.selectedChildProfileId=profileId;}
  res.json({success:true,data:details});
 }));
 router.post('/request',handler(async(req,res)=>{
  const profileId=selectedProfileId(req.body);
  await budget(req.schoolActor.id,'create',6);await budget(req.schoolActor.id,'road',12);
  if(!['new','existing'].includes(req.body?.driverChoice))throw problem('Choose an existing or new driver.');
  const direct=req.body.driverChoice==='existing';
  if(direct&&!directSchoolOffers)throw held('Direct driver requests are not enabled.');
  const target=direct&&typeof req.body.requestedDriverId==='string'?req.body.requestedDriverId.trim().toUpperCase():'';
  if(direct&&!isSchoolNomineeRef(target))throw problem('Enter a valid Captain ASAN ID.');
  const startDate=dateValue(req.body?.startDate);
  if(+monthEnd(startDate)<=+now())throw problem("Choose a start date with a monthly service period that has not ended.",400,"BOOKING_SERVICE_PERIOD_ENDED");
  const expiry=Number(new Date(req.body?.quote?.expiresAt));if(!Number.isFinite(expiry)||expiry<=+now())throw problem('This quote has expired. Please calculate a new quote.');
  const details=await calculate(req.body);
  if(req.body.quote.pricingVersion!==CURRENT_PRICING_VERSION||Number(req.body.quote.childCount)!==details.children.length||Math.round(Number(req.body.quote.totalMonthly)*100)!==Math.round(details.quote.totalMonthly*100))throw problem('Pricing has changed. Please calculate your monthly price again.',409);
  const data=await tx(req,async(c,p)=>{
   const date=now(),start=startDate,end=monthEnd(start),others=(await c.query('SELECT * FROM asan_app.bookings WHERE "parentId"=$1 AND status=ANY($2::text[]) ORDER BY "_id" LIMIT 501 FOR UPDATE',[p._id,ongoing])).rows;
   if(others.length>500)throw held('Too many ongoing bookings need review.');
   if(profileId){
    await verifySelectedProfile(c,p._id,details,profileId,true);
    if(others.some(item=>!ended(item,date)&&(item.childId===profileId||(Array.isArray(item.childIds)&&item.childIds.includes(profileId)))))throw problem('This child already has a booking in progress. Open that booking to continue.',409,'BOOKING_CHILD_OVERLAP');
    details.selectedChildProfileId=profileId;
   }
   const overlapping=others.filter(item=>{if(ended(item,date))return false;const began=item.serviceStartsAt?new Date(item.serviceStartsAt):item.startDate?new Date(item.startDate):date;const ends=item.serviceEndsAt?new Date(item.serviceEndsAt):monthEnd(began);return !Number.isFinite(+began)||!Number.isFinite(+ends)||(+began<+end&&+start<+ends);});
   if(overlappingBookingChildren(details.children,overlapping).length)throw problem('These children already have a booking in progress for this period. Open that booking to continue.',409,'BOOKING_CHILD_OVERLAP');
   if(!direct){const result=await insertBooking(c,p,details,{startDate});if(nearbyDispatch){result.nearby=await broadcastNearbySchoolOffer(c,{parentId:p._id,booking:result.booking,request:result.request,date});if(result.nearby.broadcastCount)result.request={...(await c.query('SELECT * FROM asan_app.driverrequests WHERE "_id"=$1',[result.request._id])).rows[0],dispatchMode:'nearby'};}await notice(c,p,result.booking,'BOOKING_REQUEST_SUBMITTED','Ride Request Sent',nearbyDispatch&&result.nearby.broadcastCount?'Your request has been sent to nearby available Captains. We will notify you when one accepts.':'Your school ride request has been received. We will notify you when a driver is assigned.');return result;}
   const {booking,request}=await insertBooking(c,p,details,{startDate,driverId:target,status:'awaiting_driver'});
   const assigned=(await c.query('SELECT "_id","driverId" FROM asan_app.drivers WHERE "driverId"=$1 AND "vehicleType"=$2 AND status=\'approved\' AND "isActive" AND "deletedAt" IS NULL AND "accountSource"=\'individual\' AND "instituteId" IS NULL FOR SHARE',[target,details.quote.vehicleType.toLowerCase()])).rows;
   if(assigned.length!==1)throw problem('This ASAN ID is not available for this vehicle type.',409,'DIRECT_DRIVER_UNAVAILABLE');
   if((await c.query('SELECT 1 FROM asan_app.children WHERE "_id"=ANY($1::text[]) AND ("instituteId" IS NOT NULL OR "activeBookingId" IS NOT NULL OR COALESCE("driverId",\'\') NOT IN (\'\',$2)) LIMIT 1',[booking.childIds,target])).rows.length)
    throw problem('A child already has an assignment that needs review.',409,'BOOKING_CHILD_ASSIGNMENT_CONFLICT');
   const issuedAt=now(),expiresAt=new Date(+issuedAt+900000);
   const proof=(await c.query('INSERT INTO asan_app.school_offer_issuance(request_id,generation,booking_id,parent_id,driver_id,issuer_id,parent_issuer_id,driver_ref,booking_scope,issued_at,expires_at) SELECT $1,1,b."_id",$3,$4,NULL,$3,$5,jsonb_build_object(\'childId\',b."childId",\'childIds\',b."childIds",\'quote\',b.quote,\'route\',b.route),$6,$7 FROM asan_app.bookings b WHERE b."_id"=$2 AND b."parentId"=$3 RETURNING request_id',[request._id,booking._id,p._id,assigned[0]._id,target,issuedAt,expiresAt])).rows;
   if(proof.length!==1)throw held('Could not issue the direct offer.');
   const offered=(await c.query('UPDATE asan_app.driverrequests SET "matchingStatus"=\'Offered\',"currentOfferDriverIds"=$2::jsonb,"offeredDriverIds"=$2::jsonb,"offerExpiresAt"=$3,"updatedAt"=$4 WHERE "_id"=$1 RETURNING *',[request._id,JSON.stringify([target]),expiresAt,issuedAt])).rows[0];
   if(!offered)throw held('Could not issue the direct offer.');
   await queueCaptainNotice(c,{driverRef:target,key:"CAPTAIN_NEW_RIDE_REQUEST",sourceId:request._id,generation:1,at:issuedAt,detail:"You have a new School ride request. Review the details and respond."});
   await notice(c,p,booking,'BOOKING_REQUEST_SUBMITTED','Ride Request Sent','Your school ride request has been sent to your selected driver. We will notify you when they respond.');
   return {booking,request:offered};
  });
  const broadcastSent=Boolean(data.nearby?.broadcastCount);const safeRequest=broadcastSent?{...data.request,currentOfferDriverIds:[],offeredDriverIds:[]}:data.request;
  res.status(201).json({success:true,message:direct?'Your offer is available to the selected Captain.':broadcastSent?'Request sent to nearby available Captains':'Your request is in the ASAN review queue',data:{...data,request:safeRequest,...(data.nearby?{nearby:{broadcastSent,expiresAt:data.nearby.expiresAt??null}}:{}),targetDriverId:direct?target:null,offerSent:direct}});
 }));
 // Return only verified driver labels connected to this authenticated parent's saved rides.
 // Never accept caller-supplied driver or parent IDs for this lookup.
 router.get('/saved-drivers',handler(async(req,res)=>{
  const parentId=req.schoolActor.id;
  const {rows}=await pool.query(`WITH saved_refs AS (
   SELECT p."driverId" AS ref FROM asan_app.parents p WHERE p."_id"=$1
   UNION SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(p."driverIds")='array' THEN p."driverIds" ELSE '[]'::jsonb END) FROM asan_app.parents p WHERE p."_id"=$1
   UNION SELECT b."assignedDriverId" FROM asan_app.bookings b WHERE b."parentId"=$1
  ), issued_drivers AS (
   SELECT i.driver_id FROM asan_app.school_offer_issuance i
   JOIN asan_app.bookings b ON b."_id"=i.booking_id AND b."parentId"=i.parent_id AND b."requestedDriverId"=i.driver_ref
   WHERE i.parent_id=$1 AND b."driverChoice"='existing'
  )
  SELECT d."driverId",d.name FROM asan_app.drivers d
  WHERE d.status='approved' AND d."isActive"=true AND d."deletedAt" IS NULL AND d."accountSource"='individual' AND d."instituteId" IS NULL
  AND (d."driverId" IN (SELECT ref FROM saved_refs WHERE ref IS NOT NULL AND ref<>'') OR d."_id" IN (SELECT driver_id FROM issued_drivers))
  ORDER BY d."driverId" LIMIT 100`,[parentId]);
  res.json({success:true,data:rows.map(({driverId,name})=>({driverId,name}))});
 }));
 router.get('/mine',handler(async(req,res)=>{
  const limit=req.query.limit===undefined?50:Number(req.query.limit);if(!Number.isInteger(limit)||limit<1||limit>100)throw problem('Invalid page size.');
  const parentId=req.schoolActor.id,values=[parentId];let where='';
  if(req.query.cursor!==undefined){if(typeof req.query.cursor!=='string'||req.query.cursor.length>512)throw problem('Invalid cursor.');let cursor;try{cursor=JSON.parse(Buffer.from(String(req.query.cursor),'base64url').toString());}catch{throw problem('Invalid cursor.');}if(!Array.isArray(cursor)||!validId(cursor[1])||!Number.isFinite(+new Date(cursor[0])))throw problem('Invalid cursor.');values.push(new Date(cursor[0]),cursor[1]);where=' AND (COALESCE("createdAt",\'epoch\'::timestamptz),"_id") < ($2::timestamptz,$3::text)';}
  values.push(limit+1);const rows=(await pool.query(`SELECT * FROM asan_app.bookings WHERE "parentId"=$1${where} ORDER BY COALESCE("createdAt",'epoch'::timestamptz) DESC,"_id" DESC LIMIT $${values.length}`,values)).rows,more=rows.length>limit;rows.length=Math.min(rows.length,limit);
  const ids=rows.map(b=>b._id),children=rows.length?(await pool.query('SELECT "_id",name,school,grade FROM asan_app.children WHERE "parentId"=$1 AND "_id"=ANY($2::text[])',[parentId,rows.map(b=>b.childId).filter(Boolean)])).rows:[],requests=rows.length?(await pool.query('SELECT "_id","bookingId",status,"matchingStatus","assignedDriverId","rejectionReason","offerExpiresAt" FROM asan_app.driverrequests WHERE "parentId"=$1 AND "bookingId"=ANY($2::text[])',[parentId,ids])).rows:[],payments=rows.length?(await pool.query('SELECT "_id","bookingId",amount,currency,status,"paymentId","paidAt",provider FROM asan_app.bookingpayments WHERE "parentId"=$1 AND "bookingId"=ANY($2::text[])',[parentId,ids])).rows:[];
  for(const payment of payments)payment.amount=Number(payment.amount);
  const outcomes=(directSchoolOffers||directSchoolOfferLedger)?await readParentSchoolOfferOutcomes(pool,parentId,ids):new Map();
  const nearbyIds=nearbyDispatch&&ids.length?new Set((await pool.query('SELECT request_id FROM asan_app.nearby_dispatch_batches WHERE parent_id=$1 AND booking_id=ANY($2::text[])',[parentId,ids])).rows.map(x=>x.request_id)):new Set();
  const renewalOffers=renewalGate?await renewalOffersForParent(pool,parentId,ids,now()):new Map();
  const data=rows.map(row=>{
   const request=requests.find(r=>r._id===row.driverRequestId)??null;
   const closedOffer=parentClosedSchoolOffer(row,request,outcomes);
   return {...row,...(renewalGate?{renewalWorkflow:renewalsEnabled?'enabled':'held',renewalOffer:renewalOffers.get(row._id)??null}:{}),childId:children.find(c=>c._id===row.childId)??null,driverRequestId:request?{...request,closedOffer,...(nearbyIds.has(request._id)?{dispatchMode:'nearby'}:{})}:null,paymentId:payments.find(p=>p._id===row.paymentId)??null};
  });
  const last=rows.at(-1);res.json({success:true,data,pagination:{limit,hasMore:more,nextCursor:more?Buffer.from(JSON.stringify([last.createdAt??new Date(0),last._id])).toString('base64url'):null}});
 }));
 router.put('/mine/:id/renewal-choice',handler(async(req,res)=>res.json(await tx(req,async(c,p)=>{
  if(!['end','continue','undecided'].includes(req.body?.choice))throw problem('Choose a valid monthly ride option.');
  const row=await booking(c,p._id,req.params.id);if(!['active','expired'].includes(row.status)||!paid(row))throw problem('This option is available for a confirmed monthly service.',409);
  const message=req.body.choice==='end'?'Your ride will not renew. The paid service remains valid until its end date, and your payment history is kept.':req.body.choice==='continue'?'Your preference is saved. Review the next booking and payment when the current service ends. No automatic payment is enabled.':'Your choice was cleared. No automatic renewal or payment is enabled.';
  const updated=(await c.query('UPDATE asan_app.bookings SET "renewalDecision"=$2,"renewalDecidedAt"=$3,"updatedAt"=$3 WHERE "_id"=$1 RETURNING *',[row._id,req.body.choice,now()])).rows[0];
  if(row.renewalDecision!==req.body.choice)await notice(c,p,row,'BOOKING_RENEWAL_CHOICE','Monthly ride preference saved',message);
  return {success:true,message,data:updated};
 }))));
 router.post('/mine/:id/renew',handler(async(req,res)=>res.json(await tx(req,async(c,p)=>{
  const source=await booking(c,p._id,req.params.id);
  if(renewalGate){if(!renewalsEnabled)throw held('Renewal is temporarily unavailable.');await assertAcceptedRenewal(c,source,now());}
  const existing=(await c.query('SELECT * FROM asan_app.bookings WHERE "parentId"=$1 AND "renewedFromBookingId"=$2 FOR UPDATE',[p._id,source._id])).rows[0];
  if(existing){if(existing.status==='cancelled')throw problem('This renewal was cancelled. Please book a new ride.',409);return {success:true,data:{booking:existing},message:'Your previous ride details are ready for payment.'};}
  const date=now(),details=savedDetails(source,date),driver=(await c.query(`SELECT 1 FROM asan_app.drivers WHERE "driverId"=$1 AND status='approved' AND "accountSource"='individual' AND "isActive"=true AND "deletedAt" IS NULL FOR SHARE`,[source.assignedDriverId])).rows[0];if(!driver)throw problem('Your previous driver is no longer available. Please book a new ride.',409);
  const others=(await c.query('SELECT * FROM asan_app.bookings WHERE "parentId"=$1 AND "_id"<>$2 AND status=ANY($3::text[]) ORDER BY "_id" LIMIT 501 FOR UPDATE',[p._id,source._id,ongoing])).rows;if(others.length>500)throw held('Too many concurrent bookings require review.');
  if(overlappingBookingChildren(details.children,others.filter(b=>!ended(b,date))).length)throw problem('These children already have a booking in progress. Open that booking to continue.',409);
  await c.query('UPDATE asan_app.bookings SET "renewalDecision"=\'continue\',"renewalDecidedAt"=$2,"updatedAt"=$2 WHERE "_id"=$1',[source._id,date]);
  const result=await insertBooking(c,p,details,{sourceId:source._id,driverId:source.assignedDriverId,status:'awaiting_payment',startDate:date});
  return {success:true,data:{booking:result.booking},message:'Your previous ride details are ready for payment.'};
 }))));
 router.put('/mine/:id/cancel',handler(async(req,res)=>res.json(await tx(req,async(c,p)=>{
  const expected=req.body?.expectedClosedOffer;
  if(expected!==undefined&&!validClosedOfferExpectation(expected))throw problem('Invalid closed offer reference.');
  const row=await booking(c,p._id,req.params.id);if(row.status==='cancelled')return {success:true,message:'Booking is already cancelled',data:row,removedChildIds:[]};
  if(!['awaiting_driver','driver_searching','awaiting_payment'].includes(row.status)||paid(row))throw problem('This booking can no longer be cancelled from the dashboard.',409);
  const request=(await c.query('SELECT * FROM asan_app.driverrequests WHERE "_id"=$1 AND "parentId"=$2 AND "bookingId"=$3 FOR UPDATE',[row.driverRequestId,p._id,row._id])).rows[0];if(!request||request.status!==(row.status==='awaiting_payment'?'Assigned':'Pending'))throw problem('The driver request status changed. Refresh the booking status.',409);
  if(expected!==undefined){
   if(!(directSchoolOffers||directSchoolOfferLedger))throw problem('Refresh your request status before cancelling.',409,'BOOKING_OFFER_CHANGED');
   const outcomes=await readParentSchoolOfferOutcomes(c,p._id,[row._id]);
   if(!matchesClosedOfferExpectation(row,request,outcomes,expected))throw problem('This request status changed. Refresh and review the current offer.',409,'BOOKING_OFFER_CHANGED');
  }
  const payments=(await c.query('SELECT * FROM asan_app.bookingpayments WHERE "bookingId"=$1 ORDER BY "_id" LIMIT 101 FOR UPDATE',[row._id])).rows;if(payments.length>100)throw held('Payment history needs review.');
  // Imported placeholders and terminal labels alone do not prove a provider
  // cannot still settle. Finance must attest the full order lineage first.
  if(payments.length||(await c.query('SELECT 1 FROM asan_app.booking_checkout_intents WHERE booking_id=$1 FOR SHARE',[row._id])).rows.length)throw problem('Payment status must be reconciled before cancellation.',409,'PAYMENT_RECONCILIATION_REQUIRED');
  if(row.paymentId&&!payments.some(payment=>payment._id===row.paymentId))throw problem('Payment reference needs review.',409);
  await c.query(`UPDATE asan_app.driverrequests SET status='Cancelled',"matchingStatus"='Exhausted',"currentOfferDriverIds"='[]'::jsonb,"offerExpiresAt"=NULL,"respondedAt"=$2,"rejectionReason"='Cancelled by parent',"updatedAt"=$2 WHERE "_id"=$1`,[request._id,now()]);
  const changed=(await c.query('UPDATE asan_app.bookings SET status=\'cancelled\',"updatedAt"=$2 WHERE "_id"=$1 RETURNING *',[row._id,now()])).rows[0];
  // Cancelling an unpaid request withdraws that request only. Saved children,
  // past rides and payment records belong to separate explicit actions.
  const affected = row.status==="awaiting_payment" ? [request.assignedDriverId] : (Array.isArray(request.currentOfferDriverIds)?request.currentOfferDriverIds:[]);
  for(const driverRef of [...new Set(affected)].filter(ref=>typeof ref==="string"&&/^[A-Z0-9][A-Z0-9-]{2,49}$/.test(ref)).slice(0,3)) await queueCaptainNotice(c,{driverRef,key:"CAPTAIN_REQUEST_CANCELLED",sourceId:request._id,at:now()});
  await notice(c,p,row,'BOOKING_CANCELLED','Booking cancelled','Your ride booking has been cancelled.');
  return {success:true,message:'Booking request cancelled',data:changed,removedChildIds:[]};
 }))));
 router.put('/mine/:id/retry-search',handler(async(req,res)=>res.json(await tx(req,async(c,p)=>{
  const row=await booking(c,p._id,req.params.id);if(row.status!=='awaiting_driver'||row.driverChoice!=='existing')throw problem('No eligible existing-driver request was found.',404);
  if((directSchoolOffers||directSchoolOfferLedger)&&(await c.query('SELECT request_id FROM asan_app.school_offer_issuance WHERE booking_id=$1 AND issuer_id IS NULL',[row._id])).rows.length)throw problem('Cancel this closed direct request before beginning a new driver search.',409,'DIRECT_REQUEST_RESTART_REQUIRED');

  const request=(await c.query('SELECT * FROM asan_app.driverrequests WHERE "_id"=$1 AND "parentId"=$2 AND "bookingId"=$3 FOR UPDATE',[row.driverRequestId,p._id,row._id])).rows[0];if(!request||request.status!=='Pending'||request.matchingStatus!=='Exhausted')throw problem('This request cannot be changed to driver search.',409);
  await c.query(`UPDATE asan_app.driverrequests SET "requestType"='new_driver',"requestedDriverId"='',"matchingStatus"='Searching',"offeredDriverIds"='[]',"currentOfferDriverIds"='[]',"rejectedDriverIds"='[]',"offerExpiresAt"=NULL,"rejectionReason"='',"updatedAt"=$2 WHERE "_id"=$1`,[request._id,now()]);
  const changed=(await c.query(`UPDATE asan_app.bookings SET "driverChoice"='new',"requestedDriverId"='',status='driver_searching',"updatedAt"=$2 WHERE "_id"=$1 RETURNING *`,[row._id,now()])).rows[0];return {success:true,message:'Your request is with the institute. An administrator will select a driver.',data:changed};
 }))));
 router.use((_req,res)=>res.status(501).json({success:false,code:'POSTGRES_BOOKING_ROUTE_HOLD',message:'This booking route is not yet available in PostgreSQL.'}));
 return router;
}
