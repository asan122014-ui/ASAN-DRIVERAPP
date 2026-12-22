import {assertActivityDelivery} from './activityProvenance.js';
import {randomUUID, createHash} from 'node:crypto';
import {createInstituteDeletion} from './instituteDeletion.js';

const bound=(n,max=100)=>{if(!Number.isInteger(n)||n<1||n>max)throw new TypeError('Invalid worker batch size');return n;};
const fail=(code,extra={})=>Object.assign(new Error(code),extra);
const hash=value=>createHash('sha256').update(value).digest('hex');
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const errorCode=error=>/^[A-Z][A-Z0-9_]{2,60}$/.test(error?.message??'')?error.message:'WORKER_PROVIDER_ERROR';

// No provider SDK, .env file, pool constructor, network connection or timer is
// opened by importing this module. All effects need an explicitly supplied adapter.
export function createPostgresWorkers(pool,{sendEmail,sendPush,deleteObject,emailConfig,maintenance,activity,now=()=>new Date(),leaseMs=120000,providerTimeoutMs=Math.min(20000,Math.floor(leaseMs/2))}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function')throw new TypeError('Owned PostgreSQL pool required');
 if(!Number.isInteger(leaseMs)||leaseMs<1000||leaseMs>300000)throw new TypeError('Invalid lease duration');
 if(!Number.isInteger(providerTimeoutMs)||providerTimeoutMs<25||providerTimeoutMs>=leaseMs)throw new TypeError('Invalid provider timeout');
 async function providerCall(adapter,args){const controller=new AbortController();let timer;try{return await Promise.race([Promise.resolve().then(()=>adapter(...args,{signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(fail('WORKER_PROVIDER_TIMEOUT'));},providerTimeoutMs);})]);}finally{clearTimeout(timer);controller.abort();}}
 const clock=()=>{const d=now();if(!(d instanceof Date)||!Number.isFinite(+d))throw new TypeError('Invalid worker clock');return d;};
 async function tx(work){const c=await pool.connect();try{await c.query('BEGIN');const r=await work(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 async function deliverySnapshot(work){const c=await pool.connect();try{await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');const r=await work(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 async function enqueue(client,kind,target,payload={},key=kind+'/'+target,firstAttempt=null){await client.query(`INSERT INTO asan_app.worker_jobs(key,kind,target,payload,available_at,first_attempt_at) VALUES($1,$2,$3,$4::jsonb,$5,$6) ON CONFLICT(key) DO NOTHING`,[key,kind,target,JSON.stringify(payload),clock(),firstAttempt]);}
 async function claim(kind,key=null){
  return tx(async c=>{
   const at=clock();
   // FCM has no idempotency key: an expired in-flight lease has an unknown
   // delivery outcome, so it is held for reconciliation instead of resent.
   if(kind==='push')await c.query(`UPDATE asan_app.worker_jobs SET status='uncertain',lease=NULL,lease_until=NULL,last_error='PUSH_OUTCOME_UNKNOWN',updated_at=$1 WHERE key IN (SELECT key FROM asan_app.worker_jobs WHERE kind='push' AND status='processing' AND lease_until<=$1 LIMIT 50 FOR UPDATE SKIP LOCKED)`,[at]);
   const row=(await c.query(`SELECT * FROM asan_app.worker_jobs WHERE kind=$1 AND ($3::text IS NULL OR key=$3) AND available_at<=$2 AND (status='pending' OR ($1<>'push' AND status='processing' AND lease_until<=$2)) ORDER BY available_at,key LIMIT 1 FOR UPDATE SKIP LOCKED`,[kind,at,key])).rows[0];
   if(!row)return null;
   if(row.attempts>=10||(kind==='email'||kind==='rejection')&&row.first_attempt_at&&+at-+new Date(row.first_attempt_at)>=23*3600000){await c.query(`UPDATE asan_app.worker_jobs SET status='failed',lease=NULL,lease_until=NULL,last_error='WORKER_RETRY_WINDOW_EXPIRED',updated_at=$2 WHERE key=$1`,[row.key,at]);return null;}
   const lease=randomUUID();return (await c.query(`UPDATE asan_app.worker_jobs SET status='processing',attempts=attempts+1,first_attempt_at=coalesce(first_attempt_at,$2),lease=$3,lease_until=$4,updated_at=$2 WHERE key=$1 RETURNING *`,[row.key,at,lease,new Date(+at+leaseMs)])).rows[0];
  });
 }
 async function complete(job,status='done',apply){return tx(async c=>{const owned=(await c.query(`SELECT * FROM asan_app.worker_jobs WHERE key=$1 AND status='processing' AND lease=$2 AND lease_until>$3 FOR UPDATE`,[job.key,job.lease,clock()])).rows[0];if(!owned)return false;if(apply)await apply(c);await c.query(`UPDATE asan_app.worker_jobs SET status=$3,lease=NULL,lease_until=NULL,payload=CASE WHEN kind='storage' AND $3 IN ('done','cancelled') THEN '{}'::jsonb ELSE payload END,updated_at=$4 WHERE key=$1 AND lease=$2`,[job.key,job.lease,status,clock()]);return true;});}
 async function defer(job,error,{uncertain=false}={}){return tx(async c=>{const status=uncertain?'uncertain':error?.retryable===false||job.attempts>=10?'failed':'pending';await c.query(`UPDATE asan_app.worker_jobs SET status=$3,lease=NULL,lease_until=NULL,last_error=$4,available_at=$5,updated_at=$6 WHERE key=$1 AND status='processing' AND lease=$2 AND lease_until>$6`,[job.key,job.lease,status,errorCode(error),new Date(+clock()+Math.min(1800000,15000*2**Math.min(job.attempts,7))),clock()]);});}
 async function discover({batchSize=50}={}){
  bound(batchSize);return tx(async c=>{
   for(const row of (await c.query(`SELECT "_id","createdAt" FROM asan_app.admin_email_outbox o WHERE o."_id" NOT LIKE 'website-enquiry-%' AND NOT EXISTS(SELECT 1 FROM asan_app.worker_jobs w WHERE w.key='email/'||o."_id") AND status IN ('pending','processing') AND "availableAt"<=$1 ORDER BY "availableAt","_id" LIMIT $2`,[clock(),batchSize])).rows)await enqueue(c,'email',row._id,{},'email/'+row._id,row.createdAt);
   for(const row of (await c.query(`SELECT "_id" FROM asan_app.pushdeliveries p WHERE NOT EXISTS(SELECT 1 FROM asan_app.worker_jobs w WHERE w.key='push/'||p."_id") AND "availableAt"<=$1 AND "expiresAt">$1 ORDER BY "availableAt","_id" LIMIT $2`,[clock(),batchSize])).rows)await enqueue(c,'push',row._id);
   for(const row of (await c.query(`SELECT "_id","rejectedAt" FROM asan_app.rejecteddrivers r WHERE NOT EXISTS(SELECT 1 FROM asan_app.worker_jobs w WHERE w.key='rejection/'||r."_id") AND active=true AND "emailSent"=false ORDER BY "rejectedAt","_id" LIMIT $1`,[batchSize])).rows)await enqueue(c,'rejection',row._id,{},'rejection/'+row._id,row.rejectedAt);
   const assetKey=`('storage/instituteenrollmentassets/'||a."_id"||'/publicId/'||md5(a."publicId"))`;
   for(const row of (await c.query(`SELECT "_id","publicId",${assetKey} job_key FROM asan_app.instituteenrollmentassets a WHERE NOT EXISTS(SELECT 1 FROM asan_app.worker_jobs w WHERE w.key=${assetKey}) AND "cleanupPending"=true AND "deletedAt" IS NOT NULL ORDER BY "_id" LIMIT $1`,[batchSize])).rows)await enqueue(c,'storage',row._id,{table:'instituteenrollmentassets',field:'publicId',ref:row.publicId},row.job_key);
   for(const field of ['morningDrop','afternoonPickup']){
    // Invalid legacy date JSON is quarantined by omission, not a cast exception
    // that prevents all other rows from being processed.
    const photoKey=`('storage/trips/'||t."_id"||'/'||$3||'/'||md5(t.${quote(field)}::text))`;
    const rows=(await c.query(`SELECT "_id",${quote(field)} photo,${photoKey} job_key FROM asan_app.trips t WHERE NOT EXISTS(SELECT 1 FROM asan_app.worker_jobs w WHERE w.key=${photoKey}) AND ${quote(field)}->>'publicId' IS NOT NULL AND asan_app.worker_photo_due(${quote(field)},$2) ORDER BY "_id" LIMIT $1`,[batchSize,clock(),field])).rows;
    for(const row of rows){if(Number.isFinite(Date.parse(row.photo.expiresAt))&&+new Date(row.photo.expiresAt)<=+clock())await enqueue(c,'storage',row._id,{table:'trips',field,ref:row.photo.publicId,snapshot:row.photo},row.job_key);}
   }
   return {discovered:true};
  });
 }
 async function emailEligible(c,id){
  await assertActivityDelivery(c,id);
  const row=(await c.query(`SELECT * FROM asan_app.admin_email_outbox WHERE "_id"=$1 AND status IN ('pending','processing') FOR UPDATE`,[id])).rows[0];if(!row)return null;
  const event=(await c.query(`SELECT collection,"recordId" FROM asan_app.admin_activity_events WHERE 'activity-'||"_id"=$1`,[id])).rows[0];
  if(event&&['parents','drivers','children','students'].includes(event.collection)){
   const source=(await c.query(`SELECT "deletedAt" FROM asan_app.${quote(event.collection)} WHERE "_id"=$1 FOR SHARE`,[event.recordId])).rows[0];
   if(!source||source.deletedAt){await c.query(`UPDATE asan_app.admin_email_outbox SET status='cancelled',message='{}' WHERE "_id"=$1`,[id]);return null;}
  }
  return row;
 }
 async function deliverEmail(job){
  if(typeof sendEmail!=='function')throw fail('EMAIL_ADAPTER_NOT_CONFIGURED',{retryable:false});
  // Lock current account state across bounded adapter dispatch so deletion cannot
  // commit between the final eligibility check and provider handoff.
  let accepted;
  await deliverySnapshot(async c=>{const owned=(await c.query(`SELECT 1 FROM asan_app.worker_jobs WHERE key=$1 AND lease=$2 AND status='processing' AND lease_until>$3 FOR UPDATE`,[job.key,job.lease,clock()])).rows[0];if(!owned)return;const message=await emailEligible(c,job.target);if(!message)return;accepted=await providerCall(sendEmail,[message.message,'admin/'+job.target]);if(typeof accepted!=='string'||!accepted.trim())throw fail('EMAIL_ACCEPTANCE_NOT_CONFIRMED');});
  if(!accepted)return complete(job,'cancelled');
  return complete(job,'done',c=>c.query(`UPDATE asan_app.admin_email_outbox SET status='sent',"sentAt"=$2,"providerId"=$3,message='{}',"lastError"='' WHERE "_id"=$1 AND status IN ('pending','processing')`,[job.target,clock(),accepted]));
 }
 async function pushTarget(c,job){
  const row=(await c.query('SELECT * FROM asan_app.pushdeliveries WHERE "_id"=$1 FOR UPDATE',[job.target])).rows[0];if(!row||!row.expiresAt||+new Date(row.expiresAt)<=+clock())return null;
  const table=row.recipientType==='parent'?'parents':'drivers';let ownerId;
  if(row.announcementDeliveryId){const a=(await c.query('SELECT * FROM asan_app.announcementdeliveries WHERE "_id"=$1 AND "recipientType"=$2',[row.announcementDeliveryId,row.recipientType])).rows[0];ownerId=a?.recipientId;if(!a||+new Date(a.expiresAt)<=+clock())return null;}
  else {const n=(await c.query('SELECT * FROM asan_app.notifications WHERE "_id"=$1 AND "recipientType"=$2',[row.data?.notificationId??'',row.recipientType])).rows[0];if(!n)return null;ownerId=row.recipientType==='parent'?n.parent:(await c.query('SELECT "_id" FROM asan_app.active_drivers WHERE "driverId"=$1',[n.driver])).rows[0]?._id;}
  if(!ownerId)return null;const owner=(await c.query(`SELECT "_id","fcmTokens","deletedAt","isActive" FROM asan_app.${table} WHERE "_id"=$1 FOR SHARE`,[ownerId])).rows[0];if(!owner||owner.deletedAt||owner.isActive===false)return null;
  const current=new Set(Array.isArray(owner.fcmTokens)?owner.fcmTokens:[]),tokens=[...new Set((Array.isArray(row.tokens)?row.tokens:[]).filter(t=>typeof t==='string'&&current.has(t)))];
  // Ambiguous registrations on shared devices are never a delivery target.
  const unique=[];for(const token of tokens){const counts=(await c.query(`SELECT ((SELECT count(*) FROM asan_app.active_parents WHERE "fcmTokens" ? $1)+(SELECT count(*) FROM asan_app.active_drivers WHERE "fcmTokens" ? $1))::int n`,[token])).rows[0];if(counts.n===1)unique.push(token);}
  if(!unique.length)return null;return {...row,tokens:unique,ownerId,table};
 }
 async function deliverPush(job){
  if(typeof sendPush!=='function')throw fail('PUSH_ADAPTER_NOT_CONFIGURED',{retryable:false});
  let target,response;
  await tx(async c=>{const owned=(await c.query(`SELECT 1 FROM asan_app.worker_jobs WHERE key=$1 AND lease=$2 AND status='processing' AND lease_until>$3 FOR UPDATE`,[job.key,job.lease,clock()])).rows[0];if(!owned)return;target=await pushTarget(c,job);if(!target)return;
   // Generic lock-screen preview; private detail stays in authenticated inbox.
   response=await providerCall(sendPush,[{recipientType:target.recipientType,tokens:target.tokens,notification:{title:'ASAN Rides',body:'You have a ride or account update. Open ASAN Rides to view it.'},data:target.data??{}}]);
  });
  if(!target)return complete(job,'cancelled',c=>c.query('DELETE FROM asan_app.pushdeliveries WHERE "_id"=$1',[job.target]));
  const responses=response?.responses;if(!Array.isArray(responses)||responses.length!==target.tokens.length)throw fail('PUSH_OUTCOME_UNKNOWN');
  const invalid=[],retry=[];let accepted=0;responses.forEach((r,i)=>{if(r.success===true)accepted++;else if(['messaging/registration-token-not-registered','messaging/invalid-registration-token'].includes(r.error?.code))invalid.push(target.tokens[i]);else retry.push(target.tokens[i]);});
  return complete(job,retry.length?'pending':'done',async c=>{
   if(target.announcementDeliveryId)await c.query(`UPDATE asan_app.announcementdeliveries SET "acceptedCount"=coalesce("acceptedCount",0)+$2,"failedCount"=coalesce("failedCount",0)+$3 WHERE "_id"=$1`,[target.announcementDeliveryId,accepted,invalid.length]);
   if(invalid.length)await c.query(`UPDATE asan_app.${target.table} SET "fcmTokens"=(SELECT coalesce(jsonb_agg(value),'[]') FROM jsonb_array_elements_text(coalesce("fcmTokens",'[]')) value WHERE NOT value=ANY($2::text[])) WHERE "_id"=$1`,[target.ownerId,invalid]);
   if(retry.length){await c.query('UPDATE asan_app.pushdeliveries SET tokens=$2::jsonb,"availableAt"=$3,attempts=$4 WHERE "_id"=$1',[job.target,JSON.stringify(retry),new Date(+clock()+30000),job.attempts]);await c.query('UPDATE asan_app.worker_jobs SET available_at=$2 WHERE key=$1',[job.key,new Date(+clock()+30000)]);}else await c.query('DELETE FROM asan_app.pushdeliveries WHERE "_id"=$1',[job.target]);
  });
 }
 async function cleanupObject(job){
  if(typeof deleteObject!=='function')throw fail('STORAGE_ADAPTER_NOT_CONFIGURED',{retryable:false});
  const {table,field,ref}=job.payload;if(!ref||typeof ref!=='string'||!((table==='trips'&&['morningDrop','afternoonPickup'].includes(field))||(table==='instituteenrollmentassets'&&field==='publicId')||(table==='driver_documents'&&['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack','profilePhotoPublicId'].includes(field))))throw fail('STORAGE_TARGET_INVALID',{retryable:false});
  let removed=false;
  await tx(async c=>{const own=(await c.query(`SELECT 1 FROM asan_app.worker_jobs WHERE key=$1 AND lease=$2 AND status='processing' AND lease_until>$3 FOR UPDATE`,[job.key,job.lease,clock()])).rows[0];if(!own)return;
   const source=(await c.query(`SELECT * FROM asan_app.${table==='driver_documents'?'drivers':table} WHERE "_id"=$1 FOR UPDATE`,[job.target])).rows[0];
   if(table==='trips'){const p=source?.[field];if(p?.publicId!==ref||JSON.stringify(p)!==JSON.stringify(job.payload.snapshot)||!Number.isFinite(Date.parse(p.expiresAt))||+new Date(p.expiresAt)>+clock())return;}else if(table==='driver_documents'){if(!source?.deletedAt||source.isActive!==false)return;}else if(source?.publicId!==ref||!source.deletedAt||source.cleanupPending!==true)return;
   const shared=(await c.query(`SELECT 1 FROM asan_app.instituteenrollmentassets WHERE "publicId"=$1 AND "deletedAt" IS NULL UNION ALL SELECT 1 FROM asan_app.trips WHERE (("morningDrop"->>'publicId'=$1 AND ("_id"<>$2 OR $3<>'morningDrop')) OR ("afternoonPickup"->>'publicId'=$1 AND ("_id"<>$2 OR $3<>'afternoonPickup'))) LIMIT 1`,[ref,table==='trips'?job.target:'',field])).rows[0];if(shared)throw fail('STORAGE_REFERENCE_SHARED',{retryable:false});
   const activeDriverRef=(await c.query(`SELECT 1 FROM asan_app.active_drivers d CROSS JOIN LATERAL jsonb_each_text(to_jsonb(d)) x WHERE x.key=ANY($2::text[]) AND x.value=$1 LIMIT 1`,[ref,['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack','profilePhotoPublicId']])).rows[0];if(activeDriverRef)throw fail('STORAGE_REFERENCE_SHARED',{retryable:false});
   const result=await providerCall(deleteObject,[ref,{idempotencyKey:job.key}]);if(result!==true&&result?.deleted!==true&&result?.notFound!==true)throw fail('STORAGE_DELETE_NOT_CONFIRMED');removed=true;
  });
  return complete(job,removed?'done':'cancelled',async c=>{if(!removed)return;if(table==='trips')await c.query(`UPDATE asan_app.trips SET ${quote(field)}=NULL,"updatedAt"=$3 WHERE "_id"=$1 AND ${quote(field)}=$2::jsonb`,[job.target,JSON.stringify(job.payload.snapshot),clock()]);else if(table==='instituteenrollmentassets')await c.query('UPDATE asan_app.instituteenrollmentassets SET "cleanupPending"=false,"updatedAt"=$3 WHERE "_id"=$1 AND "publicId"=$2 AND "deletedAt" IS NOT NULL',[job.target,ref,clock()]);});
 }
 async function recoverRejection(job){
  if(typeof sendEmail!=='function')throw fail('EMAIL_ADAPTER_NOT_CONFIGURED',{retryable:false});
  let accepted=false;
  await tx(async c=>{const own=(await c.query(`SELECT 1 FROM asan_app.worker_jobs WHERE key=$1 AND lease=$2 AND status='processing' AND lease_until>$3 FOR UPDATE`,[job.key,job.lease,clock()])).rows[0];if(!own)return;
   const row=(await c.query('SELECT * FROM asan_app.rejecteddrivers WHERE "_id"=$1 AND active=true FOR UPDATE',[job.target])).rows[0];if(!row||row.emailSent)return;
   const actor=(await c.query('SELECT "_id" FROM asan_app.admins WHERE "_id"=$1 AND "isActive" IS DISTINCT FROM false AND role IN ($2,$3) FOR SHARE',[row.reviewedBy,'reviewer','superadmin'])).rows[0];
   const driver=(await c.query('SELECT * FROM asan_app.active_drivers WHERE "_id"=$1 FOR UPDATE',[row.originalDriverMongoId])).rows[0];if(!actor||!driver||driver.status!=='pending')throw fail('REJECTION_NEEDS_REVIEW',{retryable:false});
   // Existing inline task3 path uses this SAME key. A provider success followed
   // by local restart is retried only within the same 23h idempotency horizon.
   if(!emailConfig?.from)throw fail('EMAIL_SENDER_NOT_CONFIGURED',{retryable:false});
   const receipt=await providerCall(sendEmail,[{from:emailConfig.from,to:[row.email],subject:'Update on your ASANRIDES Driver application',text:`Hello ${row.name},\n\nYour driver application was not approved.\nReason: ${row.rejectionReason}\n\nASAN Rides`},'driver-rejection-'+row._id]);
   if(typeof receipt!=='string'||!receipt.trim())throw fail('EMAIL_ACCEPTANCE_NOT_CONFIRMED');accepted=true;
   await c.query('UPDATE asan_app.rejecteddrivers SET "emailSent"=true,"emailSentAt"=$2,"updatedAt"=$2 WHERE "_id"=$1',[row._id,clock()]);
   await c.query(`INSERT INTO asan_app.adminlogs("_id","adminId","driverId",action,message,metadata,"createdAt","updatedAt") VALUES($1,$2,$3,'DRIVER_REJECTED','Driver application rejected',$4::jsonb,$5,$5) ON CONFLICT("_id") DO NOTHING`,[hash('rejection/'+row._id).slice(0,24),actor._id,driver._id,JSON.stringify({rejectedDriverRecordId:row._id,previousStatus:'pending',newStatus:'rejected'}),clock()]);
   await createInstituteDeletion({}).anonymize(c,'drivers',driver);
  });return complete(job,accepted?'done':'cancelled');
 }
 async function recoverRejectionNow(row){
  if(row.emailSent)return;
  await tx(c=>enqueue(c,'rejection',String(row._id),{},'rejection/'+row._id,row.rejectedAt));
  const job=await claim('rejection','rejection/'+row._id);
  if(!job){const current=(await pool.query('SELECT "emailSent" FROM asan_app.rejecteddrivers WHERE "_id"=$1',[String(row._id)])).rows[0];if(current?.emailSent)return;throw fail('REJECTION_RETRY_PENDING',{status:502});}
  try{await recoverRejection(job);}catch(e){await defer(job,e);throw fail('REJECTION_DELIVERY_PENDING',{status:502});}
  const current=(await pool.query('SELECT "emailSent" FROM asan_app.rejecteddrivers WHERE "_id"=$1',[String(row._id)])).rows[0];if(!current?.emailSent)throw fail('REJECTION_NEEDS_REVIEW',{status:502});
 }
 async function runKind(kind,{batchSize=10}={}){
  bound(batchSize,50);if(!['email','push','storage','rejection'].includes(kind))throw new TypeError('Unsupported worker kind');const counts={processed:0,done:0,pending:0,cancelled:0,held:0,stale:0};
  for(let i=0;i<batchSize;i++){const job=await claim(kind);if(!job)break;try{const changed=await ({email:deliverEmail,push:deliverPush,storage:cleanupObject,rejection:recoverRejection}[kind])(job);counts.processed++;if(changed===false){counts.stale++;continue;}const state=(await pool.query('SELECT status FROM asan_app.worker_jobs WHERE key=$1',[job.key])).rows[0]?.status;if(Object.hasOwn(counts,state))counts[state]++;else counts.held++;}catch(e){await defer(job,e,{uncertain:kind==='push'&&e?.notSubmitted!==true});counts.processed++;counts.held++;}}
  return counts;
 }
 let running=false,timer=null,stopped=false;
 async function runOnce({batchSize=20}={}){if(running)return {skipped:'busy'};running=true;try{const result={};if(activity){result.activity=await activity.capture({batchSize});result.monthly=await activity.monthly();}await discover({batchSize});for(const kind of ['email','push','storage','rejection'])result[kind]=await runKind(kind,{batchSize:Math.min(batchSize,10)});if(maintenance){for(const name of ['ttlCleanup','expireOffers','expireServices','billInstituteFees','registrationCleanup'])if(typeof maintenance[name]==='function')result[name]=await maintenance[name]({batchSize,now:clock()});}result.paymentReconciliation={status:'held',reason:'TASK_6_REQUIRED'};return result;}finally{running=false;}}
 function start({enabled=false,readinessApproved=false,intervalMs=15000,onError=()=>{}}={}){if(enabled!==true||readinessApproved!==true)throw fail('POSTGRES_WORKER_STARTUP_HOLD');if(timer)return;if([sendEmail,sendPush,deleteObject].some(adapter=>typeof adapter!=='function')||!emailConfig?.from||!Array.isArray(emailConfig.to)||!emailConfig.to.length)throw fail('POSTGRES_WORKER_ADAPTER_HOLD');if(!Number.isInteger(intervalMs)||intervalMs<1000)throw new TypeError('Invalid worker interval');stopped=false;const tick=()=>{if(!stopped)void runOnce().catch(()=>onError('POSTGRES_WORKER_TICK_FAILED'));};timer=setInterval(tick,intervalMs);timer.unref?.();tick();}
 async function stop(){stopped=true;if(timer)clearInterval(timer);timer=null;while(running)await new Promise(r=>setTimeout(r,10));}
 return Object.freeze({discover,claim,complete,defer,recoverRejectionNow,runKind,runOnce,start,stop});
}
