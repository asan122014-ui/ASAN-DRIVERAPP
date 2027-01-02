import express from 'express';
import {randomUUID} from 'node:crypto';
import {createCashfreeProductionWebhookInbox} from './cashfreeProductionWebhookInbox.js';
import {createCashfreeProductionCheckoutStore} from './cashfreeProductionCheckoutStore.js';
import {createBookingCheckout} from './bookingCheckout.js';
import {createInstituteInvoiceCheckoutRouter} from './instituteInvoiceCheckout.js';

const STATES={PAYMENT_SUCCESS_WEBHOOK:'SUCCESS',PAYMENT_FAILED_WEBHOOK:'FAILED',PAYMENT_USER_DROPPED_WEBHOOK:'USER_DROPPED'};
const fail=(code)=>Object.assign(Error(code),{code});
const dbTable='asan_app.cashfree_live_webhook_inbox';

// Explicit production review composition only. Mount before JSON parsers. Never loads
// production configuration; emits no payload, signature, secret or customer data.
export function createCashfreeProductionWebhookRuntime(pool,{productionReady,environment,gateway,secret,legacyGateway,keyId,finalizeCaptured,clock=()=>new Date()}={}){
 if(productionReady!==true||environment!=='production'||gateway?.environment!=='production'||gateway?.provider!=='cashfree'||typeof finalizeCaptured!=='function'||!/^rzp_live_[A-Za-z0-9]+$/.test(keyId??''))throw TypeError('Production readiness and both gateways required');
 const accountRef=gateway.accountRef, inbox=createCashfreeProductionWebhookInbox(pool,{environment,accountRef,secret,acceptOrder:async orderId=>(await pool.query("SELECT intent_id FROM asan_app.cashfree_live_checkout_refs WHERE account_ref=$1 AND provider_order_id=$2 AND environment='production'",[accountRef,orderId])).rows.length===1});
 const refs=createCashfreeProductionCheckoutStore(gateway,{environment,now:clock});
 const router=express.Router();
 const raw=express.raw({type:'application/json',limit:65536,inflate:false});
 router.post('/',raw,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
   if(!req.is('application/json'))return res.status(415).json({accepted:false});
   const r=await inbox.receive({rawBody:req.body,signature:req.get('x-webhook-signature'),timestamp:req.get('x-webhook-timestamp'),version:req.get('x-webhook-version')});
   return res.status(200).json({accepted:true,duplicate:r.duplicate});
  }catch(e){const status=Number.isInteger(e.status)&&e.status>=400&&e.status<500?e.status:503;return res.status(status).json({accepted:false});}
 });
 router.use((e,_req,res,_next)=>res.status([400,413,415].includes(e.status)?e.status:503).json({accepted:false}));

 async function loadTarget(orderId){
  const r=(await pool.query(`SELECT r.*,b.booking_id,i.invoice_id,coalesce(b.parent_id,i.parent_id) AS parent_id,i.institute_id AS tenant_id,
    coalesce(b.state,i.state) AS intent_state,coalesce(b.provider_order_id,i.provider_order_id) AS intent_order_id
    FROM asan_app.cashfree_live_checkout_refs r
    LEFT JOIN asan_app.booking_checkout_intents b ON b.intent_id=r.booking_intent_id
    LEFT JOIN asan_app.invoice_checkout_intents i ON i.intent_id=r.invoice_intent_id
    WHERE r.account_ref=$1 AND r.provider_order_id=$2 AND r.environment='production'`,[accountRef,orderId])).rows[0];
  if(!r||!r.provider_cf_order_id||!['order_known','captured'].includes(r.intent_state)||r.intent_order_id!==orderId)throw fail('REFERENCE_NOT_READY');
  return r;
 }
 async function target(event){
  const r=await loadTarget(event.order_id);
  if(Number(r.amount_paise)!==Number(event.order_amount_paise))throw fail('AMOUNT_MISMATCH');
  const evidence=await refs.inspect(r),attempt=evidence.payments.find(p=>p.id===event.payment_id);
  if(!attempt||attempt.status!==STATES[event.event_type]||attempt.amountPaise!==Number(event.payment_amount_paise))throw fail('EVENT_NOT_CONFIRMED');
  // A failure signal is never authority to activate or downgrade a paid order.
  if(event.event_type!=='PAYMENT_SUCCESS_WEBHOOK')return {state:'processed',code:'NON_SUCCESS_CONFIRMED'};
  if(!evidence.readyForFulfilment||evidence.paymentId!==event.payment_id)throw fail('CAPTURE_NOT_READY');
  return settleTarget(r,event.payment_id);
 }
 async function settleTarget(r,paymentId){
  // A non-exported capability is bound to this persisted obligation and current
  // account. No JWT issuance, user impersonation, or externally usable token.
  const capability=Symbol('production-worker');
  const sessions={verifyAccess:async(token,{kind},client=pool)=>{
   if(token!==capability||kind!=='parent')throw fail('INTERNAL_SCOPE_INVALID');
   const p=(await client.query('SELECT "_id","accountSource","instituteId","instituteName","isActive","deletedAt" FROM asan_app.parents WHERE "_id"=$1',[r.parent_id])).rows[0];
   if(!p||p.isActive!==true||p.deletedAt||p.accountSource!==(r.booking_id?'individual':'institute')||(r.booking_id?!!p.instituteId:p.instituteId!==r.tenant_id))throw fail('INTERNAL_OWNER_CHANGED');
   return p;
  }};
  const common={sessions,gateway:legacyGateway,keyId,environment,clock,cashfreeLiveGateway:gateway,cashfreeLiveDefault:false,cashfreeLiveReady:true,restrictedCheckoutLocks:true};
  const service=r.booking_id?createBookingCheckout(pool,{...common,finalizeCaptured}):createInstituteInvoiceCheckoutRouter(pool,common).invoiceCheckoutService;
  const result=await service.verify(capability,r.booking_id||r.invoice_id,{provider:'cashfree',order_id:r.provider_order_id});
  if(result?.paid!==true)throw fail('CAPTURE_NOT_READY');
  const claimed=(await pool.query('SELECT intent_id FROM asan_app.cashfree_live_capture_claims WHERE account_ref=$1 AND provider_order_id=$2 AND provider_payment_id=$3 AND intent_id=$4',[accountRef,r.provider_order_id,paymentId,r.intent_id])).rows[0];
  if(!claimed)throw fail('CLAIM_MISMATCH');
  return {state:'processed',code:'CAPTURE_CONFIRMED'};
 }
 // One bounded job at a time; expired leases can be reclaimed. Exactly-once
 // fulfilment is enforced by checkout locks and capture claims, not the lease.
 async function runOnce(){
  const now=new Date(clock()),lease=randomUUID();
  if(!Number.isFinite(+now))throw TypeError('Invalid clock');
  await pool.query(`UPDATE ${dbTable} SET state='held',lease_token=NULL,lease_expires_at=NULL,completed_at=$2,last_code='RETRY_EXHAUSTED' WHERE account_ref=$1 AND attempts>=5 AND ((state='processing' AND lease_expires_at<=$2) OR state='pending')`,[accountRef,now]);
  const event=(await pool.query(`WITH chosen AS (SELECT event_key FROM ${dbTable} WHERE account_ref=$1 AND attempts<5 AND ((state='pending' AND available_at<=$2) OR (state='processing' AND lease_expires_at<=$2)) ORDER BY available_at,event_key LIMIT 1 FOR UPDATE SKIP LOCKED)
   UPDATE ${dbTable} e SET state='processing',attempts=e.attempts+1,lease_token=$3,lease_expires_at=$4 FROM chosen WHERE e.event_key=chosen.event_key RETURNING e.*`,[accountRef,now,lease,new Date(+now+120000)])).rows[0];
  if(!event)return {worked:false};
  let result;
  try{result=await target(event);}catch(e){
   const permanent=['AMOUNT_MISMATCH','INTERNAL_OWNER_CHANGED','CLAIM_MISMATCH'].includes(e.code);
   const code=['REFERENCE_NOT_READY','AMOUNT_MISMATCH','EVENT_NOT_CONFIRMED','CAPTURE_NOT_READY','INTERNAL_SCOPE_INVALID','INTERNAL_OWNER_CHANGED','CLAIM_MISMATCH'].includes(e.code)?e.code:'RECONCILIATION_REVIEW';
   result={state:permanent||event.attempts>=5?'held':'pending',code};
  }
  const finished=new Date(clock());
  const updated=await pool.query(`UPDATE ${dbTable} SET state=$3,lease_token=NULL,lease_expires_at=NULL,available_at=$4,completed_at=$5,last_code=$6 WHERE event_key=$1 AND lease_token=$2 AND state='processing' RETURNING event_key`,
   [event.event_key,lease,result.state,new Date(+finished+60000*2**(event.attempts-1)),result.state==='pending'?null:finished,result.code]);
  return updated.rows.length===1?{worked:true,...result}:{worked:true,state:'lease_lost'};
 }
 async function pollOnce(){
  const now=new Date(clock()),lease=randomUUID();
  if(!Number.isFinite(+now))throw TypeError('Invalid clock');
  const jobs='asan_app.cashfree_live_recovery_jobs';
  await pool.query(`UPDATE ${jobs} j SET state='held',lease_token=NULL,lease_expires_at=NULL,completed_at=$2,last_code='POLL_BUDGET_EXHAUSTED' FROM asan_app.cashfree_live_checkout_refs r WHERE j.intent_id=r.intent_id AND r.account_ref=$1 AND j.attempts>=48 AND (j.state='pending' OR (j.state='processing' AND j.lease_expires_at<=$2))`,[accountRef,now]);
  const job=(await pool.query(`WITH chosen AS (
   SELECT j.intent_id,r.provider_order_id FROM ${jobs} j JOIN asan_app.cashfree_live_checkout_refs r ON r.intent_id=j.intent_id
   WHERE r.account_ref=$1 AND j.attempts<48 AND ((j.state='pending' AND j.available_at<=$2) OR (j.state='processing' AND j.lease_expires_at<=$2))
   ORDER BY j.available_at,j.intent_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
   UPDATE ${jobs} j SET state='processing',attempts=j.attempts+1,lease_token=$3,lease_expires_at=$4 FROM chosen WHERE j.intent_id=chosen.intent_id RETURNING j.*,chosen.provider_order_id`,[accountRef,now,lease,new Date(+now+120000)])).rows[0];
  if(!job)return {worked:false};
  let result;
  try{
   const r=await loadTarget(job.provider_order_id);
   if(r.intent_state==='captured'){
    const proof=(await pool.query('SELECT provider_payment_id FROM asan_app.cashfree_live_capture_claims WHERE intent_id=$1 AND account_ref=$2 AND provider_order_id=$3',[r.intent_id,accountRef,r.provider_order_id])).rows[0];
    if(!proof)throw fail('CLAIM_MISMATCH');
    result={state:'complete',code:'ALREADY_CAPTURED'};
   }else{
    const evidence=await refs.inspect(r);
    if(evidence.readyForFulfilment===true){await settleTarget(r,evidence.paymentId);result={state:'complete',code:'CAPTURE_CONFIRMED'};}
    else if(['EXPIRED','TERMINATED','TERMINATION_REQUESTED'].includes(evidence.order.status)&&!evidence.paid){result={state:'held',code:'ORDER_TERMINAL_REVIEW'};}
    else result={state:'pending',code:'PAYMENT_NOT_READY'};
   }
  }catch(e){
   result={state:['CLAIM_MISMATCH','INTERNAL_OWNER_CHANGED'].includes(e.code)?'held':'pending',code:['CLAIM_MISMATCH','INTERNAL_OWNER_CHANGED'].includes(e.code)?e.code:'RECONCILIATION_REVIEW'};
  }
  if(result.state==='pending'&&job.attempts>=48)result={state:'held',code:'POLL_BUDGET_EXHAUSTED'};
  const finished=new Date(clock());
  const updated=await pool.query(`UPDATE ${jobs} SET state=$3,lease_token=NULL,lease_expires_at=NULL,available_at=$4,completed_at=$5,last_code=$6 WHERE intent_id=$1 AND lease_token=$2 AND state='processing' RETURNING intent_id`,
   [job.intent_id,lease,result.state,new Date(+finished+300000),result.state==='pending'?null:finished,result.code]);
  return updated.rows.length===1?{worked:true,...result}:{worked:true,state:'lease_lost'};
 }
 return Object.freeze({router,runOnce,pollOnce});
}


