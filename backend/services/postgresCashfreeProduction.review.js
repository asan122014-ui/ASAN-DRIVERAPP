import {createHash,createHmac,timingSafeEqual} from 'node:crypto';

// Production review adapter: intentionally not mounted or imported by the runtime.
// Explicit reviewed account identity, no fallback, no fulfilment or automatic retry.
const BASE='https://api.cashfree.com/pg/';
const VERSION='2025-01-01';
const ref=/^[A-Za-z0-9_-]{3,45}$/;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const orderStates=new Set(['ACTIVE','PAID','EXPIRED','TERMINATED','TERMINATION_REQUESTED']);
const paymentStates=new Set(['SUCCESS','FAILED','PENDING','NOT_ATTEMPTED','USER_DROPPED','VOID','CANCELLED']);
const unresolved=new Set(['PENDING','NOT_ATTEMPTED']);
const held=()=>Object.assign(new Error('Cashfree evidence needs reconciliation; do not create another order.'),{code:'CASHFREE_PRODUCTION_HELD',status:503});
function paise(value){
 if(typeof value!=='number'||!Number.isFinite(value)||value<0||!(/^\d+(?:\.\d{1,2})?$/).test(String(value)))throw held();
 const [whole,decimal='']=String(value).split('.');
 const n=BigInt(whole)*100n+BigInt(decimal.padEnd(2,'0'));
 if(n>BigInt(Number.MAX_SAFE_INTEGER))throw held();
 return Number(n);
}
function expectOrder({orderId,amountPaise}={}){
 if(typeof orderId!=='string'||!ref.test(orderId)||!Number.isSafeInteger(amountPaise)||amountPaise<100||amountPaise>100000000)throw TypeError('Server-owned INR order required');
}
function decodeOrder(raw,expected){
 if(raw?.entity!=='order'||raw.order_id!==expected.orderId||raw.order_currency!=='INR'||paise(raw.order_amount)!==expected.amountPaise||!orderStates.has(raw.order_status)||typeof raw.cf_order_id!=='string'||!/^\d{1,40}$/.test(raw.cf_order_id))throw held();
 return {id:raw.order_id,cfOrderId:raw.cf_order_id,amountPaise:expected.amountPaise,currency:'INR',status:raw.order_status};
}
function session(raw){
 if(typeof raw?.payment_session_id!=='string'||!/^session_[A-Za-z0-9_-]{10,2048}$/.test(raw.payment_session_id))throw held();
 return raw.payment_session_id;
}
function decodeAttempt(raw,expected){
 if(raw?.entity!=='payment'||raw.order_id!==expected.orderId||raw.order_currency!=='INR'||paise(raw.order_amount)!==expected.amountPaise||raw.payment_currency!=='INR'||typeof raw.cf_payment_id!=='string'||!/^\d{1,40}$/.test(raw.cf_payment_id)||!paymentStates.has(raw.payment_status)||typeof raw.is_captured!=='boolean')throw held();
 const paidAmount=paise(raw.payment_amount);
 // Provider documents failed attempts with is_captured=true: only a SUCCESS
 // can be capture evidence. A surcharge must not be mistaken for booking price.
 if(raw.payment_status==='SUCCESS'&&(!raw.is_captured||paidAmount!==expected.amountPaise))throw held();
 return {id:raw.cf_payment_id,status:raw.payment_status,amountPaise:paidAmount,captured:raw.is_captured};
}
export function cashfreeWebhookAuthentication({rawBody,timestamp,signature,secret}={}){
 if(!Buffer.isBuffer(rawBody)||rawBody.length===0||rawBody.length>1024*1024||typeof timestamp!=='string'||!/^\d{10,16}$/.test(timestamp)||typeof signature!=='string'||!(/^[A-Za-z0-9+/]{43}=$/).test(signature)||typeof secret!=='string'||!secret.trim())return false;
 const a=Buffer.from(signature,'base64'),b=createHmac('sha256',secret).update(timestamp,'utf8').update(rawBody).digest();
 return a.length===b.length&&a.toString('base64')===signature&&timingSafeEqual(a,b);
}
export function createPostgresCashfreeProduction({appId,secret,expectedAccountRef,mode,merchantActivated,fetchImpl=fetch,timeoutMs=8000}={}){
 if(mode!=='explicit-live'||merchantActivated!==true||typeof appId!=='string'||!/^[A-Za-z0-9_-]{8,120}$/.test(appId)||/^TEST/i.test(appId)||typeof secret!=='string'||!secret.trim()||/[\r\n]/.test(appId+secret)||typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)throw TypeError('Explicit Cashfree live credentials, verified merchant and bounded transport required');
 // Credential identity is deliberately non-secret and pinned. Rotation or
 // account change needs a reviewed mapping, never silent rerouting.
 const accountRef='cf_live_'+createHash('sha256').update(appId).digest('hex');
 if(expectedAccountRef!==accountRef)throw TypeError('Cashfree live merchant identity does not match approved account');
 async function request(path,{body,idempotencyKey,signal}={}){
  try{
   const bounded=signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs);
   const response=await fetchImpl(BASE+path,{method:body?'POST':'GET',redirect:'error',signal:bounded,headers:{Accept:'application/json','x-api-version':VERSION,'x-client-id':appId,'x-client-secret':secret,...(body?{'Content-Type':'application/json','x-idempotency-key':idempotencyKey}:{})},...(body?{body:JSON.stringify(body)}:{})});
   if(!response.ok)throw held();
   return await response.json();
  }catch{throw held();}
 }
 function identity(expected){
  expectOrder(expected);
  if(expected.accountRef!==accountRef||expected.environment!=='production'||expected.provider!=='cashfree')throw held();
 }
 return Object.freeze({
  provider:'cashfree',environment:'production',accountRef,
  async createOrder({orderId,amountPaise,idempotencyKey,customerId,customerPhone,signal}={}){
   expectOrder({orderId,amountPaise});
   if(typeof idempotencyKey!=='string'||!uuid.test(idempotencyKey)||typeof customerId!=='string'||!/^[A-Za-z0-9_-]{1,50}$/.test(customerId)||typeof customerPhone!=='string'||!/^[0-9]{10}$/.test(customerPhone))throw TypeError('Valid immutable idempotency key and minimal verified customer required');
   const raw=await request('orders',{idempotencyKey,signal,body:{order_id:orderId,order_amount:amountPaise/100,order_currency:'INR',customer_details:{customer_id:customerId,customer_phone:customerPhone}}});
   const order=decodeOrder(raw,{orderId,amountPaise});
   if(order.status!=='ACTIVE')throw held();
   return {provider:'cashfree',environment:'production',accountRef,order,paymentSessionId:session(raw)};
  },
  async inspectOrder(expected){
   identity(expected);
   const raw=await request('orders/'+expected.orderId,{signal:expected.signal});
   const order=decodeOrder(raw,expected);
   // Bind both the merchant order reference and Cashfree's issued order ID.
   if(order.cfOrderId!==expected.cfOrderId)throw held();
   const list=await request('orders/'+expected.orderId+'/payments',{signal:expected.signal});
   if(!Array.isArray(list)||list.length>100)throw held();
   const payments=list.map(value=>decodeAttempt(value,expected));
   if(new Set(payments.map(p=>p.id)).size!==payments.length)throw held();
   const successes=payments.filter(p=>p.status==='SUCCESS');
   const pending=payments.filter(p=>unresolved.has(p.status));
   if(successes.length>1||order.status==='PAID'&&successes.length!==1||order.status!=='PAID'&&successes.length!==0)throw held();
   // The actual Jan 2 test produced PAID + one SUCCESS + one PENDING.
   // Report observed collection but do not settle/offer new orders while unresolved.
   const paid=order.status==='PAID'&&successes.length===1;
   const ready=paid&&pending.length===0;
   const mayOffer=order.status==='ACTIVE'&&successes.length===0&&pending.length===0;
   return {verified:true,provider:'cashfree',environment:'production',accountRef,order,payments,paid,readyForFulfilment:ready,hold:pending.length>0||['TERMINATED','TERMINATION_REQUESTED','EXPIRED'].includes(order.status),
    paymentId:ready?successes[0].id:null,mayOfferExisting:mayOffer,...(mayOffer?{paymentSessionId:session(raw)}:{})};
  }
 });
}
