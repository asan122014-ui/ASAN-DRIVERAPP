import {randomUUID} from 'node:crypto';
const fail=()=>Object.assign(new Error('Cashfree checkout requires reconciliation; do not start another payment.'),{status:503,code:'CASHFREE_CHECKOUT_HELD'});
const validId=id=>typeof id==='string'&&/^[a-f0-9]{24}$/.test(id);
const orderId=(kind,id)=>'asan_'+(kind==='booking'?'b':'i')+'_'+id;
const cfRef=value=>typeof value==='string'&&/^\d{1,40}$/.test(value);
const refQuery='SELECT * FROM asan_app.cashfree_live_checkout_refs WHERE intent_id=$1 FOR UPDATE';
export function createCashfreeProductionCheckoutStore(gateway,{environment,now=()=>new Date()}={}){
 if(environment!=='production'||gateway?.environment!=='production'||gateway?.provider!=='cashfree'||!/^cf_live_[a-f0-9]{64}$/.test(gateway.accountRef??'')||typeof gateway.createOrder!=='function'||typeof gateway.inspectOrder!=='function')throw TypeError('Explicit production-only Cashfree adapter required');
 function matches(ref,kind,intent){
  const id=intent?.intent_id,amount=Number(intent?.amount_paise);
  if(!validId(id)||!['booking','invoice'].includes(kind)||!Number.isSafeInteger(amount)||amount<100||amount>100000000||!ref||ref.intent_id!==id||ref.account_ref!==gateway.accountRef||ref.environment!=='production'||ref.currency!=='INR'||ref[kind+'_intent_id']!==id||ref[kind==='booking'?'invoice_intent_id':'booking_intent_id']!==null||ref.provider_order_id!==orderId(kind,id)||Number(ref.amount_paise)!==amount||intent.environment!=='production'||intent.currency!=='INR')throw fail();
  return ref;
 }
 async function reserve(client,kind,intent){
  const id=intent?.intent_id,amount=Number(intent?.amount_paise);
  if(!validId(id)||!['booking','invoice'].includes(kind)||!Number.isSafeInteger(amount)||amount<100||amount>100000000||intent.environment!=='production'||intent.currency!=='INR'||intent.state!=='creating')throw fail();
  const r=(await client.query('INSERT INTO asan_app.cashfree_live_checkout_refs(intent_id,booking_intent_id,invoice_intent_id,account_ref,provider_order_id,idempotency_key,amount_paise,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[id,kind==='booking'?id:null,kind==='invoice'?id:null,gateway.accountRef,orderId(kind,id),randomUUID(),amount,now()])).rows[0];
  return matches(r,kind,intent);
 }
 async function find(client,kind,intent){
  if(!intent)return null;
  const ref=(await client.query(refQuery,[intent.intent_id])).rows[0]??null;
  return ref?matches(ref,kind,intent):null;
 }
 async function create(ref,{customerPhone,customerId,signal}={}){
  if(ref.account_ref!==gateway.accountRef||ref.provider_cf_order_id!==null||ref.environment!=='production'||ref.currency!=='INR')throw fail();
  const result=await gateway.createOrder({orderId:ref.provider_order_id,amountPaise:Number(ref.amount_paise),idempotencyKey:ref.idempotency_key,customerId,customerPhone,signal});
  if(result?.provider!=='cashfree'||result.environment!=='production'||result.accountRef!==gateway.accountRef||result.order?.id!==ref.provider_order_id||result.order?.status!=='ACTIVE'||result.order?.currency!=='INR'||result.order?.amountPaise!==Number(ref.amount_paise)||!cfRef(result.order.cfOrderId)||typeof result.paymentSessionId!=='string'||!/^session_[A-Za-z0-9_-]{10,2048}$/.test(result.paymentSessionId))throw fail();
  return result;
 }
 async function bindCreated(client,ref,result){
  const changed=(await client.query('UPDATE asan_app.cashfree_live_checkout_refs SET provider_cf_order_id=$2 WHERE intent_id=$1 AND account_ref=$3 AND provider_order_id=$4 AND provider_cf_order_id IS NULL RETURNING *',[ref.intent_id,result.order.cfOrderId,ref.account_ref,ref.provider_order_id])).rows[0];
  if(!changed)throw fail();
  await client.query('INSERT INTO asan_app.cashfree_live_recovery_jobs(intent_id,available_at) VALUES($1,$2) ON CONFLICT DO NOTHING',[changed.intent_id,new Date(+new Date(now())+60000)]);
  return changed;
 }
 async function inspect(ref,{signal}={}){
  if(ref.account_ref!==gateway.accountRef||!cfRef(ref.provider_cf_order_id))throw fail();
  const result=await gateway.inspectOrder({provider:'cashfree',environment:'production',accountRef:ref.account_ref,orderId:ref.provider_order_id,cfOrderId:ref.provider_cf_order_id,amountPaise:Number(ref.amount_paise),signal});
  if(result?.verified!==true||result.provider!=='cashfree'||result.environment!=='production'||result.accountRef!==ref.account_ref||result.order?.id!==ref.provider_order_id||result.order?.cfOrderId!==ref.provider_cf_order_id||result.order?.amountPaise!==Number(ref.amount_paise)||result.order?.currency!=='INR')throw fail();
  if(result.readyForFulfilment===true&&(!result.paid||result.hold||!cfRef(result.paymentId)||result.order.status!=='PAID'))throw fail();
  return result;
 }
 async function claim(client,kind,intent,ref,evidence){
  matches(ref,kind,intent);
  if(intent.state!=='order_known'||intent.provider_order_id!==ref.provider_order_id||!cfRef(ref.provider_cf_order_id)||evidence?.readyForFulfilment!==true||evidence.verified!==true||evidence.provider!=='cashfree'||evidence.environment!=='production'||evidence.accountRef!==ref.account_ref||evidence.order?.id!==ref.provider_order_id||evidence.order.cfOrderId!==ref.provider_cf_order_id||evidence.order.amountPaise!==Number(ref.amount_paise)||evidence.order.currency!=='INR'||evidence.order.status!=='PAID'||evidence.paid!==true||evidence.hold!==false||!cfRef(evidence.paymentId))throw fail();
  const params=[ref.account_ref,evidence.paymentId,ref.intent_id,ref.provider_order_id,Number(ref.amount_paise),now()];
  const added=await client.query('INSERT INTO asan_app.cashfree_live_capture_claims(account_ref,provider_payment_id,intent_id,provider_order_id,amount_paise,captured_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING intent_id',params);
  if(added.rows.length!==1)throw fail();
  return {id:evidence.paymentId,provider:'cashfree',environment:'production',accountRef:ref.account_ref};
 }
 return Object.freeze({reserve,find,create,bindCreated,inspect,claim,accountRef:gateway.accountRef});
}
