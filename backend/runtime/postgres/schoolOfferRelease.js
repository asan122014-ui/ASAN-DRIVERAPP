import {createNearbyBroadcastService} from '../../persistence/postgres/nearbyDispatchBroadcast.js';
import {createSchoolOfferList} from '../../persistence/postgres/schoolOfferList.js';
import {mountAdminDriverRequests} from '../../persistence/postgres/adminDriverRequests.js';
import express from 'express';
import {verifyInstituteBridgeHistory} from './instituteBridgeLedger.js';
import {createSchoolOfferHttp} from '../../persistence/postgres/schoolOfferHttp.js';
import {createSchoolOfferQueue} from '../../persistence/postgres/schoolOfferQueue.js';
import {createSchoolOfferAcceptance,createSchoolOfferTerminal} from '../../persistence/postgres/schoolOfferAcceptance.js';

const fault=code=>Object.assign(new Error(code),{code});
export const SCHOOL_OFFER_RELEASE_PATH='/api/school-offers/v1';
export function isSchoolOfferReleasePath(url=''){
 const path=url.split('?',1)[0];
 return path===SCHOOL_OFFER_RELEASE_PATH||path.startsWith(SCHOOL_OFFER_RELEASE_PATH+'/');
}
const scopedDriver=sessions=>Object.freeze({async authenticate(token,c){
 const row=await sessions.verifyAccess(token,{kind:'driver'},c);
 return {row};
}});
// Compatible installed Captain app treats requestId as an opaque URL segment.
// The suffix binds the displayed offer to its exact generation; bare IDs never
// receive a legacy action. The service independently rechecks owner and proof.
export function legacyDirectOfferDto(offer){
 const distanceKm=offer?.route?.distanceKm??offer?.distanceKm,durationMinutes=offer?.route?.durationMinutes??offer?.durationMinutes;
 const amount=offer?.monthlyRouteAmount,vehicle=offer?.vehicleType;
 if(!/^[a-f0-9]{24}$/.test(offer?.requestId??'')||offer.generation!==1||typeof distanceKm!=='number'||!Number.isFinite(distanceKm)||distanceKm<=0||typeof durationMinutes!=='number'||!Number.isFinite(durationMinutes)||durationMinutes<=0||typeof amount!=='number'||!Number.isFinite(amount)||amount<=0||!['AUTO','VAN','auto','van'].includes(vehicle))throw fault('SCHOOL_OFFER_DETAILS_UNAVAILABLE');
 const expiry=new Date(offer.expiresAt);if(!Number.isFinite(+expiry))throw fault('SCHOOL_OFFER_DETAILS_UNAVAILABLE');
 const start=offer.startDate==null?null:new Date(offer.startDate);if(start&&!Number.isFinite(+start))throw fault('SCHOOL_OFFER_DETAILS_UNAVAILABLE');
 return {requestId:offer.requestId+'-g1',generation:1,expiresAt:expiry.toISOString(),rideType:'school',monthlyRouteAmount:amount,vehicleType:vehicle,
  route:{distanceKm,durationMinutes:Math.max(1,Math.round(durationMinutes)),pickup:offer.routePreview?.pickup??'Private until service starts',dropoff:offer.routePreview?.dropoff??'Private until service starts'},...(start?{startDate:start.toISOString()}:{}),child:{name:'School ride request',school:'Details private until service starts'}};
}
export function parseLegacyDirectOfferAction(path){
 const match=/^\/api\/driver-request\/([a-f0-9]{24})-g1\/(accept|decline)$/.exec(path??'');
 return match?{requestId:match[1],generation:1,action:match[2]}:null;
}
export function mountSchoolOfferRelease(app,pool,{sessions,clock,directSchoolOffers=false,nearbyDispatch=false}={}){
 if(directSchoolOffers)mountAdminDriverRequests(app,pool,{sessions,clock,productionEnabled:true});
 // Legacy clients cannot safely consume a redacted offer or submit its generation.
 // Return a real empty list when none is assigned; require the current app otherwise.
 const legacyList=createSchoolOfferList(pool,{productionEnabled:true,driverAuth:scopedDriver(sessions),clock,includeDetails:false,directSchoolOffers});
 const directOptions={productionEnabled:true,driverAuth:scopedDriver(sessions),clock,directSchoolOffers:true,legacyDirectOnly:true,includeDetails:false,includeRoutePreview:true};
 const directList=directSchoolOffers?createSchoolOfferList(pool,directOptions):null;
 const directAccept=directSchoolOffers?createSchoolOfferAcceptance(pool,directOptions):null;
 const directTerminal=directSchoolOffers?createSchoolOfferTerminal(pool,directOptions):null;
 const nearby=nearbyDispatch?createNearbyBroadcastService(pool,{sessions,clock}):null;
 app.get('/api/driver-request/offers',async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  const raw=req.get('authorization');
  const token=typeof raw==='string'&&raw.length<=8192&&/^Bearer ([A-Za-z0-9_.-]+)$/i.exec(raw)?.[1];
  if(!token)return res.status(401).json({success:false,code:'SCHOOL_OFFER_AUTH_REQUIRED'});
  try{
   if(directList){const direct=await directList.list(token);const broadcast=nearby?await nearby.list(token):[];if(direct.length||broadcast.length)return res.json({success:true,data:[...direct.map(x=>legacyDirectOfferDto(x)),...broadcast]});}
   const offers=await legacyList.list(token);
   if(!offers.length)return res.json({success:true,data:[]});
   return res.status(409).json({success:false,code:'SCHOOL_OFFER_APP_UPDATE_REQUIRED',message:'Update the Captain app to view and respond to your school offer.'});
  }catch(e){
   const status=[401,403].includes(e?.status)?e.status:503;
   return res.status(status).json({success:false,code:'SCHOOL_OFFER_UNAVAILABLE',message:'School offers could not be loaded.'});
  }
 });
 if(directSchoolOffers)app.put(/^\/api\/driver-request\/[a-f0-9]{24}-g1\/(?:accept|decline)$/,async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  const route=parseLegacyDirectOfferAction(req.originalUrl),raw=req.get('authorization');
  const token=typeof raw==='string'&&raw.length<=8192&&/^Bearer ([A-Za-z0-9_.-]+)$/i.exec(raw)?.[1];
  if(!token)return res.status(401).json({success:false,code:'SCHOOL_OFFER_AUTH_REQUIRED'});
  if(!route||(req.body!==undefined&&(req.body===null||Array.isArray(req.body)||typeof req.body!=='object'||Object.keys(req.body).length)))return res.status(400).json({success:false,code:'SCHOOL_OFFER_BODY_INVALID'});
  try{const value=route.action==='accept'?await directAccept.accept(token,route.requestId,route.generation):await directTerminal.decline(token,route.requestId,route.generation);return res.json({success:true,data:{...value,generation:route.generation}});}
  catch(e){const status=[401,403].includes(e?.status)?e.status:[404,409].includes(e?.status)?409:503;return res.status(status).json({success:false,code:'SCHOOL_OFFER_UNAVAILABLE',message:'This ride offer is unavailable. Refresh your requests.'});}
 });
 if(nearby)app.put(/^\/api\/driver-request\/[a-f0-9]{24}-nearby\/(?:accept|decline)$/,async(req,res)=>{
  res.set('Cache-Control','private, no-store');const m=/^\/api\/driver-request\/([a-f0-9]{24})-nearby\/(accept|decline)$/.exec(req.originalUrl);
  const token=/^Bearer ([^\s]{1,8192})$/i.exec(req.get('authorization')??'')?.[1];
  if(!token)return res.status(401).json({success:false,code:'SCHOOL_OFFER_AUTH_REQUIRED'});
  if(!m||req.body!==undefined&&(req.body===null||Array.isArray(req.body)||typeof req.body!=='object'||Object.keys(req.body).length))return res.status(400).json({success:false,code:'SCHOOL_OFFER_BODY_INVALID'});
  try{return res.json({success:true,data:await nearby.act(token,m[1],m[2])});}catch(e){const status=[401,403,409].includes(e.status)?e.status:503;return res.status(status).json({success:false,code:'NEARBY_OFFER_UNAVAILABLE',message:status===409?'This ride is no longer available. Another Captain may have accepted it.':'Unable to respond to this request.'});}
 });
 const routes=express.Router({strict:true,caseSensitive:true});
 routes.use('/admin-queue',createSchoolOfferQueue(pool,{sessions}));
 routes.use(createSchoolOfferHttp(pool,{productionEnabled:true,sessions,driverAuth:scopedDriver(sessions),clock,includeDetails:false,includeRoutePreview:true,requireSuperAdminDispatch:true,directSchoolOffers}));
 app.use(SCHOOL_OFFER_RELEASE_PATH,(req,res,next)=>isSchoolOfferReleasePath(req.originalUrl)?routes(req,res,next):next());
}
export function schoolOfferReleaseMode(env={}){
 const flag=env.ASAN_SCHOOL_OFFERS??'disabled';
 if(!['enabled','disabled'].includes(flag))throw fault('SQL_SCHOOL_OFFERS_FLAG_INVALID');
 return flag==='enabled';
}

