import express from 'express';
import {assertRenewalCheckout} from './schoolRenewalOffers.js';
import {createCashfreeSandboxCheckoutStore} from './cashfreeSandboxCheckoutStore.js';
import {createCashfreeProductionCheckoutStore} from './cashfreeProductionCheckoutStore.js';
import {productionCheckoutCustomer,requireCashfreeClient} from './cashfreeCheckoutCustomer.js';
import {hasLifetimeParentCoupon,validParentCoupon} from '../../services/parentPaymentCoupon.js';
import {monthEnd,bookingServicePeriod} from '../../services/paymentRules.js';
import {queueBookingNotice} from './bookingActivation.js';
import {queueParentPaymentStatusNotice} from './parentPaymentNotices.js';
import {createHash,randomBytes} from 'node:crypto';
import {quoteForDistance} from '../../services/bookingPricing.js';
import {bookingPaymentDetailView,canInspectClosedCheckout,closedCheckoutStatus,existingCheckoutMayBeOffered} from '../../services/bookingCheckoutClosure.js';

const id=()=>randomBytes(12).toString('hex');
const ID=/^[a-f0-9]{24}$/;
const PENDING=new Set(['CREATING','CREATED','ACTIVE','PENDING','FAILED']);
const err=(message,status=409,code='CHECKOUT_REVIEW_REQUIRED')=>Object.assign(new Error(message),{status,code});
const hold=()=>err('Payment requires support review before another payment can be started.',503,'CHECKOUT_HELD');
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const hash=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
function paise(value){
 const source=String(value);if(!/^\d+(?:\.\d{1,2})?$/.test(source))throw err('Booking price needs review.');
 const [whole,fraction='']=source.split('.'),result=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
 if(result<0n||result>BigInt(Number.MAX_SAFE_INTEGER))throw err('Booking price needs review.');return Number(result);
}
function snapshot(booking){return {parentId:booking.parentId,assignedDriverId:booking.assignedDriverId,childId:booking.childId,childIds:booking.childIds,route:booking.route,quote:booking.quote};}
function quoteAmount(booking){
 try{
  const saved=booking.quote,route=booking.route;if(!saved||!route||saved.currency!=='INR')throw Error();
  const computed=quoteForDistance(route.distanceKm,saved.vehicleType,saved.childCount,saved.workingDays,saved.pricingVersion||'legacy');
  for(const field of ['totalMonthly','distanceCharge','additionalChildCharge','rideSubtotal','platformFee','tax','discount'])if(paise(saved[field]??(field==='discount'?0:undefined))!==paise(computed[field]))throw Error();
  for(const field of ['vehicleType','workingDays','childCount','ratePerKm','platformFeeRate'])if(saved[field]!==computed[field])throw Error();
  const amount=paise(computed.totalMonthly);if(amount<100)throw Error();return amount;
 }catch{throw err('This booking price needs review before payment. Please contact support.');}
}


