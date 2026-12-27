import {queueCaptainNotice} from './captainNotices.js';
import {randomBytes} from 'node:crypto';
const bookingFields='"_id","childId","childIds","assignedDriverId","requestedDriverId","driverChoice","paidAt","paymentId","couponAppliedAt",status,quote';
const requestFields='"childId","assignedDriverId","requestedDriverId","currentOfferDriverIds","offeredDriverIds","rejectedDriverIds","delayedDriverIds","offerExpiresAt","matchingStatus","requestType",status';
const validId=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const problem=(status,code)=>Object.assign(new Error(code),{status,code});
const scopeSQL=`jsonb_build_object('childId',b."childId",'childIds',b."childIds",'quote',b.quote,'route',b.route)`;
const generationOK=v=>Number.isInteger(v)&&v>=1&&v<=3;
const held=()=>problem(409,'SCHOOL_OFFER_NOT_AVAILABLE');

// Isolated acceptance only. Requires an already-dispatched, finite, SQL School
// offer; opened offers must not be bulk-imported as actionable on cutover.
export function createSchoolOfferAcceptance(pool,{testOnly,productionEnabled,directSchoolOffers=false,legacyDirectOnly=false,driverAuth,clock=()=>new Date()}={}){
 if((testOnly===true)===(productionEnabled===true)||legacyDirectOnly&&(!productionEnabled||!directSchoolOffers)||typeof pool?.connect!=='function'||typeof driverAuth?.authenticate!=='function')throw TypeError('Explicit isolated School offer acceptance required');
 async function accept(token,requestId,generation=1){
  if(!validId(requestId)||!generationOK(generation))throw problem(404,'SCHOOL_OFFER_NOT_FOUND');
  const {row:identity}=await driverAuth.authenticate(token);
  const c=await pool.connect();
  try{
   await c.query('BEGIN');
   // Parent -> booking -> request -> driver, matching cancellation and
   // checkout's booking-before-driver ordering. Never trust cross-row IDs
   // read here until rechecked against the locked rows below.
   const hint=(await c.query('SELECT "parentId","bookingId" FROM asan_app.driverrequests WHERE "_id"=$1',[requestId])).rows[0];
   if(!validId(hint?.parentId)||!validId(hint?.bookingId))throw held();
   const parent=(await c.query(`SELECT "_id" FROM asan_app.parents WHERE "_id"=$1 AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL FOR UPDATE`,[hint.parentId])).rows[0];
   if(!parent)throw held();
   const booking=(await c.query(`SELECT ${bookingFields} FROM asan_app.bookings WHERE "_id"=$1 AND "parentId"=$2 AND "driverRequestId"=$3 FOR UPDATE`,[hint.bookingId,parent._id,requestId])).rows[0];
   if(!booking||booking.assignedDriverId||booking.paidAt||booking.paymentId||booking.couponAppliedAt)throw held();
   const request=(await c.query(`SELECT ${requestFields} FROM asan_app.driverrequests WHERE "_id"=$1 AND "parentId"=$2 AND "bookingId"=$3 FOR UPDATE`,[requestId,parent._id,booking._id])).rows[0];
   const ids=booking.childIds;
   if(!Array.isArray(ids)||ids.length>20||ids.some(value=>!validId(value))||new Set(ids).size!==ids.length||!validId(booking.childId)||(ids.length&&!ids.includes(booking.childId)))throw held();
   const children=ids.length?ids:[booking.childId];
   if(Number(booking.quote?.childCount)!==children.length)throw held();
   const owned=(await c.query(`SELECT "_id","activeBookingId","driverId" FROM asan_app.children WHERE "_id"=ANY($1::text[]) AND "parentId"=$2 AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL ORDER BY "_id" FOR UPDATE`,[[...children].sort(),parent._id])).rows;
   if(owned.length!==children.length||owned.some(child=>child.activeBookingId||child.driverId&&child.driverId!==identity?.driverId))throw held();
   // verifyAccess takes a relational account/session SHARE lock in this
   // transaction; no driver-row mutation requires a lock upgrade.
   const {row:driver}=await driverAuth.authenticate(token,c);
   if(!identity||!driver||driver._id!==identity._id||!driver.driverId||driver.status!=='approved'||driver.isActive!==true||driver.deletedAt||driver.accountSource!=='individual'||driver.instituteId)throw held();
   const date=new Date(clock());
   if(!Number.isFinite(+date))throw TypeError('Invalid acceptance clock');
   if(!request||request.childId!==booking.childId||!validId(booking.childId)||request.status!=='Pending'||request.matchingStatus!=='Offered'||request.assignedDriverId||!request.offerExpiresAt||!(+new Date(request.offerExpiresAt)>+date)||
    !Array.isArray(request.currentOfferDriverIds)||!request.currentOfferDriverIds.includes(driver.driverId)||
    !Array.isArray(request.offeredDriverIds)||!request.offeredDriverIds.includes(driver.driverId)||
    !Array.isArray(request.rejectedDriverIds)||request.rejectedDriverIds.includes(driver.driverId)||
    !Array.isArray(request.delayedDriverIds)||request.delayedDriverIds.includes(driver.driverId))throw held();
   const direct=request.requestType==='existing_driver'&&booking.driverChoice==='existing'&&booking.status==='awaiting_driver'&&request.requestedDriverId===driver.driverId&&booking.requestedDriverId===driver.driverId;
   const matched=request.requestType==='new_driver'&&booking.driverChoice==='new'&&booking.status==='driver_searching'&&!booking.requestedDriverId&&!request.requestedDriverId;
   if(legacyDirectOnly&&!direct||!matched&&(!direct||productionEnabled===true&&!directSchoolOffers))throw held();
   if(direct&&(generation!==1||driver.vehicleType!==booking.quote?.vehicleType?.toLowerCase?.()))throw held();
   if((await c.query('SELECT 1 FROM asan_app.booking_checkout_intents WHERE booking_id=$1 UNION ALL SELECT 1 FROM asan_app.bookingpayments WHERE "bookingId"=$1 LIMIT 1',[booking._id])).rows.length)throw held();
   // Only an edition issued by the isolated SQL dispatch service can advance.
   // Exact booking snapshot and deadline must still match. Legacy offers never
   // get an issuance row merely because their imported state says Offered.
   const evidence=(await c.query(`UPDATE asan_app.school_offer_issuance o SET accepted_at=$5 FROM asan_app.bookings b
    WHERE o.request_id=$1 AND o.generation=$8 AND o.booking_id=b."_id" AND b."_id"=$2 AND o.parent_id=$3 AND o.driver_id=$4 AND o.driver_ref=$6
      AND o.expires_at=$7 AND o.issued_at<=$5 AND o.expires_at>$5 AND o.accepted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM asan_app.school_offer_terminal t WHERE t.request_id=o.request_id AND t.generation=o.generation)
      AND (CASE WHEN $9::boolean THEN o.issuer_id IS NULL ELSE o.issuer_id IS NOT NULL END) AND o.booking_scope=${scopeSQL} RETURNING o.request_id`,[requestId,booking._id,parent._id,driver._id,date,driver.driverId,request.offerExpiresAt,generation,direct])).rows;
   if(evidence.length!==1)throw held();
   await c.query(`UPDATE asan_app.driverrequests SET status='Assigned',"matchingStatus"='Accepted',"assignedDriverId"=$2,"assignedAt"=$3,"respondedAt"=$3,"offerExpiresAt"=NULL,"currentOfferDriverIds"='[]',"rejectionReason"='',"updatedAt"=$3 WHERE "_id"=$1`,[requestId,driver.driverId,date]);
   await c.query(`UPDATE asan_app.bookings SET status='awaiting_payment',"assignedDriverId"=$2,"updatedAt"=$3 WHERE "_id"=$1`,[booking._id,driver.driverId,date]);
   await c.query(`INSERT INTO asan_app.notifications("_id",parent,"recipientType",title,message,type,priority,"notificationKey",meta,"createdAt","updatedAt") VALUES($1,$2,'parent','Driver accepted your request','Complete payment to start the service.','driver_request_accepted','high','BOOKING_DRIVER_ACCEPTED',$3::jsonb,$4,$4)`,[randomBytes(12).toString('hex'),parent._id,JSON.stringify({bookingId:booking._id,requestId}),date]);
   await queueCaptainNotice(c,{driverRef:driver.driverId,key:"CAPTAIN_REQUEST_ACCEPTED",sourceId:requestId,generation,at:date});
   // Links/activation are payment-side only. No provider or session work.
   await c.query('COMMIT');
   return {requestId,bookingId:booking._id,status:'awaiting_payment'};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 return Object.freeze({accept});
}


// The public reference is a business identifier, never a private SQL account ID.
export const isSchoolNomineeRef=v=>typeof v==='string'&&/^ASAN-[A-Z0-9]{1,40}$/.test(v);
async function nominationScope(c,requestId,lock){
   const lockRow=lock?' FOR UPDATE':'';
   const hint=(await c.query('SELECT "parentId","bookingId" FROM asan_app.driverrequests WHERE "_id"=$1',[requestId])).rows[0];
   if(!validId(hint?.parentId)||!validId(hint?.bookingId))throw held();
   const parent=(await c.query(`SELECT "_id" FROM asan_app.parents WHERE "_id"=$1 AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL ${lockRow}`,[hint.parentId])).rows[0];
   if(!parent)throw held();
   const booking=(await c.query(`SELECT ${bookingFields} FROM asan_app.bookings WHERE "_id"=$1 AND "parentId"=$2 AND "driverRequestId"=$3 ${lockRow}`,[hint.bookingId,parent._id,requestId])).rows[0];
   if(!booking||booking.driverChoice!=='new'||booking.status!=='driver_searching'||booking.requestedDriverId||booking.assignedDriverId||booking.paidAt||booking.paymentId||booking.couponAppliedAt)throw held();
   const request=(await c.query(`SELECT ${requestFields} FROM asan_app.driverrequests WHERE "_id"=$1 AND "parentId"=$2 AND "bookingId"=$3 ${lockRow}`,[requestId,parent._id,booking._id])).rows[0];
   if(!request||request.requestType!=='new_driver'||request.status!=='Pending'||request.assignedDriverId||request.requestedDriverId||request.offerExpiresAt||request.childId!==booking.childId||!Array.isArray(request.currentOfferDriverIds)||request.currentOfferDriverIds.length!==0)throw held();
   const prior=(await c.query(`SELECT o.request_id,o.generation,o.booking_id,o.parent_id,o.driver_id,o.issuer_id,o.driver_ref,o.booking_scope,o.issued_at,o.expires_at,o.accepted_at,o.booking_scope=${scopeSQL} AS "scopeMatches",t.disposition
    FROM asan_app.school_offer_issuance o JOIN asan_app.bookings b ON b."_id"=o.booking_id
    LEFT JOIN asan_app.school_offer_terminal t ON t.request_id=o.request_id AND t.generation=o.generation
    WHERE o.request_id=$1 ORDER BY o.generation DESC LIMIT 1`,[requestId])).rows[0];
   let generation=1;
   if(prior){
    if(prior.generation>=3||request.matchingStatus!=='Exhausted'||prior.booking_id!==booking._id||prior.parent_id!==parent._id||prior.accepted_at||!prior.scopeMatches||
       !['declined','expired'].includes(prior.disposition))throw held();
    generation=prior.generation+1;
   }else if(request.matchingStatus!=='Searching'||
      ![request.offeredDriverIds,request.delayedDriverIds,request.rejectedDriverIds].every(ids=>Array.isArray(ids)&&ids.length===0))throw held();
   if(![request.offeredDriverIds,request.delayedDriverIds,request.rejectedDriverIds].every(Array.isArray))throw held();
   const ids=booking.childIds;
   if(!Array.isArray(ids)||ids.length>20||ids.some(value=>!validId(value))||new Set(ids).size!==ids.length||!validId(booking.childId)||(ids.length&&!ids.includes(booking.childId)))throw held();
   const children=ids.length?ids:[booking.childId];
   if(Number(booking.quote?.childCount)!==children.length)throw held();
   const owned=(await c.query(`SELECT "_id","driverId","activeBookingId" FROM asan_app.children WHERE "_id"=ANY($1::text[]) AND "parentId"=$2 AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL ORDER BY "_id" ${lockRow}`,[[...children].sort(),parent._id])).rows;
   if(owned.length!==children.length||owned.some(child=>child.driverId||child.activeBookingId))throw held();
   const vehicle=booking.quote?.vehicleType?.toLowerCase?.();
   if(!['auto','van'].includes(vehicle))throw held();
   if((await c.query('SELECT 1 FROM asan_app.booking_checkout_intents WHERE booking_id=$1 UNION ALL SELECT 1 FROM asan_app.bookingpayments WHERE "bookingId"=$1 LIMIT 1',[booking._id])).rows.length)throw held();
   return {parent,booking,prior,generation,vehicle};
}
export function createSchoolNomineeRead(pool,{testOnly,productionEnabled,sessions}={}){
 if((testOnly===true)===(productionEnabled===true)||typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('Explicit isolated School nominee read required');
 return Object.freeze({async list(token,requestId){
  if(!validId(requestId))throw problem(400,'SCHOOL_OFFER_SCOPE_INVALID');
  const c=await pool.connect();
  try{
   await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
   const admin=await sessions.verifyAccess(token,{kind:'admin'},c);
   if(!validId(admin?._id)||!['superadmin','reviewer'].includes(admin.role))throw problem(403,'SCHOOL_OFFER_ADMIN_REQUIRED');
   const {booking,prior,vehicle}=await nominationScope(c,requestId,false);
   const {rows}=await c.query(`SELECT d."driverId" FROM asan_app.drivers d
    WHERE d."driverId" ~ '^ASAN-[A-Z0-9]{1,40}$' AND d."isActive"=true AND d."deletedAt" IS NULL AND d.status='approved'
      AND d."accountSource"='individual' AND d."instituteId" IS NULL AND d."vehicleType"=$2
      AND NOT EXISTS(SELECT 1 FROM asan_app.school_offer_issuance o WHERE o.request_id=$1 AND (o.driver_id=d."_id" OR o.driver_ref=d."driverId"))
    ORDER BY d."driverId" LIMIT 21`,[requestId,vehicle]);
   await c.query('COMMIT');
   return {requestId,bookingId:booking._id,previousGeneration:prior?.generation??null,drivers:rows.slice(0,20).map(row=>({driverId:row.driverId})),hasMore:rows.length>20};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }});
}
// Bounded admin issuance. Later generations require exact terminal evidence,
// an explicit prior generation, and a nominee not previously offered.
export function createSchoolOfferDispatch(pool,{testOnly,productionEnabled,sessions,requireSuperAdminDispatch=false,clock=()=>new Date()}={}){
 if((testOnly===true)===(productionEnabled===true)||typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('Explicit isolated School offer dispatch required');
 return Object.freeze({async issue(token,{requestId,driverId,driverRef,previousGeneration}={}){
  if(!validId(requestId)||(driverRef===undefined?!validId(driverId):driverId!==undefined||!isSchoolNomineeRef(driverRef))||(previousGeneration!==undefined&&!generationOK(previousGeneration)))throw problem(400,'SCHOOL_OFFER_SCOPE_INVALID');
  const c=await pool.connect();
  try{
   await c.query('BEGIN');
   const admin=await sessions.verifyAccess(token,{kind:'admin'},c);
   if(!validId(admin?._id)||!((productionEnabled===true||requireSuperAdminDispatch)?admin.role==='superadmin':['superadmin','reviewer'].includes(admin.role)))throw problem(403,'SCHOOL_OFFER_ADMIN_REQUIRED');
   const {parent,booking,prior,generation,vehicle}=await nominationScope(c,requestId,true);
   if(previousGeneration!==(prior?.generation??undefined))throw held();
   const driver=(await c.query(`SELECT "_id","driverId", "vehicleType" FROM asan_app.drivers WHERE (CASE WHEN $2::text IS NULL THEN "_id"=$1 ELSE "driverId"=$2 END) AND "isActive"=true AND "deletedAt" IS NULL AND status='approved' AND "accountSource"='individual' AND "instituteId" IS NULL FOR SHARE`,[driverId??null,driverRef??null])).rows[0];
   if(!driver?.driverId||!['auto','van'].includes(driver.vehicleType)||driver.vehicleType!==vehicle)throw held();
   if((await c.query('SELECT 1 FROM asan_app.school_offer_issuance WHERE request_id=$1 AND (driver_id=$2 OR driver_ref=$3)',[requestId,driver._id,driver.driverId])).rows.length)throw held();
   const date=new Date(clock());
   if(!Number.isFinite(+date)||prior&&+date<+new Date(prior.issued_at))throw held();
   const expiry=new Date(+date+15*60*1000);
   const proof=(await c.query(`INSERT INTO asan_app.school_offer_issuance(request_id,generation,booking_id,parent_id,driver_id,issuer_id,driver_ref,booking_scope,issued_at,expires_at)
    SELECT $1,$9,b."_id",$3,$4,$5,$6,${scopeSQL},$7,$8 FROM asan_app.bookings b WHERE b."_id"=$2 ON CONFLICT DO NOTHING RETURNING request_id`,[requestId,booking._id,parent._id,driver._id,admin._id,driver.driverId,date,expiry,generation])).rows;
   if(proof.length!==1)throw held();
   await c.query(`UPDATE asan_app.driverrequests SET "matchingStatus"='Offered',"currentOfferDriverIds"=$2::jsonb,"offeredDriverIds"="offeredDriverIds"||$2::jsonb,"offerExpiresAt"=$3,"updatedAt"=$4 WHERE "_id"=$1`,[requestId,JSON.stringify([driver.driverId]),expiry,date]);
   await queueCaptainNotice(c,{driverRef:driver.driverId,key:"CAPTAIN_NEW_RIDE_REQUEST",sourceId:requestId,generation,at:date,detail:"You have a new School ride request. Review the details and respond."});
   // Proof row is the durable audit: exact signed actor, binding and deadline.
   await c.query('COMMIT');
   return {requestId,bookingId:booking._id,generation,expiresAt:expiry.toISOString()};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }});
}

// No redispatch or acceptance reset. Request, booking, proof and terminal
// receipt serialize through the same booking/request authorities.
export function createSchoolOfferTerminal(pool,{testOnly,productionEnabled,directSchoolOffers=false,legacyDirectOnly=false,driverAuth,clock=()=>new Date()}={}){
 if((testOnly===true)===(productionEnabled===true)||legacyDirectOnly&&(!productionEnabled||!directSchoolOffers)||typeof pool?.connect!=='function'||typeof pool?.query!=='function'||typeof driverAuth?.authenticate!=='function')throw TypeError('Explicit isolated School offer terminal configuration required');
 const dateNow=()=>{const date=new Date(clock());if(!Number.isFinite(+date))throw TypeError('Invalid terminal clock');return date;};
 async function finish(requestId,generation,mode,token){
  if(!validId(requestId)||!generationOK(generation))throw held();
  const c=await pool.connect();
  try{
   await c.query('BEGIN');
   const hint=(await c.query('SELECT booking_id,parent_id FROM asan_app.school_offer_issuance WHERE request_id=$1 AND generation=$2',[requestId,generation])).rows[0];
   if(!hint)throw held();
   const p=(await c.query('SELECT "_id","accountSource","instituteId","isActive","deletedAt" FROM asan_app.parents WHERE "_id"=$1 FOR UPDATE',[hint.parent_id])).rows[0];
   const b=p&&(await c.query(`SELECT ${bookingFields} FROM asan_app.bookings b WHERE b."_id"=$1 AND b."parentId"=$2 AND b."driverRequestId"=$3 FOR UPDATE`,[hint.booking_id,p._id,requestId])).rows[0];
   const r=b&&(await c.query(`SELECT ${requestFields} FROM asan_app.driverrequests WHERE "_id"=$1 AND "parentId"=$2 AND "bookingId"=$3 FOR UPDATE`,[requestId,p._id,b._id])).rows[0];
   if(!r||p.accountSource!=='individual'||p.instituteId||!p.isActive||p.deletedAt)throw held();
   const o=(await c.query(`SELECT o.request_id,o.generation,o.booking_id,o.parent_id,o.driver_id,o.issuer_id,o.driver_ref,o.booking_scope,o.issued_at,o.expires_at,o.accepted_at,o.booking_scope=${scopeSQL} AS "scopeMatches" FROM asan_app.school_offer_issuance o JOIN asan_app.bookings b ON b."_id"=o.booking_id WHERE o.request_id=$1 AND o.booking_id=$2 AND o.parent_id=$3 AND o.generation=$4 FOR UPDATE OF o`,[requestId,b._id,p._id,generation])).rows[0];
   if(!o||legacyDirectOnly&&o.issuer_id!==null)throw held();
   if(mode==='declined'){
    const {row:d}=await driverAuth.authenticate(token,c);
    if(!d||d._id!==o.driver_id||d.driverId!==o.driver_ref||d.status!=='approved'||d.accountSource!=='individual'||d.instituteId||d.deletedAt||!d.isActive)throw held();
   }
   const prior=(await c.query('SELECT disposition FROM asan_app.school_offer_terminal WHERE request_id=$1 AND generation=$2',[requestId,generation])).rows[0];
   if(prior){if(prior.disposition!==mode)throw held();await c.query('COMMIT');return {requestId,disposition:mode,changed:false};}
   const date=dateNow(),expiry=+new Date(o.expires_at);
   if(o.accepted_at||!o.scopeMatches||+new Date(o.issued_at)>+date||(mode==='declined'?+date>=expiry:+date<expiry)||
      !(o.issuer_id!==null&&b.status==='driver_searching'&&b.driverChoice==='new'&&!b.requestedDriverId&&r.requestType==='new_driver'&&!r.requestedDriverId||
        directSchoolOffers&&o.issuer_id===null&&generation===1&&b.status==='awaiting_driver'&&b.driverChoice==='existing'&&b.requestedDriverId===o.driver_ref&&r.requestType==='existing_driver'&&r.requestedDriverId===o.driver_ref)||
      b.assignedDriverId||b.paymentId||b.paidAt||b.couponAppliedAt||
      r.childId!==b.childId||r.status!=='Pending'||r.matchingStatus!=='Offered'||r.assignedDriverId||
      +new Date(r.offerExpiresAt)!==expiry||!Array.isArray(r.currentOfferDriverIds)||r.currentOfferDriverIds.length!==1||r.currentOfferDriverIds[0]!==o.driver_ref||
      !Array.isArray(r.offeredDriverIds)||!r.offeredDriverIds.includes(o.driver_ref))throw held();
   if((await c.query('SELECT 1 FROM asan_app.booking_checkout_intents WHERE booking_id=$1 UNION ALL SELECT 1 FROM asan_app.bookingpayments WHERE "bookingId"=$1 LIMIT 1',[b._id])).rows.length)throw held();
   await c.query('INSERT INTO asan_app.school_offer_terminal(request_id,generation,disposition,recorded_at) VALUES($1,$2,$3,$4)',[requestId,generation,mode,date]);
   // Stay in driver_searching, not payment; mark the request exhausted.
   // Explicit terminal receipt blocks immutable one-off proof reuse.
   await c.query(`UPDATE asan_app.driverrequests SET "matchingStatus"='Exhausted',
    "currentOfferDriverIds"='[]',"respondedAt"=$3,"updatedAt"=$3,"offerExpiresAt"=NULL,"rejectionReason"='Offer closed',
    "rejectedDriverIds"=CASE WHEN $4='declined' THEN "rejectedDriverIds"||$2::jsonb ELSE "rejectedDriverIds" END,
    "delayedDriverIds"=CASE WHEN $4='expired' THEN "delayedDriverIds"||$2::jsonb ELSE "delayedDriverIds" END
    WHERE "_id"=$1`,[requestId,JSON.stringify([o.driver_ref]),date,mode]);
   await c.query('UPDATE asan_app.bookings SET "updatedAt"=$2 WHERE "_id"=$1',[b._id,date]);
   if(o.issuer_id===null){
    const ended=mode==='declined';
    await c.query('INSERT INTO asan_app.notifications("_id",parent,"recipientType",title,message,type,priority,"notificationKey",meta,"createdAt","updatedAt") VALUES($1,$2,\'parent\',$3,$4,\'driver_request_rejected\',\'low\',$5,$6::jsonb,$7,$7)',[randomBytes(12).toString('hex'),p._id,ended?'Captain declined your request':'Captain request expired',ended?'You can cancel this request and choose another Captain.':'The Captain did not respond before the offer expired. You can cancel this request and choose another Captain.',ended?'DIRECT_OFFER_DECLINED':'DIRECT_OFFER_EXPIRED',JSON.stringify({bookingId:b._id,requestId}),date]);
   }
   await queueCaptainNotice(c,{driverRef:o.driver_ref,key:mode==="declined"?"CAPTAIN_REQUEST_DECLINED":"CAPTAIN_REQUEST_EXPIRED",sourceId:requestId,generation,at:date});
   await c.query('COMMIT');return {requestId,disposition:mode,changed:true};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }
 return Object.freeze({
  async decline(token,requestId,generation=1){await driverAuth.authenticate(token);return finish(requestId,generation,'declined',token);},
  async expireBatch({limit=10}={}){
   if(!Number.isInteger(limit)||limit<1||limit>20)throw TypeError('Expiry batch limit must be between 1 and 20');
   const {rows}=await pool.query(`SELECT o.request_id,o.generation FROM asan_app.school_offer_issuance o
    JOIN asan_app.driverrequests r ON r."_id"=o.request_id AND r."bookingId"=o.booking_id
    JOIN asan_app.bookings b ON b."_id"=o.booking_id
    WHERE o.accepted_at IS NULL AND o.expires_at<=$1 AND (b.status='driver_searching' OR ($3::boolean AND b.status='awaiting_driver' AND o.issuer_id IS NULL)) AND r.status='Pending' AND r."matchingStatus"='Offered'
      AND NOT EXISTS(SELECT 1 FROM asan_app.school_offer_terminal t WHERE t.request_id=o.request_id AND t.generation=o.generation)
    ORDER BY o.expires_at,o.request_id LIMIT $2`,[dateNow(),limit,directSchoolOffers]);
   const results=[];for(const row of rows){try{results.push(await finish(row.request_id,row.generation,'expired'));}catch(e){if(e?.code!=='SCHOOL_OFFER_NOT_AVAILABLE')throw e;results.push({requestId:row.request_id,changed:false,held:true});}}
   return results;
  }
 });
}