export function directSchoolOfferReleaseMode(env={}){
 const flag=env.ASAN_DIRECT_SCHOOL_OFFERS??'disabled';
 if(!['enabled','disabled'].includes(flag)||(flag==='enabled'&&!schoolOfferReleaseMode(env)))throw fault('SQL_DIRECT_SCHOOL_OFFERS_FLAG_INVALID');
 return flag==='enabled';
}

const writes={
 admin_activity_events:{INSERT:'_id collection entity operation recordId details changedFields occurredAt'},
 school_offer_issuance:{INSERT:'request_id generation booking_id parent_id driver_id issuer_id driver_ref booking_scope issued_at expires_at',UPDATE:'accepted_at'},
 school_offer_terminal:{INSERT:'request_id generation disposition recorded_at'},
 bookings:{UPDATE:'status assignedDriverId updatedAt'},
 driverrequests:{UPDATE:'status matchingStatus assignedDriverId assignedAt respondedAt offerExpiresAt currentOfferDriverIds rejectionReason updatedAt offeredDriverIds rejectedDriverIds delayedDriverIds'},
 notifications:{INSERT:'_id parent recipientType title message type priority notificationKey meta createdAt updatedAt'},
};
const reads={
 school_offer_issuance:'request_id generation booking_id parent_id driver_id issuer_id driver_ref booking_scope issued_at expires_at accepted_at',
 school_offer_terminal:'request_id generation disposition recorded_at',
 admins:'_id sessionVersion isActive email role',
 authsessions:'_id accountId kind revokedAt expiresAt lastRenewedAt accountVersion instituteId',
 booking_checkout_intents:'booking_id',
 bookingpayments:'bookingId',
 bookings:'_id parentId driverRequestId childId childIds driverChoice status assignedDriverId requestedDriverId couponAppliedAt paymentId paidAt quote route startDate',
 children:'_id parentId isActive deletedAt accountSource instituteId activeBookingId driverId',
 driverrequests:'_id parentId bookingId childId requestType status matchingStatus assignedDriverId requestedDriverId offerExpiresAt currentOfferDriverIds offeredDriverIds rejectedDriverIds delayedDriverIds createdAt',
 drivers:'_id sessionVersion isActive deletedAt accountSource instituteId instituteName name email phone status driverId vehicleNumber vehicleType profilePhoto',
 institutes:'_id',
 parents:'_id isActive deletedAt accountSource instituteId',
};
const locks=['admins','authsessions','bookings','children','driverrequests','drivers','institutes','parents','school_offer_issuance'];
const newTables=['school_offer_issuance','school_offer_terminal'];
const required=Object.keys({...reads,...writes}).flatMap(table=>
 Object.entries({SELECT:reads[table],...writes[table]}).flatMap(([op,names])=>
  (names?.split(' ')??[]).map(column=>({table,op,column}))));
