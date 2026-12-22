import {createSchoolOfferList} from '../../persistence/postgres/schoolOfferList.js';
import express from 'express';
import {verifyInstituteBridgeHistory} from './instituteBridgeLedger.js';
import {createSchoolOfferHttp} from '../../persistence/postgres/schoolOfferHttp.js';
import {createSchoolOfferQueue} from '../../persistence/postgres/schoolOfferQueue.js';
import {createSchoolOfferTerminal} from '../../persistence/postgres/schoolOfferAcceptance.js';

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
export function mountSchoolOfferRelease(app,pool,{sessions,clock}={}){
 // Legacy clients cannot safely consume a redacted offer or submit its generation.
 // Return a real empty list when none is assigned; require the current app otherwise.
 const legacyList=createSchoolOfferList(pool,{productionEnabled:true,driverAuth:scopedDriver(sessions),clock,includeDetails:false});
 app.get('/api/driver-request/offers',async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  const raw=req.get('authorization');
  const token=typeof raw==='string'&&raw.length<=8192&&/^Bearer ([A-Za-z0-9_.-]+)$/i.exec(raw)?.[1];
  if(!token)return res.status(401).json({success:false,code:'SCHOOL_OFFER_AUTH_REQUIRED'});
  try{
   const offers=await legacyList.list(token);
   if(!offers.length)return res.json({success:true,data:[]});
   return res.status(409).json({success:false,code:'SCHOOL_OFFER_APP_UPDATE_REQUIRED',message:'Update the Captain app to view and respond to your school offer.'});
  }catch(e){
   const status=[401,403].includes(e?.status)?e.status:503;
   return res.status(status).json({success:false,code:'SCHOOL_OFFER_UNAVAILABLE',message:'School offers could not be loaded.'});
  }
 });
 const routes=express.Router({strict:true,caseSensitive:true});
 routes.use('/admin-queue',createSchoolOfferQueue(pool,{sessions}));
 routes.use(createSchoolOfferHttp(pool,{productionEnabled:true,sessions,driverAuth:scopedDriver(sessions),clock,includeDetails:false,requireSuperAdminDispatch:true}));
 app.use(SCHOOL_OFFER_RELEASE_PATH,(req,res,next)=>isSchoolOfferReleasePath(req.originalUrl)?routes(req,res,next):next());
}
export function schoolOfferReleaseMode(env={}){
 const flag=env.ASAN_SCHOOL_OFFERS??'disabled';
 if(!['enabled','disabled'].includes(flag))throw fault('SQL_SCHOOL_OFFERS_FLAG_INVALID');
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
export async function assertSchoolOfferReleaseHistory(pool){
 const {rows}=await pool.query('SELECT name,ordinal,digest FROM asan_app.runtime_migrations ORDER BY ordinal');
 if(!['school-offers-16','institute-enrollment-documents-17','website-enquiries-18'].includes(await verifyInstituteBridgeHistory(rows)))throw fault('SQL_SCHOOL_OFFERS_MIGRATION_REQUIRED');
}
export async function assertSchoolOfferReleaseAcl(pool){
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
  [JSON.stringify(required),locks,newTables]);
 if(result?.ready!==true)throw fault('SQL_SCHOOL_OFFERS_ACL_REQUIRED');
}

export function createSchoolOfferExpiry(pool,auth,{schedule=setTimeout,cancel=clearTimeout,onError=()=>process.stderr.write('SQL_SCHOOL_OFFERS_EXPIRY_FAILED\n')}={}){
 const terminal=createSchoolOfferTerminal(pool,{productionEnabled:true,driverAuth:scopedDriver(auth.sessions)});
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
