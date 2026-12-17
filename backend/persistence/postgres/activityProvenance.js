import {createHash} from 'node:crypto';
import {monthBounds} from '../../services/adminActivityPolicy.js';
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
export const messageDigest=message=>createHash('sha256').update(JSON.stringify(canonical(message))).digest('hex');
export const provenanceHold=reason=>Object.assign(new Error(reason),{code:reason});
export async function assertActivityOrigins(client,{start=null,end=null}={}){
 try{
  const row=(await client.query(`SELECT EXISTS(SELECT 1 FROM asan_app.admin_activity_events e LEFT JOIN asan_app.activity_event_origins p ON p.event_id=e."_id"
   WHERE ($1::timestamptz IS NULL OR e."occurredAt">=$1) AND ($2::timestamptz IS NULL OR e."occurredAt"<$2) AND p.event_id IS NULL) AS held`,[start,end])).rows[0];
  if(row?.held!==false)throw provenanceHold('ACTIVITY_ORIGIN_INCOMPLETE');
 }catch(e){if(e.code==='42P01')throw provenanceHold('ACTIVITY_ORIGIN_SCHEMA_REQUIRED');throw e;}
}
// The DB derives origin from the effective writer role, not a caller's label.
// Both business writes and exact event-ID attribution commit or roll back together.
export async function withActivityOrigin(pool,{batchId=null}={},write){
 if(typeof write!=='function')throw TypeError('Transaction writer required');
 const client=await pool.connect();try{
  await client.query('BEGIN');await client.query('SELECT asan_app.bind_current_activity($1)',[batchId]);const value=await write(client);
  const eventIds=(await client.query('SELECT asan_app.bind_current_activity($1) AS ids',[batchId])).rows[0].ids;
  await client.query('COMMIT');return {value,eventIds};
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
export async function assertActivityDelivery(client,outboxId){
 if(outboxId.startsWith('activity-')){
  const row=(await client.query('SELECT origin FROM asan_app.activity_event_origins WHERE event_id=$1',[outboxId.slice(9)])).rows[0];
  if(row?.origin!=='live')throw provenanceHold('ACTIVITY_DELIVERY_ORIGIN_HOLD');
 }
 if(outboxId.startsWith('monthly-')){
  const row=(await client.query(`SELECT a.*,f.evidence_digest FROM asan_app.activity_monthly_admissions a JOIN asan_app.activity_monthly_finance_approvals f ON f.month=a.month WHERE a.report_id=$1`,[outboxId])).rows[0];
  if(!row||row.finance_digest!==row.evidence_digest)throw provenanceHold('MONTHLY_DELIVERY_ADMISSION_HOLD');
  const {start,end}=monthBounds(row.month);
  await assertActivityOrigins(client,{start,end});
  const current=(await client.query(`SELECT e."_id" FROM asan_app.admin_activity_events e JOIN asan_app.activity_event_origins p ON p.event_id=e."_id" AND p.origin='live' WHERE e."occurredAt">=$1 AND e."occurredAt"<$2 ORDER BY e."_id"`,[start,end])).rows.map(e=>e._id);
  if(JSON.stringify(current)!==JSON.stringify([...row.event_ids].sort()))throw provenanceHold('MONTHLY_DELIVERY_SNAPSHOT_CHANGED');
  const outbox=(await client.query('SELECT message FROM asan_app.admin_email_outbox WHERE "_id"=$1',[outboxId])).rows[0];
  if(!outbox||messageDigest(outbox.message)!==row.message_digest)throw provenanceHold('MONTHLY_DELIVERY_MESSAGE_HOLD');
  const bad=(await client.query(`SELECT EXISTS(SELECT 1 FROM unnest($1::text[]) x(id) LEFT JOIN asan_app.activity_event_origins p ON p.event_id=x.id WHERE p.origin IS DISTINCT FROM 'live') AS held`,[row.event_ids])).rows[0];
  if(bad?.held!==false)throw provenanceHold('MONTHLY_DELIVERY_ADMISSION_HOLD');
 }
}