export async function assertSchoolOfferReleaseHistory(pool,{directSchoolOffers=false}={}){
 const {rows}=await pool.query('SELECT name,ordinal,digest FROM asan_app.runtime_migrations ORDER BY ordinal');
 const history=await verifyInstituteBridgeHistory(rows);
 if(!['school-offers-16','institute-enrollment-documents-17','website-enquiries-18','direct-school-offers-19','parent-child-deletion-20','daily-ride-attendance-21','nearby-captain-dispatch-22','manual-wallet-23','school-renewals-24','cashfree-25'].includes(history))throw fault('SQL_SCHOOL_OFFERS_MIGRATION_REQUIRED');
 if(directSchoolOffers&&!['direct-school-offers-19','parent-child-deletion-20','daily-ride-attendance-21','nearby-captain-dispatch-22','manual-wallet-23','school-renewals-24','cashfree-25'].includes(history))throw fault('SQL_DIRECT_SCHOOL_OFFERS_MIGRATION_REQUIRED');
 return history;
}
export async function assertSchoolOfferReleaseAcl(pool,{directMigrationPresent=false}={}){
 const {rows:[result]}=await pool.query(`WITH expected AS (
   SELECT * FROM jsonb_to_recordset($1::jsonb) AS t("table" text,op text,"column" text)
 ), missing AS (
   SELECT 1 FROM expected e LEFT JOIN pg_catalog.pg_attribute a
     ON a.attrelid=to_regclass(format('asan_app.%I',e."table")) AND a.attname=e."column" AND a.attnum>0 AND NOT a.attisdropped
   WHERE a.attnum IS NULL OR NOT has_column_privilege(current_user,a.attrelid,a.attnum,e.op)
 ), lockoids AS (
   SELECT to_regclass(format('asan_app.%I',n)) AS oid FROM unnest($2::text[]) AS x(n)
 ), isolated AS (
   SELECT n,to_regclass(format('asan_app.%I',n)) AS oid FROM unnest($3::text[]) AS x(n)
 ), unexpected AS (
   SELECT 1 FROM isolated i JOIN pg_catalog.pg_attribute a ON a.attrelid=i.oid
   CROSS JOIN (VALUES('SELECT'),('INSERT'),('UPDATE'),('REFERENCES')) p(op)
   WHERE a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(current_user,i.oid,a.attnum,p.op)
    AND NOT EXISTS(SELECT 1 FROM expected e WHERE e."table"=i.n AND e.op=p.op AND e."column"=a.attname)
 )
 SELECT current_database()='asanrides_prod' AND current_user='asanrides_prod_app'
  AND NOT has_schema_privilege(current_user,'asan_app','CREATE')
  AND NOT EXISTS(SELECT FROM missing) AND NOT EXISTS(SELECT FROM unexpected)
  AND NOT EXISTS(SELECT FROM lockoids WHERE oid IS NULL OR NOT has_any_column_privilege(current_user,oid,'UPDATE'))
  AND NOT EXISTS(SELECT FROM isolated WHERE oid IS NULL OR has_table_privilege(current_user,oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')) AS ready`,
  [JSON.stringify(directMigrationPresent?[...required,{table:'school_offer_issuance',op:'INSERT',column:'parent_issuer_id'}]:required),locks,newTables]);
 if(result?.ready!==true)throw fault('SQL_SCHOOL_OFFERS_ACL_REQUIRED');
}

