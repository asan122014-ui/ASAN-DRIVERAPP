import {assertActivityOrigins,provenanceHold,messageDigest} from './activityProvenance.js';
import {adminActivityEmail} from '../../services/adminActivityEmailTemplate.js';
import {indiaMonth,monthBounds,nextMonth,reportPdf} from '../../services/adminActivityPolicy.js';
import {websiteEnquiryEmail} from '../../services/websiteEnquiryEmail.js';
const assertConfig=config=>{if(typeof config?.from!=='string'||!Array.isArray(config.to)||!config.to.length||config.to.some(v=>typeof v!=='string'||!v.includes('@')))throw new TypeError('Explicit approved email destinations required');};

// Producer runs on committed trigger events; inserts and monthly cursor advances
// are atomic. Stable outbox IDs deduplicate replay/restarts, no providers run here.
export function createWorkerActivity(pool,{emailConfig,now=()=>new Date()}={}){
 async function tx(work){const c=await pool.connect();try{await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');const r=await work(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 const message=body=>({from:emailConfig.from,to:[...emailConfig.to],...body});
 async function capture({batchSize=50}={}){
  assertConfig(emailConfig);if(!Number.isInteger(batchSize)||batchSize<1||batchSize>500)throw new TypeError('Invalid capture batch');
  return tx(async c=>{
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['postgres-activity-outbox']);
   await assertActivityOrigins(c);
   const rows=(await c.query(`SELECT e.* FROM asan_app.admin_activity_events e JOIN asan_app.activity_event_origins p ON p.event_id=e."_id" AND p.origin='live' WHERE NOT (e.collection='websiteenquiries' AND e.operation='insert' AND to_regclass('asan_app.website_enquiry_email_queue') IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM asan_app.admin_email_outbox o WHERE o."_id"='activity-'||e."_id" OR (e.collection='websiteenquiries' AND e.operation='insert' AND o."_id"='website-enquiry-'||e."recordId")) ORDER BY e."occurredAt",e."_id" LIMIT $1 FOR UPDATE OF e SKIP LOCKED`,[batchSize])).rows;
   let queued=0;
   for(const e of rows){
    let body,status='pending';
    if(e.collection==='websiteenquiries'&&e.operation==='insert'){
     const enquiry=(await c.query('SELECT * FROM asan_app.websiteenquiries WHERE "_id"=$1',[e.recordId])).rows[0];if(enquiry){const original=websiteEnquiryEmail(enquiry,e.occurredAt);body={subject:original.subject,text:original.text,html:original.html};}else status='cancelled';
    }else body=adminActivityEmail(e);
    if(['parents','drivers','children','students'].includes(e.collection)){
     const table=e.collection;const active=(await c.query(`SELECT "deletedAt" FROM asan_app.${table} WHERE "_id"=$1`,[e.recordId])).rows[0];if(!active||active.deletedAt)status='cancelled';
    }
    await c.query(`INSERT INTO asan_app.admin_email_outbox("_id",message,status,"createdAt","availableAt") VALUES($1,$2::jsonb,$3,$4,$4) ON CONFLICT("_id") DO NOTHING`,['activity-'+e._id,JSON.stringify(status==='pending'?message(body??{}):{}),status,now()]);if(status==='pending')queued++;
   }
   return {observed:rows.length,queued};
  });
 }
 async function monthly(){
  assertConfig(emailConfig);return tx(async c=>{
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['postgres-monthly-report']);
   const coverage=(await c.query(`SELECT "coverageStartedAt" FROM asan_app.admin_email_state WHERE "_id"='postgres-capture'`)).rows[0]?.coverageStartedAt;
   if(!coverage)throw Error('POSTGRES_CAPTURE_COVERAGE_MISSING');
   const existingState=(await c.query(`SELECT * FROM asan_app.admin_email_state WHERE "_id"='postgres-monthly' FOR UPDATE`)).rows[0],current=indiaMonth(now());
   const month=existingState?.nextMonth??indiaMonth(coverage);
   if(month>=current||+now()<+monthBounds(current).start+300000)return {queued:0};
   const {start,end}=monthBounds(month);
   await assertActivityOrigins(c,{start,end});
   const finance=(await c.query('SELECT * FROM asan_app.activity_monthly_finance_approvals WHERE month=$1 FOR SHARE',[month])).rows[0];
   if(!finance||finance.scope!=='reviewed-production-regular-collected')throw provenanceHold('MONTHLY_PAYMENT_LINEAGE_UNVERIFIED');
   if(!/^[0-9]+$/.test(String(finance.amount_paise))||!Number.isSafeInteger(Number(finance.payment_count)))throw provenanceHold('MONTHLY_PAYMENT_LINEAGE_UNVERIFIED');
   const reportId='monthly-'+month;
   if((await c.query('SELECT 1 FROM asan_app.admin_email_outbox WHERE "_id"=$1',[reportId])).rows.length)throw provenanceHold('MONTHLY_EXISTING_OUTBOX_REVIEW_REQUIRED');
   const admitted=(await c.query(`SELECT e."_id",e.entity,e.operation FROM asan_app.admin_activity_events e JOIN asan_app.activity_event_origins p ON p.event_id=e."_id" AND p.origin='live' WHERE e."occurredAt">=$1 AND e."occurredAt"<$2 ORDER BY e.entity,e.operation,e."_id"`,[start,end])).rows;
   const counts=new Map();for(const e of admitted){const k=e.entity+' / '+e.operation;counts.set(k,(counts.get(k)??0)+1);}
   const paise=BigInt(finance.amount_paise),amount=(paise/100n).toString()+'.'+(paise%100n).toString().padStart(2,'0');
   const lines=['ASAN RIDES',`Monthly operations report - ${month}`,`Coverage began ${new Date(coverage).toISOString()}.`,...(+new Date(coverage)>+start?['This is a partial-month report.']:[]),...Array.from(counts,([key,n])=>`${key}: ${n}`),`Reviewed production payments: ${finance.payment_count}`,`Reviewed collected INR: ${amount}`,'Payment figures require separately approved evidence; coupon activations are not collected revenue.','This is an operational activity report, not a settlement/accounting statement.'];
   const body=message({subject:`ASAN Rides | Monthly report ${month}`,text:`Your ASAN Rides monthly report for ${month} is attached.`,attachments:[{filename:`ASAN-Rides-Monthly-Report-${month}.pdf`,content:reportPdf(lines).toString('base64')}]});
   await c.query('INSERT INTO asan_app.activity_monthly_admissions(report_id,month,event_ids,finance_digest,message_digest) VALUES($1,$2,$3::text[],$4,$5)',[reportId,month,admitted.map(e=>e._id),finance.evidence_digest,messageDigest(body)]);
   await c.query(`INSERT INTO asan_app.admin_email_state("_id","nextMonth","coverageStartedAt") VALUES('postgres-monthly',$1,$2) ON CONFLICT("_id") DO NOTHING`,[month,coverage]);
   await c.query(`INSERT INTO asan_app.admin_email_outbox("_id",message,"availableAt","createdAt") VALUES($1,$2::jsonb,$3,$3) ON CONFLICT("_id") DO NOTHING`,['monthly-'+month,JSON.stringify(body),now()]);
   await c.query(`UPDATE asan_app.admin_email_state SET "nextMonth"=$1 WHERE "_id"='postgres-monthly'`,[nextMonth(month)]);return {queued:1,month};
  });
 }
 return Object.freeze({capture,monthly});
}
