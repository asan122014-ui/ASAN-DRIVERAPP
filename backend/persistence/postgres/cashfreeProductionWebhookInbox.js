import {createHash} from 'node:crypto';
import {cashfreeWebhookAuthentication} from '../../services/postgresCashfreeProduction.review.js';

const types=new Map([['PAYMENT_SUCCESS_WEBHOOK','SUCCESS'],['PAYMENT_FAILED_WEBHOOK','FAILED'],['PAYMENT_USER_DROPPED_WEBHOOK','USER_DROPPED']]);
const error=(status,code)=>Object.assign(new Error(code),{status,code});
function paise(v){
 if(typeof v!=='number'||!Number.isFinite(v)||!(/^\d+(?:\.\d{1,2})?$/).test(String(v)))throw error(400,'CASHFREE_WEBHOOK_AMOUNT_INVALID');
 const [major,minor='']=String(v).split('.');
 const n=BigInt(major)*100n+BigInt(minor.padEnd(2,'0'));
 if(n>100000000n)throw error(400,'CASHFREE_WEBHOOK_AMOUNT_INVALID');
 return Number(n);
}
const hash=value=>createHash('sha256').update(value).digest('hex');

// Not mounted by the running app. Only records sanitized signed notifications
// in a dedicated production inbox; no booking, invoice, payout or refund writes.
// The caller supplies the live secret and adapter's pinned account reference.
// A subsequent reconciler must compare the recorded intent and fetch Cashfree.
export function createCashfreeProductionWebhookInbox(pool,{environment,accountRef,secret,acceptOrder}={}){
 if(typeof pool?.query!=='function'||environment!=='production'||typeof accountRef!=='string'||!/^cf_live_[a-f0-9]{64}$/.test(accountRef)||typeof secret!=='string'||!secret.trim()||typeof acceptOrder!=='function')throw TypeError('Explicit production account and signing secret required');
 async function receive({rawBody,signature,timestamp,version}={}){
  if(!Buffer.isBuffer(rawBody)||rawBody.length===0||rawBody.length>65536)throw error(400,'CASHFREE_WEBHOOK_RAW_BODY_REQUIRED');
  if(!['2025-01-01','2023-08-01'].includes(version))throw error(400,'CASHFREE_WEBHOOK_VERSION_INVALID');
  if(!cashfreeWebhookAuthentication({rawBody,signature,timestamp,secret}))throw error(401,'CASHFREE_WEBHOOK_SIGNATURE_INVALID');
  let body;try{body=JSON.parse(rawBody.toString('utf8'));}catch{throw error(400,'CASHFREE_WEBHOOK_JSON_INVALID');}
  const eventType=body?.type,order=body?.data?.order,payment=body?.data?.payment;
  if(!types.has(eventType))throw error(422,'CASHFREE_WEBHOOK_EVENT_UNSUPPORTED');
  if(typeof body.event_time!=='string'||!(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/).test(body.event_time)||!Number.isFinite(Date.parse(body.event_time)))throw error(400,'CASHFREE_WEBHOOK_TIME_INVALID');
  if(typeof order?.order_id!=='string'||!/^[A-Za-z0-9_-]{3,45}$/.test(order.order_id)||order.order_currency!=='INR'||typeof payment?.cf_payment_id!=='string'||!/^\d{1,40}$/.test(payment.cf_payment_id)||payment.payment_currency!=='INR'||payment.payment_status!==types.get(eventType))throw error(400,'CASHFREE_WEBHOOK_REFERENCE_INVALID');
  const orderAmount=paise(order.order_amount),paymentAmount=paise(payment.payment_amount);
  if(acceptOrder&&await acceptOrder(order.order_id)!==true)throw error(404,'CASHFREE_WEBHOOK_ORDER_NOT_OWNED');
  if(orderAmount<100)throw error(400,'CASHFREE_WEBHOOK_AMOUNT_INVALID');
  // A header can be changed independently of the signed body. Derive a
  // semantic deduplication key from signed payment identity/event type.
  // Differing gross and charged amount is stored as evidence, not paid.
  const eventKey=hash(JSON.stringify([environment,accountRef,order.order_id,payment.cf_payment_id,eventType]));
  const payloadHash=hash(rawBody);
  const args=[eventKey,payloadHash,accountRef,eventType,order.order_id,payment.cf_payment_id,orderAmount,paymentAmount,new Date(body.event_time)];
  const result=await pool.query("INSERT INTO asan_app.cashfree_live_webhook_inbox(event_key,payload_hash,account_ref,event_type,order_id,payment_id,order_amount_paise,payment_amount_paise,provider_created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING event_key",args);
  if(result.rows.length===1)return {accepted:true,duplicate:false,state:'pending'};
  const rows=(await pool.query("SELECT event_key,payload_hash,order_amount_paise,payment_amount_paise FROM asan_app.cashfree_live_webhook_inbox WHERE event_key=$1 OR (account_ref=$3 AND payload_hash=$2)",[eventKey,payloadHash,accountRef])).rows;
  const prior=rows.find(r=>r.event_key===eventKey);
  if(!prior||Number(prior.order_amount_paise)!==orderAmount||Number(prior.payment_amount_paise)!==paymentAmount)throw error(409,'CASHFREE_WEBHOOK_EVENT_CONFLICT');
  return {accepted:true,duplicate:true,state:'recorded'};
 }
 return Object.freeze({receive});
}