// Direct creation uses the existing Parent booking transaction. Check its exact
// write columns and actual SELECT * requirements before enabling it; no grants
// are made by runtime. Earlier app features carry their own narrower ACLs.
export const directCreationAclRequirements=Object.freeze({
 loginbudgets:{INSERT:['_id','count','expiresAt'],UPDATE:['count'],SELECT:['_id','count']},
 children:{INSERT:['_id','parentId','name','age','school','grade','location','dropLocationCoords','pickupTime','eveningPickup','pickupLocation','dropoffLocation','routeDistance','estimatedDuration','createdAt','updatedAt'],UPDATE:['name','age','school','grade','location','dropLocationCoords','pickupTime','eveningPickup','pickupLocation','dropoffLocation','routeDistance','estimatedDuration','updatedAt']},
 bookings:{INSERT:['_id','parentId','renewedFromBookingId','childId','childIds','child','children','route','quote','driverChoice','requestedDriverId','assignedDriverId','status','startDate','driverRequestId','createdAt','updatedAt']},
 driverrequests:{INSERT:['_id','parentId','childId','bookingId','requestType','requestedDriverId','assignedDriverId','status','matchingStatus','notes','createdAt','updatedAt']}
});
export async function assertDirectCreationAcl(pool){
 const fields=Object.entries(directCreationAclRequirements).flatMap(([table,access])=>Object.entries(access).flatMap(([op,cols])=>cols.map(column=>({table,op,column}))));
 const {rows:[result]}=await pool.query(`WITH explicit AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS t("table" text,op text,"column" text)),
  checked AS (SELECT e."table",e.op,e."column",a.attrelid,a.attnum FROM explicit e LEFT JOIN pg_attribute a ON a.attrelid=to_regclass(format('asan_app.%I',e."table")) AND a.attname=e."column" AND a.attnum>0 AND NOT a.attisdropped),
  stars AS (SELECT a.attrelid,a.attnum FROM unnest($2::text[]) AS s(name) LEFT JOIN pg_attribute a ON a.attrelid=to_regclass(format('asan_app.%I',s.name)) AND a.attnum>0 AND NOT a.attisdropped)
  SELECT current_database()='asanrides_prod' AND current_user='asanrides_prod_app' AND NOT EXISTS(SELECT 1 FROM checked WHERE attnum IS NULL OR NOT has_column_privilege(current_user,attrelid,attnum,op)) AND NOT EXISTS(SELECT 1 FROM stars WHERE attnum IS NULL OR NOT has_column_privilege(current_user,attrelid,attnum,'SELECT')) AS ready`,[JSON.stringify(fields),['parents','children','bookings','driverrequests']]);
 if(result?.ready!==true)throw fault('SQL_DIRECT_CREATION_ACL_REQUIRED');
}

export function createSchoolOfferExpiry(pool,auth,{directSchoolOffers=false,schedule=setTimeout,cancel=clearTimeout,onError=()=>process.stderr.write('SQL_SCHOOL_OFFERS_EXPIRY_FAILED\n')}={}){
 const terminal=createSchoolOfferTerminal(pool,{productionEnabled:true,driverAuth:scopedDriver(auth.sessions),directSchoolOffers});
 let active,timer,closed=false,started=false;
 const queue=()=>{if(!closed){timer=schedule(tick,30000);timer?.unref?.();}};
 function tick(){
  timer=undefined;
  if(closed||active)return;
  active=Promise.resolve().then(()=>terminal.expireBatch({limit:10})).catch(()=>onError()).finally(()=>{active=undefined;queue();});
  return active;
 }
 return Object.freeze({start(){if(!started&&!closed){started=true;queue();}},async stop(){closed=true;if(timer!==undefined)cancel(timer);await active;}});
}
