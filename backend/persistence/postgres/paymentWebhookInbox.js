import express from 'express';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
const error=(status,code)=>Object.assign(new Error(code),{status,code});
const reference=(value,prefix)=>typeof value==='string'&&new RegExp('^'+prefix+'_[A-Za-z0-9]{1,80}$').test(value);
const supported=new Set(['payment.captured','payment.failed','order.paid']);
const validAmount=n=>Number.isSafeInteger(n)&&n>=100;

// The webhook secret is distinct from the checkout API secret. This API saves
// minimal pending evidence only; a separate reconciler must fetch provider state
// and check the SQL intent before any booking/invoice transition.
export function createPaymentWebhookInbox(pool,{environment,keyId,webhookSecret,expectedAccountId}={}){
 const live=environment==='production';
 const keyPattern=live?/^rzp_live_[A-Za-z0-9]+$/:/^rzp_test_[A-Za-z0-9]+$/;
 if(typeof pool?.query!=='function'||!['sandbox','production'].includes(environment)||!keyPattern.test(keyId??'')||typeof webhookSecret!=='string'||Buffer.byteLength(webhookSecret)<32||Buffer.byteLength(webhookSecret)>256||!reference(expectedAccountId,'acc'))throw TypeError('Explicit matching webhook mode and account required');
 const table=live?'asan_app.live_payment_webhook_inbox':'asan_app.payment_webhook_inbox';
 const signingKey=Buffer.from(webhookSecret);
 async function receive({rawBody,signature,eventId}){
  if(!Buffer.isBuffer(rawBody)||rawBody.length===0||rawBody.length>65536)throw error(400,'WEBHOOK_RAW_BODY_REQUIRED');
  if(typeof signature!=='string'||signature.length!==64||/[^a-fA-F0-9]/.test(signature))throw error(401,'WEBHOOK_SIGNATURE_INVALID');
  const expected=createHmac('sha256',signingKey).update(rawBody).digest();
  if(!timingSafeEqual(expected,Buffer.from(signature,'hex')))throw error(401,'WEBHOOK_SIGNATURE_INVALID');
  if(typeof eventId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(eventId))throw error(400,'WEBHOOK_EVENT_ID_INVALID');
  let body;try{body=JSON.parse(rawBody.toString('utf8'));}catch{throw error(400,'WEBHOOK_JSON_INVALID');}
  if(!body||body.entity!=='event'||body.account_id!==expectedAccountId)throw error(403,'WEBHOOK_ACCOUNT_MISMATCH');
  if(!supported.has(body.event))throw error(422,'WEBHOOK_EVENT_UNSUPPORTED');
  if(!Number.isSafeInteger(body.created_at)||body.created_at<0||body.created_at>253402300799)throw error(400,'WEBHOOK_EVENT_INVALID');
  const p=body.payload?.payment?.entity,o=body.payload?.order?.entity;
  let orderId,paymentId,amount;
  if(body.event.startsWith('payment.')){
   const status=body.event==='payment.captured'?'captured':'failed';
   if(p?.entity!=='payment'||!reference(p.id,'pay')||!reference(p.order_id,'order')||p.currency!=='INR'||!validAmount(p.amount)||p.status!==status||status==='captured'&&(p.captured!==true||p.amount_refunded!==0))throw error(400,'WEBHOOK_PAYMENT_INVALID');
   orderId=p.order_id;paymentId=p.id;amount=p.amount;
  }else{
   if(o?.entity!=='order'||!reference(o.id,'order')||o.currency!=='INR'||!validAmount(o.amount)||o.status!=='paid'||o.amount_paid!==o.amount||o.amount_due!==0)throw error(400,'WEBHOOK_ORDER_INVALID');
   orderId=o.id;amount=o.amount;paymentId=null;
  }
  const payloadHash=createHash('sha256').update(rawBody).digest('hex');
  // Both identities are unique. A renamed replay of identical signed bytes is
  // deduplicated; reusing an event ID for different bytes is rejected.
  const result=await pool.query(`INSERT INTO ${table}(event_id,payload_hash,environment,account_id,event_type,order_id,payment_id,amount_paise,currency,provider_created_at)
   VALUES($1,$2,$9,$3,$4,$5,$6,$7,'INR',$8) ON CONFLICT DO NOTHING RETURNING event_id`,[eventId,payloadHash,expectedAccountId,body.event,orderId,paymentId,amount,new Date(body.created_at*1000),environment]);
  if(result.rows.length)return {accepted:true,duplicate:false,state:'pending'};
  const rows=(await pool.query(`SELECT event_id,payload_hash FROM ${table} WHERE event_id=$1 OR payload_hash=$2`,[eventId,payloadHash])).rows;
  if(rows.some(r=>r.event_id===eventId&&r.payload_hash!==payloadHash))throw error(409,'WEBHOOK_EVENT_CONFLICT');
  if(!rows.some(r=>r.payload_hash===payloadHash))throw error(503,'WEBHOOK_RECEIPT_UNAVAILABLE');
  return {accepted:true,duplicate:true,state:'recorded'};
 }
 return Object.freeze({receive});
}

// Mount before express.json(); consumed/parsing-mutated bodies fail closed.
// Do not mount on a public listener without a dedicated Test Mode secret.
export function createPaymentWebhookRouter(pool,options){
 const inbox=createPaymentWebhookInbox(pool,options),router=express.Router();
 router.post('/',express.raw({type:'application/json',limit:'64kb',inflate:false}),async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{const result=await inbox.receive({rawBody:req.body,signature:req.get('x-razorpay-signature'),eventId:req.get('x-razorpay-event-id')});res.status(200).json(result);}
  catch(e){res.status([400,401,403,409,422].includes(e.status)?e.status:503).json({accepted:false,code:/^WEBHOOK_[A-Z_]+$/.test(e.code??'')?e.code:'WEBHOOK_INTAKE_UNAVAILABLE'});}
 });
 router.use((e,_req,res,_next)=>res.status(e.type==='entity.too.large'?413:e.status===415?415:400).json({accepted:false,code:'WEBHOOK_BODY_REJECTED'}));
 return router;
}
