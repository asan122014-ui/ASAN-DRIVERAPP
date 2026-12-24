import {createHash} from 'node:crypto';
import {saveEntity} from './entities.js';

const REMINDER_MS=3*24*60*60*1000;
const HOUR_MS=60*60*1000;
const stableId=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24);
const bounded=n=>{if(!Number.isInteger(n)||n<1||n>1000)throw new TypeError('batchSize must be an integer from 1 to 1000');return n;};
const instant=value=>{const date=new Date(value);if(!Number.isFinite(date.getTime()))throw new TypeError('Invalid maintenance time');return date;};

// No timers, Mongo connection, provider client, socket, or startup registration.
// Call only from the reviewed SQL runtime with its owned writable pool.
export function createWorkerMaintenance(pool){
 if(!pool||typeof pool.connect!=='function')throw new TypeError('An owned PostgreSQL pool is required');
 async function transaction(fn){const client=await pool.connect();try{await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 async function ttlCleanup({batchSize=100}={}){bounded(batchSize);return transaction(async client=>{const result=await client.query('SELECT asan_app.cleanup_expired($1) AS removed',[batchSize]);return {removed:Number(result.rows[0].removed)};});}
 async function expireOffers({batchSize=100,now=new Date()}={}){
  bounded(batchSize);now=instant(now);
  return transaction(async client=>{
   const rows=(await client.query(`SELECT * FROM asan_app.driverrequests WHERE status='Pending' AND "matchingStatus"='Offered' AND (("requestType"='new_driver' AND ("offerExpiresAt" IS NULL OR "offerExpiresAt"<=$1)) OR ("requestType"='existing_driver' AND "offerExpiresAt"<=$1)) ORDER BY coalesce("offerExpiresAt","updatedAt"),"_id" LIMIT $2 FOR UPDATE SKIP LOCKED`,[now,batchSize])).rows;
   let deadlinesFilled=0,adminExpired=0,existingExpired=0,held=0;
   for(const row of rows){
    let deadline=row.offerExpiresAt?new Date(row.offerExpiresAt):null;
    if(!deadline){if(!row.updatedAt){held++;continue;}deadline=new Date(new Date(row.updatedAt).getTime()+HOUR_MS);await client.query('UPDATE asan_app.driverrequests SET "offerExpiresAt"=$2 WHERE "_id"=$1',[row._id,deadline]);deadlinesFilled++;}
    if(deadline>now)continue;
    if(row.requestType==='existing_driver'){await client.query('UPDATE asan_app.driverrequests SET "offerExpiresAt"=NULL,"updatedAt"=$2 WHERE "_id"=$1',[row._id,now]);existingExpired++;continue;}
    const delayed=[...new Set([...(Array.isArray(row.delayedDriverIds)?row.delayedDriverIds:[]),...(Array.isArray(row.currentOfferDriverIds)?row.currentOfferDriverIds:[])])];
    await client.query(`UPDATE asan_app.driverrequests SET "matchingStatus"='Searching',"currentOfferDriverIds"='[]'::jsonb,"offerExpiresAt"=NULL,"delayedDriverIds"=$2::jsonb,"rejectionReason"=$3,"updatedAt"=$4 WHERE "_id"=$1`,[row._id,JSON.stringify(delayed),'The selected driver did not respond within one hour. Please assign another driver.',now]);adminExpired++;
   }
   return {examined:rows.length,deadlinesFilled,adminExpired,existingExpired,held};
  });
 }
 async function queueNotice(client,booking,event,now){
  const ended=event==='ended',date=new Date(booking.serviceEndsAt).toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata',day:'numeric',month:'short',year:'numeric'}),optedOut=booking.renewalDecision==='end';
  const recipients=[{kind:'parent',row:(await client.query('SELECT * FROM asan_app.active_parents WHERE "_id"=$1 FOR UPDATE',[booking.parentId])).rows[0]}];
  if(ended&&booking.assignedDriverId)recipients.push({kind:'driver',row:(await client.query('SELECT * FROM asan_app.active_drivers WHERE "driverId"=$1 FOR UPDATE',[booking.assignedDriverId])).rows[0]});
  let notices=0,pushes=0;
  for(const {kind,row} of recipients){
   if(!row||row.isActive===false||row.deletedAt)continue;
   const notificationKey=ended?'BOOKING_SERVICE_ENDED':'BOOKING_SERVICE_ENDING';
   const title=kind==='parent'?(ended?'Ride Service Ended':'Service Renewal Reminder'):(ended?'Monthly ride service ended':'Your monthly ride ends soon');
   const message=kind==='driver'?`The monthly booking ended on ${date}. Further rides need a new confirmed booking.`:ended?`Your paid service ended on ${date}. ${optedOut?'You chose to end after this month.':'Open your previous booking to continue the ride or end after this month.'} Your booking and payment history remain available.`:`Your monthly ride ends on ${date}. ${optedOut?'You chose to end after this month.':'Open your booking to review your service and choose whether to continue after it ends.'} No automatic payment will be taken.`;
   const id=stableId('booking-service',booking._id,event,kind),recipient=kind==='parent'?booking.parentId:booking.assignedDriverId;
   await saveEntity(client,'notifications',{_id:id,...(kind==='parent'?{parent:recipient}:{driver:recipient}),recipientType:kind,title,message,type:'general',notificationKey,meta:{bookingId:String(booking._id)},createdAt:now});notices++;
   const tokens=[...new Set((Array.isArray(row.fcmTokens)?row.fcmTokens:[]).filter(token=>typeof token==='string'&&token.trim()))];
   for(let offset=0;offset<tokens.length;offset+=500){await saveEntity(client,'pushdeliveries',{_id:stableId('booking-service-push',id,offset/500),recipientType:kind,tokens:tokens.slice(offset,offset+500),notification:{title,body:message},data:{bookingId:String(booking._id),notificationId:id,notificationKey,type:'general',recipientType:kind},createdAt:now});pushes++;}
  }
  return {notices,pushes};
 }
 async function expireServices({batchSize=100,now=new Date()}={}){
  bounded(batchSize);now=instant(now);
  return transaction(async client=>{
   const bookings=(await client.query(`SELECT * FROM asan_app.bookings WHERE status='active' AND "serviceEndsAt" IS NOT NULL AND "serviceEndsAt"<=$1 AND ("serviceEndsAt"<=$2 OR "serviceReminderAt" IS NULL) ORDER BY "serviceEndsAt","_id" LIMIT $3 FOR UPDATE SKIP LOCKED`,[new Date(now.getTime()+REMINDER_MS),now,batchSize])).rows;
   let expired=0,reminded=0,notices=0,pushes=0;
   for(const booking of bookings){
    const ended=new Date(booking.serviceEndsAt)<=now;
    if(ended){
     await client.query(`UPDATE asan_app.bookings SET status='expired',"updatedAt"=$2 WHERE "_id"=$1`,[booking._id,now]);
     await client.query(`UPDATE asan_app.children SET "driverId"='',"activeBookingId"=NULL,"updatedAt"=$2 WHERE "activeBookingId"=$1`,[booking._id,now]);
     // Compare the old driver and exact active-booking reference; renewed assignments survive.
     await client.query(`UPDATE asan_app.parents p SET "driverId"='',"updatedAt"=$3 WHERE p."_id"=$1 AND p."driverId"=$2 AND NOT EXISTS(SELECT 1 FROM asan_app.children c WHERE c."parentId"=p."_id" AND c."driverId"=$2)`,[booking.parentId,booking.assignedDriverId,now]);expired++;
    }else{await client.query('UPDATE asan_app.bookings SET "serviceReminderAt"=$2,"updatedAt"=$2 WHERE "_id"=$1',[booking._id,now]);reminded++;}
    const queued=await queueNotice(client,booking,ended?'ended':'ending',now);notices+=queued.notices;pushes+=queued.pushes;
   }
   return {examined:bookings.length,expired,reminded,notices,pushes};
  });
 }
 async function billInstituteFees({batchSize=100}={}){bounded(batchSize);return {status:'held',reason:'TASK_6_BILLING_RECONCILIATION_REQUIRED',created:0};}
 return Object.freeze({ttlCleanup,expireOffers,expireServices,billInstituteFees});
}
