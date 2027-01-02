import express from 'express';
import {createCashfreeSandboxCheckoutStore} from './cashfreeSandboxCheckoutStore.js';
import {createCashfreeProductionCheckoutStore} from './cashfreeProductionCheckoutStore.js';
import {productionCheckoutCustomer,requireCashfreeClient} from './cashfreeCheckoutCustomer.js';
import {hasLifetimeParentCoupon,validParentCoupon} from '../../services/parentPaymentCoupon.js';
import {createHash,randomBytes} from 'node:crypto';

// Opt-in Institute fixed-fee checkout only. No SDK, environment loading, network,
// listener or timers on import; all gateway operations are explicit adapters.
const id=()=>randomBytes(12).toString('hex');
const ID=/^[a-f0-9]{24}$/;
const orderId=value=>typeof value==='string'&&/^order_[A-Za-z0-9]{1,80}$/.test(value);
const paymentId=value=>typeof value==='string'&&/^pay_[A-Za-z0-9]{1,80}$/.test(value);
const issue=(message,status=409,code='INVOICE_CHECKOUT_REVIEW')=>Object.assign(new Error(message),{status,code});
const hold=()=>issue('This invoice checkout needs support review before another payment can be started.',503,'INVOICE_CHECKOUT_HELD');
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function paise(value){
 const text=String(value);
 if(!/^(0|[1-9]\d*)(?:\.\d{1,2})?$/.test(text))throw issue('This invoice amount needs review.',400,'INVOICE_AMOUNT_INVALID');
 const [whole,part='']=text.split('.'),amount=BigInt(whole)*100n+BigInt(part.padEnd(2,'0'));
 if(amount<100n||amount>BigInt(Number.MAX_SAFE_INTEGER))throw issue('This invoice amount needs review.',400,'INVOICE_AMOUNT_INVALID');
 return Number(amount);
}
function snapshot(invoice){
 return hash(['institute-fixed-v1',...['_id','billingSource','instituteId','instituteName','routeName','parentId','childId','driverId','invoiceNumber','month','ratePerKm','baseAmount','platformCommission','totalAmount','totalDistance','completedDays','couponCode','waivedAmount'].map(k=>invoice[k]??null),invoice.dueDate?new Date(invoice.dueDate).toISOString():null]);
}
function publicInvoice(row){
 const keys=['_id','billingSource','instituteId','instituteName','routeName','parentId','childId','driverId','invoiceNumber','month','totalAmount','status','paymentStatus','paymentMethod','paidAt','razorpayOrderId','razorpayPaymentId','dueDate',...(row.paymentMethod==='Cashfree'?['cashfreeOrderId','cashfreePaymentId']:[])];
 return Object.fromEntries(keys.map(k=>[k,k==='totalAmount'?Number(row[k]):row[k]??null]));
}
const paid=row=>row.status==='Paid'&&row.paymentStatus==='Success';