// Opt-in local composition. All gateway behavior is supplied explicitly; never loads credentials/providers.
export function createBookingCheckout(pool,{sessions,authenticate=sessions?.verifyAccess,gateway,environment,keyId,onCaptured,finalizeCaptured=onCaptured,clock=()=>new Date(),providerTimeoutMs=10000,checkoutLimit=30,restrictedCheckoutLocks=false,cashfreeSandboxGateway,cashfreeSandboxDefault=false,cashfreeLiveGateway,cashfreeLiveDefault=false,cashfreeLiveReady=false,renewalGate=false}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function'||typeof authenticate!=='function')throw TypeError('Owned SQL pool and current Parent session verifier required');
 if(!['sandbox','production'].includes(environment)||typeof keyId!=='string'||!(environment==='sandbox'?/^rzp_test_[A-Za-z0-9]+$/:/^rzp_live_[A-Za-z0-9]+$/).test(keyId))throw TypeError('Explicit matching gateway mode and key ID required');
 if(!gateway||['createOrder','inspectOrder','verifyCheckoutSignature'].some(k=>typeof gateway[k]!=='function'))throw TypeError('An explicit verified gateway adapter is required');
 if(finalizeCaptured!==undefined&&typeof finalizeCaptured!=='function')throw TypeError('Captured-payment finalizer must be a function');
 if(typeof clock!=='function'||!Number.isSafeInteger(providerTimeoutMs)||providerTimeoutMs<1||providerTimeoutMs>10000)throw TypeError('Invalid checkout timing policy');
 if(!Number.isSafeInteger(checkoutLimit)||checkoutLimit<1||checkoutLimit>30)throw TypeError('Invalid checkout request budget');
 const now=()=>{const date=new Date(clock());if(!Number.isFinite(+date))throw TypeError('Invalid checkout time');return date;};
 if((cashfreeSandboxGateway||cashfreeSandboxDefault)&&(environment!=='sandbox'||restrictedCheckoutLocks||!cashfreeSandboxGateway))throw TypeError('Cashfree checkout integration is sandbox-only');
 if((cashfreeLiveGateway||cashfreeLiveDefault||cashfreeLiveReady)&&(environment!=='production'||!restrictedCheckoutLocks||cashfreeLiveReady!==true||!cashfreeLiveGateway||cashfreeSandboxGateway||cashfreeSandboxDefault))throw TypeError('Cashfree production requires verified readiness and restricted locks');
 const cf=cashfreeLiveGateway?createCashfreeProductionCheckoutStore(cashfreeLiveGateway,{environment,now}):cashfreeSandboxGateway?createCashfreeSandboxCheckoutStore(cashfreeSandboxGateway,{environment,now}):null;
 const cfDefault=cashfreeLiveDefault||cashfreeSandboxDefault;
 const captureTable=environment==='production'?'asan_app.cashfree_live_capture_claims':'asan_app.cashfree_sandbox_capture_claims';
 function responseCashfree(ref,paymentSessionId){return {provider:'cashfree',environment,order_id:ref.provider_order_id,amount:Number(ref.amount_paise),currency:'INR',payment_session_id:paymentSessionId};}
 async function cashfreePaid(client,payment,intent,ref){
  if(!ref||!intent||intent.state!=='captured'||payment.status!=='PAID'||payment.provider!=='cashfree'||payment.environment!==environment||payment.orderId!==ref.provider_order_id||payment.paymentId!==intent.provider_payment_id||!payment.paidAt)throw hold();
  const claim=(await client.query(`SELECT intent_id FROM ${captureTable} WHERE intent_id=$1 AND account_ref=$2 AND provider_order_id=$3 AND provider_payment_id=$4 AND amount_paise=$5`,[intent.intent_id,ref.account_ref,payment.orderId,payment.paymentId,Number(intent.amount_paise)])).rows[0];
  if(!claim)throw hold();return {paid:true,status:'PAID'};
 }
 async function charge(token){
  const actor=await authenticate(token,{kind:'parent'},pool),date=now(),slot=Math.floor(+date/60000);
  const result=await pool.query(`INSERT INTO asan_app.loginbudgets("_id",count,"expiresAt") VALUES($1,1,$2) ON CONFLICT("_id") DO UPDATE SET count=coalesce(asan_app.loginbudgets.count,0)+1 WHERE coalesce(asan_app.loginbudgets.count,0)<$3 RETURNING "_id"`,[hash(['booking-checkout-budget-v1',actor._id,slot]),new Date((slot+2)*60000),checkoutLimit]);
  if(result.rows.length!==1)throw err('Too many payment checks. Please wait a minute before trying again.',429,'CHECKOUT_RATE_LIMITED');
 }
 async function transaction(task){const client=await pool.connect();try{await client.query('BEGIN');const value=await task(client);await client.query('COMMIT');return value;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 async function provider(method,payload){let timer;const controller=new AbortController();try{return await Promise.race([Promise.resolve().then(()=>gateway[method]({...payload,signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(hold());},providerTimeoutMs);})]);}finally{clearTimeout(timer);}}
 async function owned(token,bookingId,task){
  if(typeof bookingId!=='string'||!ID.test(bookingId))throw err('Invalid booking ID',400,'INVALID_BOOKING_ID');
  const first=await authenticate(token,{kind:'parent'},pool);
  return transaction(async client=>{
   // Parent is locked before the verifier's SHARE lock, never upgraded under concurrency.
   await client.query('SELECT "_id" FROM asan_app.parents WHERE "_id"=$1 FOR UPDATE',[first._id]);
   const actor=await authenticate(token,{kind:'parent'},client);
   if(actor._id!==first._id||actor.accountSource!=='individual'||actor.instituteId)throw err('This checkout is not available for this account.',403,'CHECKOUT_ACCOUNT_SCOPE');
   const booking=(await client.query('SELECT * FROM asan_app.bookings WHERE "_id"=$1 AND "parentId"=$2 FOR UPDATE',[bookingId,actor._id])).rows[0];
   if(!booking)throw err('Booking not found',404,'BOOKING_NOT_FOUND');
   const payment=(await client.query('SELECT * FROM asan_app.bookingpayments WHERE "bookingId"=$1 FOR UPDATE',[bookingId])).rows[0];
   const intent=(await client.query('SELECT * FROM asan_app.booking_checkout_intents WHERE booking_id=$1 FOR UPDATE',[bookingId])).rows[0];
   if(payment&&payment.parentId!==actor._id)throw hold();
   return task(client,{actor,booking,payment,intent});
  });
 }
 function servicePeriod(booking,date){
  let period;try{period=bookingServicePeriod(booking,date);}catch{throw err('The selected service dates need review.',409,'BOOKING_SERVICE_PERIOD_INVALID');}
  if(+period.endsAt<=+date)throw err('The selected monthly service period has ended. Cancel this unpaid request and book again with a new start date.',409,'BOOKING_SERVICE_PERIOD_ENDED');
  return period;
 }
 async function available(client,booking,{capturedReceipt=false}={}){
  if(booking.status!=='awaiting_payment'||!booking.assignedDriverId||booking.couponAppliedAt||booking.paidAt)throw err('Payment is available after the driver accepts.');
  if(!capturedReceipt&&booking.renewedFromBookingId){if(cashfreeLiveDefault&&!renewalGate)throw err('Renewal checkout is unavailable until the Captain acceptance gate is ready.',503,'CHECKOUT_RENEWAL_NOT_READY');if(renewalGate)await assertRenewalCheckout(client,booking,now());}
  servicePeriod(booking,now());
  const driver=(await (restrictedCheckoutLocks?client.query('SELECT "_id" FROM asan_app.lock_checkout_booking_driver($1,$2)',[booking._id,booking.parentId]):client.query('SELECT "_id" FROM asan_app.active_drivers WHERE "driverId"=$1 AND status=\'approved\' AND "isActive"=true AND "accountSource"=\'individual\' AND "instituteId" IS NULL FOR SHARE',[booking.assignedDriverId]))).rows[0];
  if(!driver)throw err('The assigned driver is not currently eligible for this booking.');
  const ids=Array.isArray(booking.childIds)&&booking.childIds.length?booking.childIds:[booking.childId];
  if(!ids.length||ids.length>20||ids.some(value=>typeof value!=='string'||!ID.test(value))||new Set(ids).size!==ids.length||(booking.childId&&!ids.includes(booking.childId))||Number(booking.quote?.childCount)!==ids.length)throw err('Booking children need review before payment.');
  const children=(await client.query(`SELECT "_id","activeBookingId","driverId" FROM asan_app.children WHERE "_id"=ANY($1::text[]) AND "parentId"=$2 AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL ORDER BY "_id" FOR UPDATE`,[[...ids].sort(),booking.parentId])).rows;
  if(children.length!==ids.length)throw err('Booking children need review before payment.');
  for(const child of children){
   if(!child.activeBookingId){if(child.driverId&&child.driverId!==booking.assignedDriverId)throw err('The child assignment needs review before payment.');continue;}
   if(child.activeBookingId!==booking.renewedFromBookingId)throw err('Another booking is already linked to this child.');
   const source=(await client.query('SELECT "parentId",status,"serviceEndsAt" FROM asan_app.bookings WHERE "_id"=$1',[child.activeBookingId])).rows[0];
   if(source?.parentId!==booking.parentId||!['active','expired'].includes(source.status)||!source.serviceEndsAt||+new Date(source.serviceEndsAt)>+now())throw err('The prior booking must end before renewal payment.');
  }
  const overlap=(await client.query(`SELECT "_id" FROM asan_app.bookings WHERE "parentId"=$1 AND "_id"<>$2 AND status IN('active','awaiting_payment') AND (status='awaiting_payment' OR "serviceEndsAt" IS NULL OR "serviceEndsAt">$3) AND ("childId"=ANY($4::text[]) OR "childIds" ?| $4::text[]) LIMIT 1`,[booking.parentId,booking._id,now(),ids])).rows;
  if(overlap.length)throw err('Another active checkout or service is already linked to this child.');
  return quoteAmount(booking);
 }
 function validAttempt(booking,payment,intent){
  return payment&&intent&&payment._id===intent.payment_id&&payment.bookingId===booking._id&&payment.parentId===booking.parentId&&(payment.provider==='razorpay'||(cf&&payment.provider==='cashfree'))&&payment.environment===environment&&intent.environment===environment&&intent.parent_id===booking.parentId&&payment.currency==='INR'&&intent.currency==='INR'&&paise(payment.amount)===Number(intent.amount_paise)&&hash(snapshot(booking))===intent.snapshot_hash&&intent.driver_id===booking.assignedDriverId;
 }
 function orderEvidence(result,intent){
  const order=result?.order;
  return result?.verified===true&&result.environment===environment&&order&&typeof order.id==='string'&&/^order_[A-Za-z0-9]+$/.test(order.id)&&order.currency==='INR'&&order.amount===Number(intent.amount_paise)&&order.receipt==='asan_'+intent.intent_id;
 }
 async function order(token,bookingId,capability){
  await charge(token);
  const reserved=await owned(token,bookingId,async(client,{actor,booking,payment,intent})=>{
   if(payment?.status==='PAID'){
    if(payment.provider==='cashfree'){if(!cf)throw hold();return cashfreePaid(client,payment,intent,await cf.find(client,'booking',intent));}
    return {paid:true};
   }
   const amount=await available(client,booking);
   if(payment){
    if(!validAttempt(booking,payment,intent)||amount!==Number(intent.amount_paise))throw hold();
    if(intent.state==='captured'&&payment.status!=='PAID')throw hold();
    if(intent.state!=='order_known'||!intent.provider_order_id||payment.orderId!==intent.provider_order_id||!PENDING.has(payment.status))throw hold();
    const ref=cf?await cf.find(client,'booking',intent):null;
    if((payment.provider==='cashfree')!==Boolean(ref))throw hold();
    if(ref&&environment==='production')requireCashfreeClient(capability);
    return {existing:true,cashfree:!!ref};
   }
   const date=now(),paymentId=id(),intentId=id(),receipt='asan_'+intentId;
   const chosen=cfDefault?'cashfree':'razorpay';
   let customer;
   if(chosen==='cashfree'&&environment==='production'){requireCashfreeClient(capability);const parent=(await client.query('SELECT "_id",phone FROM asan_app.parents WHERE "_id"=$1',[actor._id])).rows[0];customer=productionCheckoutCustomer(parent);}
   await client.query(`INSERT INTO asan_app.bookingpayments("_id","bookingId","parentId","orderId",provider,"idempotencyKey",attempt,amount,currency,environment,status,"quoteSnapshot","routeSnapshot","createdAt","updatedAt") VALUES($1,$2,$3,$4,$11,$5,1,$6,'INR',$7,'CREATING',$8::jsonb,$9::jsonb,$10,$10)`,[paymentId,bookingId,actor._id,'pending_'+intentId,intentId,String(amount/100),environment,JSON.stringify(booking.quote),JSON.stringify(booking.route),date,chosen]);
   const added=(await client.query(`INSERT INTO asan_app.booking_checkout_intents(booking_id,payment_id,intent_id,parent_id,driver_id,amount_paise,currency,environment,snapshot_hash,state,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,'INR',$7,$8,'creating',$9,$9) RETURNING *`,[bookingId,paymentId,intentId,actor._id,booking.assignedDriverId,amount,environment,hash(snapshot(booking)),date])).rows[0];
   return {intent:added,receipt,customer,cashfreeRef:chosen==='cashfree'?await cf.reserve(client,'booking',added):null};
  });
  if(reserved.paid)return {paid:true};
  if(reserved.existing){const result=await reconcile(token,bookingId,undefined,{chargeBudget:false});if(result.paid)return {paid:true};if(reserved.cashfree){if(result.checkout)return result.checkout;throw hold();}if(result.status==='PENDING')throw err('Your payment is still processing. Please check its status.');return owned(token,bookingId,async(client,{payment,intent,booking})=>{if(!validAttempt(booking,payment,intent)||intent.state!=='order_known')throw hold();await available(client,booking);if(!existingCheckoutMayBeOffered(booking,payment))throw hold();return {order_id:payment.orderId,amount:Number(intent.amount_paise),currency:'INR',keyId};});}
  const intent=reserved.intent;let result;
  try{
   if(reserved.cashfreeRef)result=await cf.create(reserved.cashfreeRef,environment==='production'?reserved.customer:{customerId:'asan_sandbox_'+intent.intent_id,customerPhone:'9999999999'});
   else{result=await provider('createOrder',{amount:Number(intent.amount_paise),currency:'INR',receipt:reserved.receipt,partial_payment:false});if(!orderEvidence(result,intent))throw hold();}
  }
  catch{await pool.query("UPDATE asan_app.booking_checkout_intents SET state='unknown',updated_at=$2 WHERE intent_id=$1 AND state='creating'",[intent.intent_id,now()]);throw hold();}
  // Save the provider receipt even if the requesting session expires after creation.
  // This is a server-owned compare-and-set; it does not activate a booking or authorize a user.
  const saved=await transaction(async client=>{
   await client.query('SELECT \"_id\" FROM asan_app.parents WHERE \"_id\"=$1 FOR UPDATE',[intent.parent_id]);
   const booking=(await client.query('SELECT status,"couponAppliedAt" FROM asan_app.bookings WHERE "_id"=$1 FOR UPDATE',[bookingId])).rows[0];
   if(!booking)throw hold();
   await client.query('SELECT \"_id\" FROM asan_app.bookingpayments WHERE \"_id\"=$1 FOR UPDATE',[intent.payment_id]);
   const current=(await client.query('SELECT * FROM asan_app.booking_checkout_intents WHERE booking_id=$1 FOR UPDATE',[bookingId])).rows[0];
   if(!current||current.intent_id!==intent.intent_id||current.state!=='creating')throw hold();
   if(reserved.cashfreeRef){
    const ref=await cf.find(client,'booking',current);
    if(!ref||ref.provider_order_id!==reserved.cashfreeRef.provider_order_id)throw hold();
    await cf.bindCreated(client,ref,result);
   }
   const status=closedCheckoutStatus(booking,null)||'ACTIVE';
   const updated=await client.query("UPDATE asan_app.bookingpayments SET \"orderId\"=$3,status=CASE WHEN status='CREATING' THEN $4 ELSE status END,\"updatedAt\"=$5 WHERE \"_id\"=$1 AND \"orderId\"=$2 AND status IN ('CREATING','CANCELLED','EXPIRED','TERMINATED') RETURNING \"_id\"",[intent.payment_id,'pending_'+intent.intent_id,result.order.id,status,now()]);
   if(updated.rows.length!==1)throw hold();
   await client.query("UPDATE asan_app.booking_checkout_intents SET provider_order_id=$2,state='order_known',updated_at=$3 WHERE intent_id=$1",[intent.intent_id,result.order.id,now()]);return result.order.id;
  });
  return owned(token,bookingId,async(client,{booking,payment,intent:current})=>{if(!validAttempt(booking,payment,current)||current.provider_order_id!==saved)throw hold();await available(client,booking);if(!existingCheckoutMayBeOffered(booking,payment))throw hold();if(reserved.cashfreeRef){const ref=await cf.find(client,'booking',current);if(!ref||ref.provider_cf_order_id!==result.order.cfOrderId||payment.provider!=='cashfree')throw hold();return responseCashfree(ref,result.paymentSessionId);}
   return {order_id:saved,amount:Number(current.amount_paise),currency:'INR',keyId};});
 }
 async function reconcile(token,bookingId,checkout,{chargeBudget=true}={}){
  if(chargeBudget)await charge(token);
  const base=await owned(token,bookingId,async(client,{booking,payment,intent})=>{
   if(!payment)throw err('Payment has not been started',404,'PAYMENT_NOT_STARTED');
   if(payment.status==='PAID'){
    if(payment.provider==='cashfree'){if(!cf)throw hold();const ref=await cf.find(client,'booking',intent);return {...await cashfreePaid(client,payment,intent,ref),payment,cashfreeRef:ref};}
    return {paid:true,status:'PAID',payment};
   }
   if(!checkout&&payment.provider==='coupon'&&payment.status==='WAIVED'&&Number(payment.amount)===0&&booking.couponAppliedAt&&!booking.paidAt&&!intent)return {waived:true};
   if(!validAttempt(booking,payment,intent)||payment.orderId!==intent.provider_order_id)throw hold();
   if(intent.state==='blocked'&&/^pay_[A-Za-z0-9]+$/.test(intent.provider_payment_id??''))throw err('A captured payment needs support review.',503,'CAPTURE_REVIEW_REQUIRED');
   if(intent.state!=='order_known'||(!PENDING.has(payment.status)&&!canInspectClosedCheckout(payment.status)))throw hold();
   const ref=cf?await cf.find(client,'booking',intent):null;
   if((payment.provider==='cashfree')!==Boolean(ref))throw hold();
   return {intent,payment,cashfreeRef:ref};
  });
  if(base.cashfreeRef)return reconcileCashfree(token,bookingId,base,checkout);
  if(base.waived)return {paid:false,status:'WAIVED'};
  if(checkout){
   if(base.paid&&(base.payment.provider!=='razorpay'||base.payment.environment!==environment||base.payment.currency!=='INR'))throw hold();
   const fields=['razorpay_payment_id','razorpay_order_id','razorpay_signature'];
   if(!fields.every(k=>typeof checkout[k]==='string'&&checkout[k].length&&checkout[k].length<=1024))throw err('Payment confirmation is incomplete.',400,'CHECKOUT_INCOMPLETE');
   if(checkout.razorpay_order_id!==base.payment.orderId||await provider('verifyCheckoutSignature',{orderId:checkout.razorpay_order_id,paymentId:checkout.razorpay_payment_id,signature:checkout.razorpay_signature})!==true)throw err('Payment signature did not match.',400,'CHECKOUT_SIGNATURE_INVALID');
  }
  if(base.paid){if(checkout&&checkout.razorpay_payment_id!==base.payment.paymentId)throw err('Payment ID did not match the captured payment.',400,'CAPTURE_REFERENCE_MISMATCH');return {paid:true,status:'PAID'};}
  const evidence=await provider('inspectOrder',{orderId:base.payment.orderId});
  if(!orderEvidence(evidence,base.intent)||evidence.order.id!==base.payment.orderId||!Array.isArray(evidence.payments)||evidence.payments.length>100)throw hold();
  const receipts=evidence.payments.filter(p=>p&&p.status==='captured'&&p.order_id===base.payment.orderId&&p.currency==='INR'&&p.amount===Number(base.intent.amount_paise)&&typeof p.id==='string'&&/^pay_[A-Za-z0-9]+$/.test(p.id));
  const receipt=evidence.order.status==='paid'&&receipts.length===1?receipts[0]:null;
  if(evidence.order.status==='paid'&&!receipt||receipts.length>1)throw hold();
  if(checkout&&receipt&&checkout.razorpay_payment_id!==receipt.id)throw err('Payment ID did not match the captured payment.',400,'CAPTURE_REFERENCE_MISMATCH');
  let result;
  try{result=await owned(token,bookingId,async(client,{actor,booking,payment,intent})=>{
   if(payment.status==='PAID')return {paid:true,status:'PAID'};
   if(!validAttempt(booking,payment,intent)||intent.intent_id!==base.intent.intent_id||intent.provider_order_id!==base.payment.orderId||intent.state!=='order_known'){
    if(receipt&&intent&&intent.intent_id===base.intent.intent_id)await client.query("UPDATE asan_app.booking_checkout_intents SET state='blocked',provider_payment_id=$2,updated_at=$3 WHERE intent_id=$1",[intent.intent_id,receipt.id,now()]);
    return {held:true};
   }
   if(!receipt){
    const closed=closedCheckoutStatus(booking,payment);
    if(closed)return {paid:false,status:closed};
    if(payment.status==='PENDING'||payment.status!==base.payment.status||+new Date(payment.updatedAt)!==+new Date(base.payment.updatedAt))return {paid:false,status:payment.status};
    const status=evidence.payments.some(p=>p?.status==='authorized')?'PENDING':evidence.payments.length&&evidence.payments.every(p=>p?.status==='failed')?'FAILED':'ACTIVE';
    const observedAt=now();await client.query('UPDATE asan_app.bookingpayments SET status=$2,"updatedAt"=$3 WHERE "_id"=$1',[payment._id,status,observedAt]);
    if(status==='PENDING'||status==='FAILED')await queueParentPaymentStatusNotice(client,{booking,payment,status,at:observedAt});
    return {paid:false,status};
   }
   if(booking.status!=='awaiting_payment'||booking.couponAppliedAt||booking.paidAt||!PENDING.has(payment.status)||!finalizeCaptured){await client.query("UPDATE asan_app.booking_checkout_intents SET state='blocked',provider_payment_id=$2,updated_at=$3 WHERE intent_id=$1",[intent.intent_id,receipt.id,now()]);return {held:true};}
   await available(client,booking,{capturedReceipt:true});
   const date=now();
   const updated=(await client.query("UPDATE asan_app.bookingpayments SET status='PAID',\"paymentId\"=$2,\"paidAt\"=$3,\"updatedAt\"=$3 WHERE \"_id\"=$1 RETURNING *",[payment._id,receipt.id,date])).rows[0];
   await finalizeCaptured(client,{booking,payment:updated,actor,receipt,captured:receipt,now:date});
   const activated=(await client.query('SELECT status,"paymentId","paidAt" FROM asan_app.bookings WHERE "_id"=$1',[bookingId])).rows[0];
   if(activated.status!=='active'||activated.paymentId!==payment._id||!activated.paidAt)throw err('Captured payment finalization did not complete.',503,'CAPTURE_FINALIZATION_INCOMPLETE');
   await client.query("UPDATE asan_app.booking_checkout_intents SET state='captured',provider_payment_id=$2,updated_at=$3 WHERE intent_id=$1",[intent.intent_id,receipt.id,date]);
   return {paid:true,status:'PAID'};
  });}catch(error){
   if(receipt&&error.status===409){await blockCapture(base.intent,receipt);throw err('A payment was captured but account or booking finalization needs support review.',503,'CAPTURE_REVIEW_REQUIRED');}
   throw error;
  }
  if(result.held)throw err('A payment was captured or its checkout changed, but this booking cannot be activated automatically. Support review is required.',503,'CAPTURE_REVIEW_REQUIRED');
  return result;
 }
 async function reconcileCashfree(token,bookingId,base,checkout){
  const ref=base.cashfreeRef;
  if(checkout&&(checkout.provider!=='cashfree'||checkout.order_id!==ref.provider_order_id))throw err('Payment confirmation does not belong to this checkout.',400,'CHECKOUT_REFERENCE_MISMATCH');
  if(base.paid)return {paid:true,status:'PAID'};
  const evidence=await cf.inspect(ref);
  const result=await owned(token,bookingId,async(client,{actor,booking,payment,intent})=>{
   if(payment?.status==='PAID')return cashfreePaid(client,payment,intent,await cf.find(client,'booking',intent));
   if(!validAttempt(booking,payment,intent)||payment.provider!=='cashfree'||intent.intent_id!==base.intent.intent_id||intent.provider_order_id!==ref.provider_order_id||payment.orderId!==ref.provider_order_id||intent.state!=='order_known')throw hold();
   const current=await cf.find(client,'booking',intent);
   if(!current||current.provider_cf_order_id!==ref.provider_cf_order_id)throw hold();
   if(evidence.readyForFulfilment!==true){
    const closed=closedCheckoutStatus(booking,payment);
    if(closed)return {paid:false,status:closed};
    if(evidence.hold||evidence.paid||payment.status==='PENDING'){
     await client.query('UPDATE asan_app.bookingpayments SET status=$2,"updatedAt"=$3 WHERE "_id"=$1',[payment._id,'PENDING',now()]);
     return {paid:false,status:'PENDING'};
    }
    if(!evidence.mayOfferExisting)return {paid:false,status:'PENDING'};
    await available(client,booking);
    const status=evidence.payments.length?'FAILED':'ACTIVE';
    await client.query('UPDATE asan_app.bookingpayments SET status=$2,"updatedAt"=$3 WHERE "_id"=$1',[payment._id,status,now()]);
    return {paid:false,status,checkout:responseCashfree(current,evidence.paymentSessionId)};
   }
   if(booking.status!=='awaiting_payment'||booking.couponAppliedAt||booking.paidAt||!PENDING.has(payment.status)||!finalizeCaptured)throw hold();
   await available(client,booking,{capturedReceipt:true});
   const receipt=await cf.claim(client,'booking',intent,current,evidence),date=now();
   const updated=(await client.query('UPDATE asan_app.bookingpayments SET status=\'PAID\',"paymentId"=$2,"paidAt"=$3,"updatedAt"=$3 WHERE "_id"=$1 RETURNING *',[payment._id,receipt.id,date])).rows[0];
   await finalizeCaptured(client,{booking,payment:updated,actor,receipt,captured:receipt,now:date});
   const activated=(await client.query('SELECT status,"paymentId","paidAt" FROM asan_app.bookings WHERE "_id"=$1',[bookingId])).rows[0];
   if(activated.status!=='active'||activated.paymentId!==payment._id||!activated.paidAt)throw hold();
   await client.query("UPDATE asan_app.booking_checkout_intents SET state='captured',provider_payment_id=$2,updated_at=$3 WHERE intent_id=$1",[intent.intent_id,receipt.id,date]);
   return {paid:true,status:'PAID'};
  });
  return result;
 }
 async function blockCapture(intent,receipt){return transaction(async client=>{
  await client.query('SELECT "_id" FROM asan_app.parents WHERE "_id"=$1 FOR UPDATE',[intent.parent_id]);
  await client.query('SELECT "_id" FROM asan_app.bookings WHERE "_id"=$1 FOR UPDATE',[intent.booking_id]);
  const payment=(await client.query('SELECT * FROM asan_app.bookingpayments WHERE "_id"=$1 FOR UPDATE',[intent.payment_id])).rows[0];
  const current=(await client.query('SELECT * FROM asan_app.booking_checkout_intents WHERE booking_id=$1 FOR UPDATE',[intent.booking_id])).rows[0];
  if(payment?.status==='PAID')return;
  if(!payment||!current||current.intent_id!==intent.intent_id||payment.orderId!==intent.provider_order_id||current.provider_order_id!==intent.provider_order_id)throw hold();
  await client.query("UPDATE asan_app.booking_checkout_intents SET state='blocked',provider_payment_id=$2,updated_at=$3 WHERE intent_id=$1",[intent.intent_id,receipt.id,now()]);
 });}
 const couponScope=actor=>hasLifetimeParentCoupon(actor);
 async function couponAccess(token){
  const actor=await authenticate(token,{kind:'parent'},pool);
  const allowed=couponScope(actor);
  return {allowed,lifetime:allowed,expiresAt:null};
 }
 async function coupon(token,bookingId,body){
  await charge(token);
  return owned(token,bookingId,async(client,{actor,booking,payment,intent})=>{
   if(!couponScope(actor)||typeof body?.code!=='string'||body.code.length>64||!validParentCoupon(actor,body.code,now()))
    throw err('Coupon is invalid or unavailable for this account.',403,'COUPON_NOT_ALLOWED');
   if(booking.couponAppliedAt&&['active','expired'].includes(booking.status)&&!booking.paidAt&&
      payment?.provider==='coupon'&&payment.status==='WAIVED'&&Number(payment.amount)===0&&!payment.paidAt&&!payment.paymentId&&!intent)
    return booking;
   // Never cancel or waive an existing checkout, even when an earlier attempt failed.
   if(payment||intent||booking.paymentId||booking.couponCode||Number(booking.waivedAmount??0)!==0)
    throw err('An existing payment must be resolved before using the coupon.',409,'COUPON_PAYMENT_EXISTS');
   const amount=await available(client,booking);
   if((await client.query('SELECT "_id" FROM asan_app.driverpayouts WHERE "bookingId"=$1 LIMIT 1',[bookingId])).rows.length)
    throw err('Existing payout history needs review.',409,'COUPON_PAYOUT_EXISTS');
   const date=now(),period=servicePeriod(booking,date),paymentId=id(),driver=(await (restrictedCheckoutLocks?
    client.query('SELECT "driverId","fcmTokens" FROM asan_app.lock_checkout_booking_driver($1,$2)',[bookingId,actor._id]):
    client.query('SELECT "driverId","fcmTokens" FROM asan_app.active_drivers WHERE "driverId"=$1 AND status=\'approved\' AND "accountSource"=\'individual\' AND "instituteId" IS NULL',[booking.assignedDriverId]))).rows[0];
   const parent=(await client.query('SELECT "_id","driverId","driverIds","fcmTokens" FROM asan_app.parents WHERE "_id"=$1',[actor._id])).rows[0];
   if(!parent||!driver)throw err('Booking account references need review.');
   await client.query(`INSERT INTO asan_app.bookingpayments("_id","bookingId","parentId","orderId",provider,"idempotencyKey",attempt,amount,currency,environment,status,"quoteSnapshot","routeSnapshot","createdAt","updatedAt")
    VALUES($1,$2,$3,$4,'coupon',$1,1,0,'INR',$5,'WAIVED',$6::jsonb,$7::jsonb,$8,$8)`,
    [paymentId,bookingId,actor._id,'coupon_'+paymentId,environment,JSON.stringify(booking.quote),JSON.stringify(booking.route),date]);
   // Keep the restricted waiver function's real application-time checks and
   // monetary fields intact. Correct only the service dates in the same transaction.
   const waived=(await client.query('SELECT * FROM asan_app.apply_parent_booking_waiver($1,$2,$3,$4,$5)',[bookingId,actor._id,body.code.trim(),date,monthEnd(date)])).rows[0];
   if(!waived)throw err('Booking changed. Please try again.');
   const updated=(await client.query(`UPDATE asan_app.bookings SET "serviceStartsAt"=$3,"serviceEndsAt"=$4 WHERE "_id"=$1 AND "parentId"=$2
    AND status='active' AND "couponAppliedAt"=$5 AND "paidAt" IS NULL RETURNING *`,[bookingId,actor._id,period.startsAt,period.endsAt,date])).rows[0];
   if(!updated)throw err('Booking service dates changed. Please try again.');
   const ids=Array.isArray(booking.childIds)&&booking.childIds.length?booking.childIds:[booking.childId];
   const linked=await client.query('UPDATE asan_app.children SET "driverId"=$1,"activeBookingId"=$2,"updatedAt"=$3 WHERE "_id"=ANY($4::text[]) AND "parentId"=$5 RETURNING "_id"',[driver.driverId,bookingId,date,ids,parent._id]);
   if(linked.rows.length!==ids.length)throw err('Booking children need review.');
   const driverIds=[...new Set([...(Array.isArray(parent.driverIds)?parent.driverIds:[]),parent.driverId,driver.driverId]
     .filter(v=>typeof v==='string'&&v.trim()).map(v=>v.trim().toUpperCase()))];
   await client.query('UPDATE asan_app.parents SET "driverId"=coalesce(nullif("driverId",\'\'),$1),"driverIds"=$2::jsonb,"updatedAt"=$3 WHERE "_id"=$4',[driver.driverId,JSON.stringify(driverIds),date,parent._id]);
   await queueBookingNotice(client,{booking,kind:'parent',recipient:parent._id,now:date,availableTokens:parent.fcmTokens,waived:true});
   await queueBookingNotice(client,{booking,kind:'driver',recipient:driver.driverId,now:date,availableTokens:driver.fcmTokens,waived:true});
   return updated;
  });
 }
 const status=async(token,bookingId)=>{const result=await reconcile(token,bookingId);if(environment==='production'&&result.checkout){const {checkout,...safe}=result;return safe;}return result;};
 const verify=(token,bookingId,checkout)=>{if(!checkout)throw err('Payment confirmation is incomplete.',400,'CHECKOUT_INCOMPLETE');return reconcile(token,bookingId,checkout);};
 async function detail(token,bookingId){return owned(token,bookingId,async(client,{booking,payment})=>{
  // This is an owned booking read; disclose only the assigned driver's display
  // identity, never phone, coordinates, email, documents or arbitrary lookups.
  const driver=booking.assignedDriverId?(await client.query(`SELECT "driverId",name FROM asan_app.drivers
   WHERE "driverId"=$1 AND "accountSource"='individual' AND "instituteId" IS NULL AND "deletedAt" IS NULL LIMIT 1`,[booking.assignedDriverId])).rows[0]??null:null;

  const locationChanges=(await client.query('SELECT "locationType","oldDistanceKm","newDistanceKm","addedDistanceKm","remainingServiceDays","extraDistanceDailyCharge","distanceChargeDue","platformFeeDue","amountDue","newMonthlyPrice","paymentId","paidAt","appliedAt","proposedAddress" FROM asan_app.childlocationchangerequests WHERE "bookingId"=$1 AND "parentId"=$2 AND status=\'completed\' ORDER BY "appliedAt" ASC',[bookingId,booking.parentId])).rows;
  const first=locationChanges[0],distance=Number(payment?.routeSnapshot?.distanceKm??first?.oldDistanceKm??booking.route?.distanceKm??0);
  const quote=payment?.quoteSnapshot||(first&&Number(booking.quote?.totalMonthly)!==Number(payment?.amount)?quoteForDistance(distance,booking.quote?.vehicleType||'AUTO',booking.quote?.childCount||1,booking.quote?.workingDays||26,booking.quote?.pricingVersion||'legacy'):booking.quote);
  return {booking,driver:driver?{driverId:driver.driverId,name:driver.name}:null,payment:bookingPaymentDetailView(booking,payment,{hideUnpaidReceipt:true}),monthlyRide:{distanceKm:distance,quote,amountPaid:payment?.status==='PAID'&&payment.paidAt?Number(payment.amount):0,paidAt:payment?.status==='PAID'?payment.paidAt||null:null,paymentId:payment?.status==='PAID'&&payment.paidAt?payment.paymentId||'':''},locationPayments:locationChanges.filter(c=>c.paymentId&&c.paidAt&&Number(c.amountDue)>0)};
 });}
 return Object.freeze({order,status,verify,detail,couponAccess,coupon});
}

export function createBookingCheckoutRouter(pool,options={}){
 const service=createBookingCheckout(pool,options),router=express.Router();
 const token=req=>{const value=req.headers.authorization;if(typeof value!=='string'||!value.startsWith('Bearer ')||value.length>8200)throw err('Please sign in again.',401,'SESSION_INVALID');return value.slice(7);};
 const handler=method=>async(req,res)=>{res.set('Cache-Control','private, no-store');try{return res.json({success:true,data:await service[method](token(req),req.params.id,req.body)});}catch(error){const status=Number.isInteger(error.status)&&error.status>=400&&error.status<600?error.status:503;return res.status(status).json({success:false,message:status<500?error.message:status===503&&error.code?.startsWith('CHECKOUT')||error.code==='CAPTURE_REVIEW_REQUIRED'?error.message:'Unable to check payment right now. Please try again later.',code:error.code||'CHECKOUT_UNAVAILABLE'});}};
 router.get('/coupon-access',handler('couponAccess'));router.post('/:id/coupon',handler('coupon'));router.get('/:id/status',handler('status'));router.post('/:id/verify',handler('verify'));router.post('/:id/order',handler('order'));router.get('/:id',handler('detail'));
 Object.defineProperty(router,'checkoutService',{value:service});return router;
}