export function createInstituteInvoiceCheckoutRouter(pool,{sessions,gateway,keyId,environment,clock=()=>new Date(),providerTimeoutMs=10000,restrictedCheckoutLocks=false,cashfreeSandboxGateway,cashfreeSandboxDefault=false,cashfreeLiveGateway,cashfreeLiveDefault=false,cashfreeLiveReady=false}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('Owned SQL pool and current Parent verifier are required');
 if(!['sandbox','production'].includes(environment)||typeof keyId!=='string'||!(environment==='sandbox'?/^rzp_test_[A-Za-z0-9]+$/:/^rzp_live_[A-Za-z0-9]+$/).test(keyId))throw TypeError('Explicit matching gateway mode and key ID required');
 if(!gateway||['createOrder','inspectOrder','verifyCheckoutSignature'].some(k=>typeof gateway[k]!=='function'))throw TypeError('An explicit verified gateway adapter is required');
 if(typeof clock!=='function'||!Number.isSafeInteger(providerTimeoutMs)||providerTimeoutMs<1||providerTimeoutMs>10000)throw TypeError('Invalid invoice checkout timing policy');
 const now=()=>{const value=new Date(clock());if(!Number.isFinite(+value))throw TypeError('Invalid checkout clock');return value;};
 if((cashfreeSandboxGateway||cashfreeSandboxDefault)&&(environment!=='sandbox'||restrictedCheckoutLocks||!cashfreeSandboxGateway))throw TypeError('Cashfree invoice integration is sandbox-only');
 if((cashfreeLiveGateway||cashfreeLiveDefault||cashfreeLiveReady)&&(environment!=='production'||!restrictedCheckoutLocks||cashfreeLiveReady!==true||!cashfreeLiveGateway||cashfreeSandboxGateway||cashfreeSandboxDefault))throw TypeError('Cashfree production requires verified readiness and restricted locks');
 const cf=cashfreeLiveGateway?createCashfreeProductionCheckoutStore(cashfreeLiveGateway,{environment,now}):cashfreeSandboxGateway?createCashfreeSandboxCheckoutStore(cashfreeSandboxGateway,{environment,now}):null;
 const cfDefault=cashfreeLiveDefault||cashfreeSandboxDefault;
 const captureTable=environment==='production'?'asan_app.cashfree_live_capture_claims':'asan_app.cashfree_sandbox_capture_claims';
 function cfResponse(ref,session){return {provider:'cashfree',environment,order_id:ref.provider_order_id,amount:Number(ref.amount_paise),currency:'INR',payment_session_id:session};}
 function cfMatches(invoice,intent,ref){return matching(invoice,intent)&&ref&&invoice.paymentMethod==='Cashfree'&&invoice.cashfreeOrderId===ref.provider_order_id&&intent.provider_order_id===ref.provider_order_id&&!invoice.razorpayOrderId&&!invoice.razorpayPaymentId&&!invoice.razorpaySignature&&!invoice.razorpayOrderLockToken&&!invoice.razorpayOrderLockExpiresAt;}
 async function cfPaid(client,invoice,intent,ref){
  if(!cfMatches(invoice,intent,ref)||!paid(invoice)||intent.state!=='captured'||invoice.cashfreePaymentId!==intent.provider_payment_id||!invoice.paidAt)throw hold();
  const claim=(await client.query(`SELECT intent_id FROM ${captureTable} WHERE intent_id=$1 AND account_ref=$2 AND provider_order_id=$3 AND provider_payment_id=$4 AND amount_paise=$5`,[intent.intent_id,ref.account_ref,ref.provider_order_id,invoice.cashfreePaymentId,Number(intent.amount_paise)])).rows[0];
  if(!claim)throw hold();return {paid:true,invoice:publicInvoice(invoice)};
 }
 async function tx(work){const c=await pool.connect();try{await c.query('BEGIN');const value=await work(c);await c.query('COMMIT');return value;}catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}}
 async function provider(method,payload){
  const controller=new AbortController();let timer;
  try{return await Promise.race([Promise.resolve().then(()=>gateway[method]({...payload,signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(hold());},providerTimeoutMs);})]);}
  finally{clearTimeout(timer);}
 }
 async function owned(token,invoiceId,work){
  if(!ID.test(invoiceId??''))throw issue('Invalid invoice ID.',400,'INVOICE_ID_INVALID');
  const initial=await sessions.verifyAccess(token,{kind:'parent'});
  const parentId=String(initial._id??initial.id);
  return tx(async c=>{
   // Obtain the update lock before the session verifier takes account SHARE.
   await c.query('SELECT "_id" FROM asan_app.parents WHERE "_id"=$1 FOR UPDATE',[parentId]);
   const actor=await sessions.verifyAccess(token,{kind:'parent'},c);
   if(String(actor._id??actor.id)!==parentId||actor.accountSource!=='institute'||!ID.test(actor.instituteId??''))throw issue('Only the Institute Parent who owns this invoice can pay it.',403,'INVOICE_PARENT_SCOPE');
   const invoice=(await c.query('SELECT * FROM asan_app.invoices WHERE "_id"=$1 AND "parentId"=$2 FOR UPDATE',[invoiceId,parentId])).rows[0];
   if(!invoice)throw issue('Invoice not found.',404,'INVOICE_NOT_FOUND');
   if(invoice.billingSource!=='institute_fixed')throw issue('Distance-based invoice checkout is not enabled in this SQL migration.',503,'INVOICE_DISTANCE_CHECKOUT_HOLD');
   if(invoice.instituteId!==actor.instituteId)throw issue('Invoice membership needs review.',403,'INVOICE_TENANT_MISMATCH');
   const institute=(await (restrictedCheckoutLocks?c.query('SELECT * FROM asan_app.lock_checkout_invoice_institute($1,$2)',[invoice._id,parentId]):c.query('SELECT "_id",name FROM asan_app.institutes WHERE "_id"=$1 FOR SHARE',[invoice.instituteId]))).rows[0];
   const parent=(await c.query('SELECT "_id",phone,"accountSource","instituteId","instituteName","isActive","deletedAt" FROM asan_app.parents WHERE "_id"=$1',[parentId])).rows[0];
   const child=(await c.query('SELECT "_id","parentId","instituteId","instituteName","accountSource","isActive","deletedAt" FROM asan_app.children WHERE "_id"=$1 FOR SHARE',[invoice.childId])).rows[0];
   const driver=(await (restrictedCheckoutLocks?c.query('SELECT * FROM asan_app.lock_checkout_invoice_driver($1,$2)',[invoice._id,parentId]):c.query('SELECT "_id","driverId","instituteId","instituteName","accountSource","isActive","deletedAt",status FROM asan_app.drivers WHERE "driverId"=$1 AND "instituteId"=$2 FOR SHARE',[invoice.driverId,invoice.instituteId]))).rows[0];
   if(!institute||invoice.instituteName!==institute.name||actor.instituteName!==institute.name||!parent||parent.instituteName!==institute.name||parent.isActive!==true||parent.deletedAt||parent.accountSource!=='institute'||parent.instituteId!==invoice.instituteId||
      !child||child.instituteName!==institute.name||child.isActive!==true||child.deletedAt||child.accountSource!=='institute'||child.parentId!==parentId||child.instituteId!==invoice.instituteId||
      !driver||driver.instituteName!==institute.name||driver.isActive!==true||driver.deletedAt||driver.status!=='approved'||driver.accountSource!=='institute'||driver.instituteId!==invoice.instituteId)throw issue('Invoice account references need review before payment.',409,'INVOICE_MEMBERSHIP_HOLD');
   const intent=(await c.query('SELECT * FROM asan_app.invoice_checkout_intents WHERE invoice_id=$1 FOR UPDATE',[invoiceId])).rows[0];
   return work(c,{actor,parent,invoice,child,driver,intent});
  });
 }
 function payable(invoice,intent){
  if(invoice.status==='Cancelled')throw issue('Cancelled invoices cannot be paid.',409,'INVOICE_CANCELLED');
  if(invoice.couponCode||invoice.couponAppliedAt||Number(invoice.waivedAmount??0)!==0||invoice.couponOriginalAmounts||invoice.paymentMethod==='Coupon')throw issue('Coupon and waived invoice settlement needs separate review.',503,'INVOICE_COUPON_CHECKOUT_HOLD');
  if(!['Pending','Overdue',...(intent?['Processing']:[])].includes(invoice.status)||!['Pending','Failed'].includes(invoice.paymentStatus)||invoice.paidAt||
    invoice.paymentMethod&&!(invoice.paymentMethod==='Razorpay'||(cf&&intent&&invoice.paymentMethod==='Cashfree')))throw hold();
  const amount=paise(invoice.totalAmount);
  // Fixed-fee invoices are immutable fee snapshots, never a distance/coupon
  // invoice with only its source label changed. Do not reprice a later fee.
  const zero=value=>(typeof value==='string'||typeof value==='number')&&/^0(?:[.]0+)?$/.test(String(value));
  if(amount>100000000||paise(invoice.baseAmount)!==amount||!zero(invoice.platformCommission)||!zero(invoice.ratePerKm))throw issue('This fixed-fee invoice has inconsistent billing amounts. Support review is required.',503,'INVOICE_FIXED_FEE_SHAPE_HOLD');
  return amount;
 }
 function matching(invoice,intent){
  return intent&&intent.invoice_id===invoice._id&&intent.parent_id===invoice.parentId&&intent.institute_id===invoice.instituteId&&
   intent.environment===environment&&intent.currency==='INR'&&Number(intent.amount_paise)===paise(invoice.totalAmount)&&intent.snapshot_hash===snapshot(invoice)&&
   intent.receipt==='invsql_'+intent.intent_id;
 }
 function orderEvidence(result,intent){
  const order=result?.order;
  return result?.verified===true&&result.environment===environment&&order&&orderId(order.id)&&order.amount===Number(intent.amount_paise)&&order.currency==='INR'&&
   order.receipt===intent.receipt&&['created','attempted','paid'].includes(order.status)&&
   (order.amount_paid===undefined||Number.isSafeInteger(order.amount_paid)&&order.amount_paid>=0&&order.amount_paid<=order.amount);
 }
 function responseOrder(intent){return {order_id:intent.provider_order_id,amount:Number(intent.amount_paise),currency:'INR',keyId};}
 async function quarantine(intentId,state='unknown',providerPayment){
  await pool.query('UPDATE asan_app.invoice_checkout_intents SET state=$2,provider_payment_id=COALESCE($3,provider_payment_id),updated_at=$4 WHERE intent_id=$1 AND state<>$5',[intentId,state,providerPayment??null,now(),'captured']);
 }
 async function settle(token,invoiceId,intent,receipt,signature){
  const result=await owned(token,invoiceId,async(c,current)=>{
   const {invoice,driver}=current,live=current.intent;
   if(!matching(invoice,live)||live.intent_id!==intent.intent_id||live.provider_order_id!==intent.provider_order_id)return {held:true};
   if(paid(invoice)&&live.state==='captured'&&invoice.razorpayPaymentId===receipt.id&&live.provider_payment_id===receipt.id)return {paid:true,invoice:publicInvoice(invoice)};
   if(live.state!=='order_known'||invoice.razorpayOrderId!==intent.provider_order_id)return {held:true};
   try{payable(invoice,live);}catch{return {held:true};}
   const date=now();
   const updated=(await c.query('UPDATE asan_app.invoices SET status=$2,"paymentStatus"=$3,"paymentMethod"=$4,"paidAt"=$5,"razorpayPaymentId"=$6,"razorpaySignature"=$7,"razorpayOrderLockToken"=NULL,"razorpayOrderLockExpiresAt"=NULL,"updatedAt"=$5 WHERE "_id"=$1 RETURNING *',[invoiceId,'Paid','Success','Razorpay',date,receipt.id,null])).rows[0];
   await c.query('UPDATE asan_app.invoice_checkout_intents SET state=$2,provider_payment_id=$3,updated_at=$4 WHERE intent_id=$1',[intent.intent_id,'captured',receipt.id,date]);
   for(const [kind,recipient] of [['parent',invoice.parentId],['driver',driver.driverId]]){
    const noticeId=hash(['invoice-paid-notice',intent.intent_id,kind]).slice(0,24);
    await c.query('INSERT INTO asan_app.notifications ("_id",parent,driver,child,"recipientType","notificationKey",title,message,type,meta,"createdAt","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$11) ON CONFLICT ("_id") DO NOTHING',
     [noticeId,kind==='parent'?recipient:null,kind==='driver'?recipient:null,invoice.childId,kind,'INSTITUTE_INVOICE_PAID',kind==='parent'?'Payment Successful':'Institute payment confirmed','Your institute transport payment is confirmed. Open Payments for the invoice.','payment_received',JSON.stringify({invoiceId,instituteId:invoice.instituteId}),date]);
   }
   return {paid:true,invoice:publicInvoice(updated)};
  });
  if(result.held){await quarantine(intent.intent_id,'blocked',receipt.id);throw hold();}
  return result;
 }
 async function inspect(token,invoiceId,intent,checkout){
  if(checkout){
   if(checkout.razorpay_order_id!==intent.provider_order_id||!paymentId(checkout.razorpay_payment_id)||typeof checkout.razorpay_signature!=='string'||!/^[a-f0-9]{64}$/i.test(checkout.razorpay_signature))throw issue('Payment confirmation is incomplete or does not belong to this invoice.',400,'INVOICE_CONFIRMATION_INVALID');
   if(await provider('verifyCheckoutSignature',{orderId:intent.provider_order_id,paymentId:checkout.razorpay_payment_id,signature:checkout.razorpay_signature})!==true)throw issue('Razorpay payment signature is invalid.',400,'INVOICE_SIGNATURE_INVALID');
  }
  let evidence;try{evidence=await provider('inspectOrder',{orderId:intent.provider_order_id});}catch{throw hold();}
  if(!orderEvidence(evidence,intent)||evidence.order.id!==intent.provider_order_id||!Array.isArray(evidence.payments)||evidence.payments.length>100){await quarantine(intent.intent_id,'blocked');throw hold();}
  const known=new Set(['created','authorized','failed','captured']);
  if(evidence.payments.some(p=>!p||!paymentId(p.id)||p.order_id!==intent.provider_order_id||p.currency!=='INR'||!Number.isSafeInteger(p.amount)||p.amount!==Number(intent.amount_paise)||!known.has(p.status))){await quarantine(intent.intent_id,'blocked');throw hold();}
  const captured=evidence.payments.filter(p=>p.status==='captured');
  if(captured.length>1||evidence.order.status==='paid'&&captured.length!==1||captured.length===1&&evidence.order.status!=='paid'||captured.length&&evidence.payments.some(p=>p.status==='authorized'||p.status==='created')){await quarantine(intent.intent_id,'blocked');throw hold();}
  const receipt=captured[0];
  if(receipt){
   if(checkout&&receipt.id!==checkout.razorpay_payment_id)throw issue('Payment confirmation does not match the captured payment.',409,'INVOICE_PAYMENT_MISMATCH');
   return settle(token,invoiceId,intent,receipt,checkout?.razorpay_signature);
  }
  // A callback is never enough: authorized/failed/no-payment is not Paid.
  if(checkout||evidence.payments.some(p=>p.status==='authorized'||p.status==='created'))throw issue('Razorpay has not confirmed a captured payment for this invoice yet.',409,'INVOICE_PAYMENT_PENDING');
  return owned(token,invoiceId,async(_,{invoice,intent:live})=>{
   if(!matching(invoice,live)||live.intent_id!==intent.intent_id||live.provider_order_id!==intent.provider_order_id)throw hold();
   if(paid(invoice)&&live.state==='captured'&&live.provider_payment_id===invoice.razorpayPaymentId)return {paid:true,invoice:publicInvoice(invoice)};
   if(live.state!=='order_known'||invoice.razorpayOrderId!==intent.provider_order_id)throw hold();
   payable(invoice,live);return {paid:false,...responseOrder(live)};
  });
 }
 async function order(token,invoiceId,capability){
  const reserved=await owned(token,invoiceId,async(c,{invoice,intent,parent})=>{
   if(intent){
    const ref=cf?await cf.find(c,'invoice',intent):null;
    if((invoice.paymentMethod==='Cashfree')!==Boolean(ref))throw hold();
    if(ref){
     if(!cfMatches(invoice,intent,ref))throw hold();
     if(paid(invoice))return cfPaid(c,invoice,intent,ref);
     payable(invoice,intent);
     if(intent.state!=='order_known')throw hold();
     if(environment==='production')requireCashfreeClient(capability);
     return {existingCashfree:ref,intent};
    }
    if(!matching(invoice,intent))throw hold();
    if(paid(invoice)&&intent.state==='captured'&&intent.provider_payment_id===invoice.razorpayPaymentId&&intent.provider_order_id===invoice.razorpayOrderId)return {paid:true,invoice:publicInvoice(invoice)};
    payable(invoice,intent);
    if(intent.state!=='order_known'||!orderId(intent.provider_order_id)||invoice.razorpayOrderId!==intent.provider_order_id)throw hold();
    return {existing:intent};
   }
   const amount=payable(invoice);
   if(invoice.razorpayOrderId||invoice.razorpayPaymentId||invoice.razorpaySignature||invoice.razorpayOrderLockToken||invoice.razorpayOrderLockExpiresAt||invoice.cashfreeOrderId||invoice.cashfreePaymentId)throw hold();
   let customer;
   if(cfDefault&&environment==='production'){requireCashfreeClient(capability);customer=productionCheckoutCustomer(parent);}
   const intentId=id(),date=now(),receipt='invsql_'+intentId;
   const row=(await c.query('INSERT INTO asan_app.invoice_checkout_intents(invoice_id,intent_id,parent_id,institute_id,amount_paise,currency,environment,snapshot_hash,receipt,state,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING *',[invoiceId,intentId,invoice.parentId,invoice.instituteId,amount,'INR',environment,snapshot(invoice),receipt,'creating',date])).rows[0];
   if(cfDefault){
    const ref=await cf.reserve(c,'invoice',row);
    await c.query('UPDATE asan_app.invoices SET status=$2,"paymentStatus"=$3,"paymentMethod"=$4,"updatedAt"=$5 WHERE "_id"=$1',[invoiceId,'Processing','Pending','Cashfree',date]);
    return {intent:row,cashfreeRef:ref,customer};
   }
   // Processing persists even after lock expiry: an unknown create must never be
   // treated as an abandoned unpaid invoice or silently retried.
   await c.query('UPDATE asan_app.invoices SET status=$2,"paymentStatus"=$7,"paymentMethod"=$3,"razorpayOrderLockToken"=$4,"razorpayOrderLockExpiresAt"=$5,"updatedAt"=$6 WHERE "_id"=$1',[invoiceId,'Processing','Razorpay',intentId,new Date(+date+providerTimeoutMs),date,'Pending']);
   return {intent:row};
  });
  if(reserved.paid)return reserved;
  if(reserved.cashfreeRef)return createCashfreeOrder(token,invoiceId,reserved);
  if(reserved.existingCashfree)return inspectCashfree(token,invoiceId,reserved.intent,reserved.existingCashfree);
  if(reserved.existing)return inspect(token,invoiceId,reserved.existing);
  const intent=reserved.intent;let created;
  try{created=await provider('createOrder',{amount:Number(intent.amount_paise),currency:'INR',receipt:intent.receipt,partial_payment:false});if(!orderEvidence(created,intent)||created.order.status!=='created')throw hold();}
  catch{await quarantine(intent.intent_id);throw hold();}
  // Persist an explicit provider order even if the request's session expires.
  // This server-owned receipt CAS grants no user access and settles no money.
  const saved=await tx(async c=>{
   const invoice=(await c.query('SELECT * FROM asan_app.invoices WHERE "_id"=$1 FOR UPDATE',[invoiceId])).rows[0];
   const live=(await c.query('SELECT * FROM asan_app.invoice_checkout_intents WHERE invoice_id=$1 FOR UPDATE',[invoiceId])).rows[0];
   if(!live||live.intent_id!==intent.intent_id||live.state!=='creating')return {held:true};
   const matches=invoice&&matching(invoice,live)&&invoice.status==='Processing'&&invoice.paymentStatus==='Pending'&&!invoice.razorpayOrderId&&invoice.razorpayOrderLockToken===intent.intent_id;
   await c.query('UPDATE asan_app.invoice_checkout_intents SET provider_order_id=$2,state=$3,updated_at=$4 WHERE intent_id=$1',[intent.intent_id,created.order.id,matches?'order_known':'blocked',now()]);
   if(!matches)return {held:true};
   await c.query('UPDATE asan_app.invoices SET "razorpayOrderId"=$2,"razorpayOrderLockToken"=NULL,"razorpayOrderLockExpiresAt"=NULL,"updatedAt"=$3 WHERE "_id"=$1',[invoiceId,created.order.id,now()]);
   return {};
  });
  if(saved.held)throw hold();
  return owned(token,invoiceId,async(_,{invoice,intent:live})=>{
   if(!matching(invoice,live)||live.state!=='order_known'||live.provider_order_id!==created.order.id||invoice.razorpayOrderId!==created.order.id)throw hold();
   payable(invoice,live);return responseOrder(live);
  });
 }
 async function createCashfreeOrder(token,invoiceId,reserved){
  const intent=reserved.intent;let created;
  try{created=await cf.create(reserved.cashfreeRef,environment==='production'?reserved.customer:{customerId:'asan_sandbox_'+intent.intent_id,customerPhone:'9999999999'});}catch{await quarantine(intent.intent_id);throw hold();}
  const saved=await tx(async c=>{
   await c.query('SELECT "_id" FROM asan_app.parents WHERE "_id"=$1 FOR UPDATE',[intent.parent_id]);
   const invoice=(await c.query('SELECT * FROM asan_app.invoices WHERE "_id"=$1 FOR UPDATE',[invoiceId])).rows[0];
   const live=(await c.query('SELECT * FROM asan_app.invoice_checkout_intents WHERE invoice_id=$1 FOR UPDATE',[invoiceId])).rows[0];
   if(!live||live.intent_id!==intent.intent_id||live.state!=='creating')return {held:true};
   const ref=await cf.find(c,'invoice',live);
   if(!ref||ref.provider_order_id!==reserved.cashfreeRef.provider_order_id)throw hold();
   await cf.bindCreated(c,ref,created);
   const matches=invoice&&matching(invoice,live)&&invoice.status==='Processing'&&invoice.paymentStatus==='Pending'&&invoice.paymentMethod==='Cashfree'&&!invoice.cashfreeOrderId&&!invoice.razorpayOrderId;
   await c.query('UPDATE asan_app.invoice_checkout_intents SET provider_order_id=$2,state=$3,updated_at=$4 WHERE intent_id=$1',[intent.intent_id,created.order.id,matches?'order_known':'blocked',now()]);
   if(!matches)return {held:true};
   await c.query('UPDATE asan_app.invoices SET "cashfreeOrderId"=$2,"updatedAt"=$3 WHERE "_id"=$1',[invoiceId,created.order.id,now()]);
   return {};
  });
  if(saved.held)throw hold();
  return owned(token,invoiceId,async(c,{invoice,intent:live})=>{
   const ref=await cf.find(c,'invoice',live);
   if(!cfMatches(invoice,live,ref)||live.state!=='order_known'||ref.provider_cf_order_id!==created.order.cfOrderId)throw hold();
   payable(invoice,live);return cfResponse(ref,created.paymentSessionId);
  });
 }
 async function inspectCashfree(token,invoiceId,intent,ref,checkout){
  if(checkout&&(checkout.provider!=='cashfree'||checkout.order_id!==ref.provider_order_id))throw issue('Payment confirmation does not belong to this invoice.',400,'INVOICE_CONFIRMATION_INVALID');
  const evidence=await cf.inspect(ref);
  return owned(token,invoiceId,async(c,{invoice,driver,intent:live})=>{
   const current=await cf.find(c,'invoice',live);
   if(!cfMatches(invoice,live,current)||live.intent_id!==intent.intent_id||current.provider_cf_order_id!==ref.provider_cf_order_id)throw hold();
   if(paid(invoice))return cfPaid(c,invoice,live,current);
   if(live.state!=='order_known')throw hold();
   payable(invoice,live);
   if(evidence.readyForFulfilment!==true){
    if(evidence.hold||evidence.paid||!evidence.mayOfferExisting)return {paid:false,status:'PENDING'};
    return {paid:false,...cfResponse(current,evidence.paymentSessionId)};
   }
   const receipt=await cf.claim(c,'invoice',live,current,evidence),date=now();
   const updated=(await c.query('UPDATE asan_app.invoices SET status=$2,"paymentStatus"=$3,"paidAt"=$4,"cashfreePaymentId"=$5,"updatedAt"=$4 WHERE "_id"=$1 RETURNING *',[invoiceId,'Paid','Success',date,receipt.id])).rows[0];
   await c.query('UPDATE asan_app.invoice_checkout_intents SET state=$2,provider_payment_id=$3,updated_at=$4 WHERE intent_id=$1',[intent.intent_id,'captured',receipt.id,date]);
   for(const [kind,recipient] of [['parent',invoice.parentId],['driver',driver.driverId]]){
    const noticeId=hash(['invoice-paid-notice',intent.intent_id,kind]).slice(0,24);
    await c.query('INSERT INTO asan_app.notifications ("_id",parent,driver,child,"recipientType","notificationKey",title,message,type,meta,"createdAt","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$11) ON CONFLICT ("_id") DO NOTHING',
     [noticeId,kind==='parent'?recipient:null,kind==='driver'?recipient:null,invoice.childId,kind,'INSTITUTE_INVOICE_PAID',kind==='parent'?'Payment Successful':'Institute payment confirmed','Your institute transport payment is confirmed. Open Payments for the invoice.','payment_received',JSON.stringify({invoiceId,instituteId:invoice.instituteId}),date]);
   }
   return {paid:true,invoice:publicInvoice(updated)};
  });
 }
 // Explicit check-only operation: never reserve/create an order, reveal a
 // checkout session, or trust an SDK callback.
 async function status(token,invoiceId){
  const base=await owned(token,invoiceId,async(c,{invoice,intent})=>{
   if(!intent)return paid(invoice)?{paid:true,invoice:publicInvoice(invoice)}:{paid:false,status:'NOT_STARTED'};
   const ref=cf?await cf.find(c,'invoice',intent):null;
   if((invoice.paymentMethod==='Cashfree')!==Boolean(ref)||!matching(invoice,intent))throw hold();
   if(ref){
    if(!cfMatches(invoice,intent,ref))throw hold();
    if(paid(invoice))return cfPaid(c,invoice,intent,ref);
    if(intent.state!=='order_known')throw hold();
    return {intent,ref};
   }
   if(paid(invoice)&&intent.state==='captured'&&invoice.razorpayPaymentId===intent.provider_payment_id&&invoice.razorpayOrderId===intent.provider_order_id)return {paid:true,invoice:publicInvoice(invoice)};
   if(intent.state!=='order_known'||invoice.razorpayOrderId!==intent.provider_order_id||!orderId(intent.provider_order_id))throw hold();
   return {intent};
  });
  if(!base.intent)return base;
  const result=base.ref?await inspectCashfree(token,invoiceId,base.intent,base.ref):await inspect(token,invoiceId,base.intent);
  return result.paid?result:{paid:false,status:result.status==='PENDING'?'PENDING':'UNPAID'};
 }
 async function verify(token,invoiceId,checkout){
  const intent=await owned(token,invoiceId,async(c,{invoice,intent})=>{
   const ref=cf&&intent?await cf.find(c,'invoice',intent):null;
   if((invoice.paymentMethod==='Cashfree')!==Boolean(ref))throw hold();
   if(ref){
    if(!cfMatches(invoice,intent,ref)||checkout?.provider!=='cashfree'||checkout.order_id!==ref.provider_order_id)throw issue('Payment confirmation does not belong to this invoice.',400,'INVOICE_CONFIRMATION_INVALID');
    if(paid(invoice))return {cashfreeAlreadyPaid:await cfPaid(c,invoice,intent,ref)};
    if(intent.state!=='order_known')throw hold();
    payable(invoice,intent);return {cashfreeRef:ref,intent};
   }
   if(!intent||!matching(invoice,intent)||!orderId(intent.provider_order_id)||invoice.razorpayOrderId!==intent.provider_order_id||!['order_known','captured'].includes(intent.state))throw hold();
   if(paid(invoice)&&intent.state==='captured'){
    if(checkout?.razorpay_payment_id!==invoice.razorpayPaymentId||checkout?.razorpay_order_id!==invoice.razorpayOrderId)throw issue('This invoice has already been paid.',409,'INVOICE_ALREADY_PAID');
    return {alreadyPaid:publicInvoice(invoice),intent};
   }
   payable(invoice,intent);return intent;
  });
  if(intent.cashfreeAlreadyPaid)return intent.cashfreeAlreadyPaid;
  if(intent.cashfreeRef)return inspectCashfree(token,invoiceId,intent.intent,intent.cashfreeRef,checkout);
  if(intent.alreadyPaid){
   const data=checkout??{};
   if(!paymentId(data.razorpay_payment_id)||typeof data.razorpay_signature!=='string'||!/^[a-f0-9]{64}$/i.test(data.razorpay_signature)||await provider('verifyCheckoutSignature',{orderId:intent.intent.provider_order_id,paymentId:data.razorpay_payment_id,signature:data.razorpay_signature})!==true)throw issue('Razorpay payment signature is invalid.',400,'INVOICE_SIGNATURE_INVALID');
   return {paid:true,invoice:intent.alreadyPaid};
  }
  return inspect(token,invoiceId,intent,checkout??{});
 }
 async function coupon(token,invoiceId,body){
  return owned(token,invoiceId,async(c,{actor,invoice,driver,intent})=>{
   if(!hasLifetimeParentCoupon(actor)||typeof body?.code!=='string'||body.code.length>64||!validParentCoupon(actor,body.code,now()))
    throw issue('Coupon is invalid or unavailable for this account.',403,'INVOICE_COUPON_NOT_ALLOWED');
   const providerHistory=invoice.razorpayOrderId||invoice.razorpayPaymentId||invoice.razorpaySignature||invoice.razorpayOrderLockToken||invoice.razorpayOrderLockExpiresAt||invoice.cashfreeOrderId||invoice.cashfreePaymentId;
   if(invoice.couponAppliedAt&&paid(invoice)&&invoice.paymentMethod==='Coupon'&&Number(invoice.totalAmount)===0&&Number(invoice.baseAmount)===0&&Number(invoice.waivedAmount)>0&&!intent&&!providerHistory)
    return {waived:true,invoice:publicInvoice(invoice)};
   if(intent||providerHistory||!['Pending','Overdue'].includes(invoice.status)||invoice.paymentMethod||invoice.paymentStatus!=='Pending')
    throw issue('An existing payment must be resolved before using the coupon.',409,'INVOICE_COUPON_PAYMENT_EXISTS');
   payable(invoice,null);
   // No waiver may modify an already existing payout, including an unpaid one.
   if((await c.query('SELECT "_id" FROM asan_app.driverpayouts WHERE "invoiceId"=$1 LIMIT 1',[invoiceId])).rows.length)
    throw issue('Existing payout history needs review.',409,'INVOICE_COUPON_PAYOUT_EXISTS');
   const date=now();
   const updated=(await c.query('SELECT * FROM asan_app.apply_parent_institute_invoice_waiver($1,$2,$3,$4)',[invoiceId,actor._id,body.code.trim(),date])).rows[0];
   if(!updated)throw issue('Invoice changed. Please try again.');
   for(const [kind,recipient] of [['parent',invoice.parentId],['driver',driver.driverId]]){
    const noticeId=hash(['invoice-waived-notice',invoiceId,kind]).slice(0,24);
    await c.query('INSERT INTO asan_app.notifications ("_id",parent,driver,child,"recipientType","notificationKey",title,message,type,meta,"createdAt","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$11)',
     [noticeId,kind==='parent'?recipient:null,kind==='driver'?recipient:null,invoice.childId,kind,'INSTITUTE_INVOICE_COUPON_APPLIED',kind==='parent'?'Coupon Applied':'Invoice waived','The invoice was waived. No payment was collected.','general',JSON.stringify({invoiceId,instituteId:invoice.instituteId}),date]);
   }
   return {waived:true,invoice:publicInvoice(updated)};
  });
 }
 async function budget(token,invoiceId){
  if(typeof invoiceId!=='string'||!ID.test(invoiceId))throw issue('Invalid invoice ID.',400,'INVOICE_ID_INVALID');
  const actor=await sessions.verifyAccess(token,{kind:'parent'}),date=now(),slot=Math.floor(+date/900000);
  const key=hash(['institute-invoice-checkout',actor._id??actor.id,slot]);
  const result=await pool.query('INSERT INTO asan_app.loginbudgets ("_id",count,"expiresAt") VALUES($1,1,$2) ON CONFLICT ("_id") DO UPDATE SET count=COALESCE(asan_app.loginbudgets.count,0)+1 WHERE COALESCE(asan_app.loginbudgets.count,0)<30 RETURNING "_id"',[key,new Date((slot+2)*900000)]);
  if(!result.rows.length)throw issue('Too many payment checks. Please wait before trying again.',429,'INVOICE_CHECKOUT_RATE_LIMIT');
 }
 const router=express.Router();
 const handler=operation=>async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
   const token=req.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
   if(!token||token.length>8192)throw issue('Parent sign-in required.',401,'SESSION_INVALID');
   await budget(token,req.params.id);
   const result=await operation(token,req.params.id,req.body);
   return res.json({success:true,data:result});
  }catch(error){
   const status=Number.isInteger(error.status)&&error.status>=400&&error.status<600?error.status:503;
   const code=typeof error.code==='string'&&/^(INVOICE_|SESSION_)[A-Z_]+$/.test(error.code)?error.code:'INVOICE_CHECKOUT_UNAVAILABLE';
   if(status===429)res.set('Retry-After','900');
   return res.status(status).json({success:false,code,message:status<500||code.startsWith('INVOICE_')&&code!=='INVOICE_CHECKOUT_UNAVAILABLE'?error.message:'Invoice payment temporarily unavailable.'});
  }
 };
 router.post('/:id/payment/coupon',handler(coupon));router.post('/:id/payment/order',handler(order));
 router.post('/:id/payment/verify',handler(verify));router.post('/:id/payment/status',handler(status));
 Object.defineProperty(router,'invoiceCheckoutService',{value:Object.freeze({order,verify,coupon,status})});
 return router;
}

