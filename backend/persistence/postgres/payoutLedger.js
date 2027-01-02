import {queueCaptainNotice} from './captainNotices.js';
import {createHash} from 'node:crypto';
import express from 'express';

const fail=(message,status=409,code='PAYOUT_REVIEW_REQUIRED')=>Object.assign(new Error(message),{status,code});
const id=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const installments=['mid_service','service_complete'];
export function payoutPaise(value){
 if(typeof value!=='string'&&typeof value!=='number')throw fail('Use an exact INR amount.',400,'PAYOUT_AMOUNT_INVALID');
 const text=String(value);if(!/^(0|[1-9]\d{0,11})(\.\d{1,2})?$/.test(text))throw fail('Use an exact INR amount with at most two decimal places.',400,'PAYOUT_AMOUNT_INVALID');
 const [whole,fraction='']=text.split('.'),result=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
 if(result>BigInt(Number.MAX_SAFE_INTEGER))throw fail('Amount is too large.',400,'PAYOUT_AMOUNT_INVALID');
 return Number(result);
}
const rupees=paise=>String(Math.floor(paise/100))+'.'+String(paise%100).padStart(2,'0');
const bearer=req=>{const match=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')??'');if(!match||match[1].length>8192)throw fail('Sign in again.',401,'SESSION_INVALID');return match[1];};
const dto=row=>({_id:row._id,id:row._id,invoiceId:row.invoiceId??null,bookingId:row.bookingId??null,driverId:row.driverId,installment:row.installment,amount:Number(row.amount),amountPaise:payoutPaise(row.amount),status:row.status,paidAt:row.paidAt??null,proofAvailable:Boolean(row.proof),createdAt:row.createdAt??null,updatedAt:row.updatedAt??null,payoutType:'service',sourceStatus:row.sourceHash?'attested_snapshot':'needs_review',collectionProvider:row.collectionProvider??null,collectionSettlementStatus:row.collectionSettlementStatus??null});

/** SQL-only manual ledger: never remits money, contacts a provider or starts a worker.
 * resolveProof must read an immutable, privately owned SQL upload receipt on the
 * supplied transaction client; it must not accept a caller's raw storage URL. */
export function createPostgresPayoutLedger(pool,{sessions,clock=Date.now,resolveProof,paymentEnvironment='production',restrictedPayoutWrites=false,restrictedCheckoutLocks=false,allowCashfreeSandbox=false,allowCashfreeLive=false}={}){
 if(!pool?.query||!pool?.connect||!sessions?.verifyAccess)throw TypeError('An owned SQL pool and strict SQL sessions are required');
 if(!['production','sandbox'].includes(paymentEnvironment)||allowCashfreeSandbox&&(paymentEnvironment!=='sandbox'||restrictedCheckoutLocks)||allowCashfreeLive&&(paymentEnvironment!=='production'||!restrictedCheckoutLocks||!restrictedPayoutWrites||allowCashfreeSandbox))throw TypeError('Explicit payment environment required');
 const router=express.Router();
 const date=()=>{const d=new Date(clock());if(!Number.isFinite(+d))throw TypeError('Invalid clock');return d;};
 async function tx(work){const c=await pool.connect();try{await c.query('BEGIN');const value=await work(c);await c.query('COMMIT');return value;}catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}}
 async function admin(token,c=pool,write=false){const actor=await sessions.verifyAccess(token,{kind:'admin'},c);if(write&&actor.role!=='superadmin')throw fail('Super Admin access required.',403,'PAYOUT_SUPERADMIN_REQUIRED');return actor;}
 async function bookingSource(c,bookingId,{lock=true}={}){
  if(!id(bookingId))throw fail('Payout booking link needs review.');
  // Parent -> booking -> payment -> payout matches checkout/cancel/renewal.
  // Preflight is only a lock selector; recheck its owner under the booking lock.
  const preflight=(await c.query('SELECT "parentId" FROM asan_app.bookings WHERE "_id"=$1',[bookingId])).rows[0];
  if(!preflight||!id(preflight.parentId))throw fail('The booking owner needs review.');
  const parent=(await c.query('SELECT "_id","accountSource","instituteId" FROM asan_app.parents WHERE "_id"=$1'+(lock?' FOR SHARE':''),[preflight.parentId])).rows[0];
  const b=(await c.query('SELECT * FROM asan_app.bookings WHERE "_id"=$1'+(lock?' FOR UPDATE':''),[bookingId])).rows[0];
  if(!b||b.parentId!==preflight.parentId)throw fail('The booking owner changed during reconciliation.');
  if(!b||!['active','expired'].includes(b.status)||!id(b.paymentId)||b.couponAppliedAt||b.couponCode)throw fail('This booking has no confirmed payable source.');
  const p=(await c.query('SELECT * FROM asan_app.bookingpayments WHERE "_id"=$1'+(lock?' FOR SHARE':''),[b.paymentId])).rows[0];
  if(!p||p.bookingId!==b._id||p.parentId!==b.parentId||p.status!=='PAID'||!(p.provider==='razorpay'||p.provider==='cashfree'&&(allowCashfreeSandbox===true&&p.environment==='sandbox'||allowCashfreeLive===true&&p.environment==='production'))||p.environment!==paymentEnvironment||p.currency!=='INR'||!p.paymentId||!p.orderId||!p.paidAt)throw fail('Captured booking payment must be reconciled before payout.');
  if(p.provider==='cashfree'){
   const prefix=allowCashfreeLive?'cashfree_live_':'cashfree_sandbox_';
   const claim=(await c.query(`SELECT c.intent_id FROM asan_app.${prefix}capture_claims c JOIN asan_app.${prefix}checkout_refs r ON r.intent_id=c.intent_id JOIN asan_app.booking_checkout_intents i ON i.intent_id=r.booking_intent_id WHERE i.booking_id=$1 AND i.payment_id=$2 AND c.provider_order_id=$3 AND c.provider_payment_id=$4 AND c.amount_paise=$5 AND i.environment=$6 AND r.environment=$6`,[b._id,p._id,p.orderId,p.paymentId,payoutPaise(p.amount),paymentEnvironment])).rows[0];
   if(!claim)throw fail('Cashfree capture requires verified ownership before payout.');
  }
  const amount=payoutPaise(b.quote?.distanceCharge),total=payoutPaise(b.quote?.totalMonthly);
  if(amount<=0||total<amount||payoutPaise(p.amount)!==total||payoutPaise(p.quoteSnapshot?.distanceCharge)!==amount||payoutPaise(p.quoteSnapshot?.totalMonthly)!==total)throw fail('Payment amount or locked fare snapshot needs review.');
  if(typeof b.assignedDriverId!=='string'||!/^[A-Z0-9][A-Z0-9-]{2,49}$/.test(b.assignedDriverId))throw fail('The booking driver link needs review.');
  const drivers=(await (lock&&restrictedCheckoutLocks?c.query('SELECT "_id","driverId","accountSource","instituteId" FROM asan_app.lock_checkout_booking_driver($1,$2)',[b._id,b.parentId]):c.query('SELECT "_id","driverId","accountSource","instituteId" FROM asan_app.drivers WHERE "driverId"=$1'+(lock?' FOR SHARE':''),[b.assignedDriverId]))).rows;

  if(drivers.length!==1||!parent||parent.accountSource!=='individual'||parent.instituteId||drivers[0].accountSource!=='individual'||drivers[0].instituteId)throw fail('Regular booking source ownership is ambiguous.');
  const first=Math.floor((amount+1)/2),parts=[first,amount-first];
  const sourceHash=hash(['booking-payout-v1',b._id,b.parentId,b.assignedDriverId,drivers[0]._id,p._id,p.orderId,p.paymentId,p.provider,p.environment,p.currency,amount,total]);
  return {bookingId:b._id,driverId:b.assignedDriverId,sourceHash,parts};
 }
 async function ensureBookingPayouts(client,bookingId){
  if(!client?.query)throw TypeError('A caller-owned payment transaction is required');
  const source=await bookingSource(client,bookingId);
  // Production locks through a dedicated routine with no payout UPDATE grant.
  const rows=restrictedPayoutWrites
    ? (await client.query('SELECT * FROM asan_app.lock_booking_payout_installments($1)',[bookingId])).rows
    : (await client.query('SELECT * FROM asan_app.driverpayouts WHERE "bookingId"=$1 ORDER BY installment FOR UPDATE',[bookingId])).rows;
  if(rows.length){
   if(rows.length!==2||rows.some(r=>r.invoiceId||r.driverId!==source.driverId||r.sourceHash!==source.sourceHash||payoutPaise(r.amount)!==source.parts[installments.indexOf(r.installment)]))throw fail('Existing payout history needs explicit source reconciliation.');
   return {created:0,ids:rows.map(r=>r._id),sourceHash:source.sourceHash};
  }
  const ids=installments.map(installment=>hash(['booking-payout-id',bookingId,installment]).slice(0,24));
  // One SQL statement makes the pair atomic even before the owner's commit.
  await client.query('INSERT INTO asan_app.driverpayouts("_id","bookingId","invoiceId","driverId",installment,amount,"sourceHash","createdAt","updatedAt") VALUES($1,$3,NULL,$4,\'mid_service\',$5,$7,$8,$8),($2,$3,NULL,$4,\'service_complete\',$6,$7,$8,$8)',[ids[0],ids[1],bookingId,source.driverId,rupees(source.parts[0]),rupees(source.parts[1]),source.sourceHash,date()]);
  return {created:2,ids,sourceHash:source.sourceHash};
 }
 function page(options={}){const limit=options.limit===undefined?50:Number(options.limit),before=options.before;if(!Number.isInteger(limit)||limit<1||limit>100||before!==undefined&&!id(before))throw fail('Use a limit from 1 to 100 and a valid cursor.',400,'PAYOUT_PAGE_INVALID');return {limit,before};}
 async function list(where,values,options){const {limit,before}=page(options);if(before){values.push(before);where.push('"_id"<$'+values.length);}values.push(limit+1);const rows=(await pool.query('SELECT * FROM asan_app.driverpayouts'+(where.length?' WHERE '+where.join(' AND '):'')+' ORDER BY "_id" DESC LIMIT $'+values.length,values)).rows;const more=rows.length>limit,visible=rows.slice(0,limit);
  if(allowCashfreeLive&&visible.length){
   const evidence=(await pool.query(`SELECT dp."_id",pay.provider AS "collectionProvider",
    CASE WHEN pay.provider='razorpay' THEN 'legacy_review'
     WHEN pay.provider='cashfree' AND EXISTS(
      SELECT 1 FROM asan_app.cashfree_live_settlement_attestations a
      JOIN asan_app.cashfree_live_capture_claims cap ON cap.intent_id=a.intent_id
      WHERE a.intent_id=i.intent_id AND a.provider_order_id=pay."orderId" AND a.provider_payment_id=pay."paymentId"
      AND a.amount_paise=i.amount_paise AND a.status='settled' AND a.settled_at>=cap.captured_at AND a.settled_at<=CURRENT_TIMESTAMP
      AND a.net_amount_paise>=CASE WHEN (b.quote->>'distanceCharge') ~ '^[0-9]+([.][0-9]{1,2})?$'
      THEN (b.quote->>'distanceCharge')::numeric*100 ELSE NULL END
     ) THEN 'settled' ELSE 'awaiting_settlement' END AS "collectionSettlementStatus"
    FROM asan_app.driverpayouts dp JOIN asan_app.bookings b ON b."_id"=dp."bookingId" AND dp."driverId"=b."assignedDriverId"
    JOIN asan_app.bookingpayments pay ON pay."_id"=b."paymentId" AND pay."bookingId"=b."_id" AND pay."parentId"=b."parentId"
    JOIN asan_app.booking_checkout_intents i ON i.booking_id=b."_id" AND i.parent_id=b."parentId" AND i.payment_id=pay."_id"
      AND i.state='captured' AND i.driver_id=dp."driverId" AND i.provider_order_id=pay."orderId" AND i.provider_payment_id=pay."paymentId"
      AND i.amount_paise=pay.amount*100 AND i.environment=pay.environment AND i.currency=pay.currency
    WHERE dp."_id"=ANY($1::text[]) AND pay.status='PAID' AND pay."paidAt" IS NOT NULL AND pay.environment='production' AND pay.currency='INR'
    AND (pay.provider='razorpay' OR(pay.provider='cashfree' AND EXISTS(
     SELECT 1 FROM asan_app.cashfree_live_checkout_refs cf JOIN asan_app.cashfree_live_capture_claims cap ON cap.intent_id=cf.intent_id
     WHERE cf.booking_intent_id=i.intent_id AND cf.environment='production' AND cap.provider_order_id=pay."orderId"
     AND cap.provider_payment_id=pay."paymentId" AND cap.amount_paise=i.amount_paise)))`,[visible.map(r=>r._id)])).rows;
   const byId=new Map(evidence.map(r=>[r._id,r]));for(const r of visible){const proof=byId.get(r._id);if(proof){r.collectionProvider=proof.collectionProvider;r.collectionSettlementStatus=proof.collectionSettlementStatus;}}
  }
  const data=visible.map(dto);return {success:true,count:data.length,data,nextCursor:more?data.at(-1)._id:null,locationAdjustments:[],locationAdjustmentsHeld:true};}
 async function listAdmin(token,options){await admin(token);return list([],[],options);}
 async function listDriver(token,options){const actor=await sessions.verifyAccess(token,{kind:'driver'});if(!actor.driverId)throw fail('Driver account is unavailable.',403);return list(['"driverId"=$1'],[actor.driverId],options);}
 async function recordPaid(token,payoutId,body={}){
  if(!id(payoutId))throw fail('Invalid payout ID.',400,'PAYOUT_ID_INVALID');
  const amount=payoutPaise(body.amount);
  if(amount<1)throw fail('Zero-value installments are not manual payments.',409);
  if(typeof body.idempotencyKey!=='string'||!/^[a-zA-Z0-9_-]{16,128}$/.test(body.idempotencyKey)||typeof body.receiptId!=='string'||!id(body.receiptId))throw fail('A private proof receipt and idempotency key are required.',400,'PAYOUT_PROOF_INVALID');
  await admin(token,pool,true);
  if(restrictedPayoutWrites)throw fail('Manual payout recording is not enabled on this release.',503,'POSTGRES_PAYOUT_MANUAL_HOLD');
  return tx(async c=>{
   const actor=await admin(token,c,true);
   const initial=(await c.query('SELECT * FROM asan_app.driverpayouts WHERE "_id"=$1',[payoutId])).rows[0];if(!initial)throw fail('Payout not found.',404,'PAYOUT_NOT_FOUND');
   if(!initial.bookingId||initial.invoiceId||!initial.sourceHash)throw fail('Imported or invoice payout history needs explicit source reconciliation.');
   // Lock the source before its payouts, matching activation and seed order.
   const source=await bookingSource(c,initial.bookingId);
   const row=(await c.query('SELECT * FROM asan_app.driverpayouts WHERE "_id"=$1 FOR UPDATE',[payoutId])).rows[0];
   if(!row||row.bookingId!==source.bookingId||row.invoiceId||row.sourceHash!==source.sourceHash||row.driverId!==source.driverId||payoutPaise(row.amount)!==source.parts[installments.indexOf(row.installment)]||amount!==payoutPaise(row.amount))throw fail('Payout source or exact amount changed. Refresh and review.');
   const recordingKey=hash([actor.id,'manual-payout',body.idempotencyKey]);
   if(row.status==='Paid'){
    if(row.recordingKey===recordingKey&&row.markedPaidBy===actor.id&&row.proof?.receiptId===body.receiptId)return {success:true,idempotent:true,data:dto(row)};
    throw fail('This installment has already been recorded as paid.');
   }
   if(row.status!=='Pending')throw fail('Payout status needs review.');
   if(typeof resolveProof!=='function')throw fail('Private payout proof upload and receipt validation are not configured.',503,'POSTGRES_PAYOUT_PROOF_HOLD');
   const proof=await resolveProof({receiptId:body.receiptId,payoutId,adminId:actor.id,client:c});
   if(!proof||proof.verified!==true||proof.receiptId!==body.receiptId||proof.payoutId!==payoutId||proof.adminId!==actor.id||typeof proof.publicId!=='string'||!proof.publicId||proof.publicId.length>2048||!/^image\/(jpeg|png|webp)$/.test(proof.contentType??'')||!/^[a-f0-9]{64}$/.test(proof.sha256??''))throw fail('Private payment proof ownership is unverified.',409,'PAYOUT_PROOF_INVALID');
   if((await c.query('SELECT 1 FROM asan_app.driverpayouts WHERE "recordingKey"=$1 AND "_id"<>$2',[recordingKey,payoutId])).rows.length)throw fail('This recording key belongs to another installment.');
   const saved=(await c.query('UPDATE asan_app.driverpayouts SET status=\'Paid\',"paidAt"=$2,"updatedAt"=$2,proof=$3::jsonb,"markedPaidBy"=$4,"recordingKey"=$5 WHERE "_id"=$1 AND status=\'Pending\' RETURNING *',[payoutId,date(),JSON.stringify({receiptId:proof.receiptId,publicId:proof.publicId,contentType:proof.contentType,sha256:proof.sha256}),actor.id,recordingKey])).rows[0];
   if(!saved)throw fail('Payout changed before recording.');
   await c.query('INSERT INTO asan_app.adminlogs("_id","adminId",action,message,metadata,"createdAt","updatedAt") VALUES($1,$2,\'DRIVER_PAYOUT_RECORDED\',\'Manual driver installment recorded; no funds transferred\',$3::jsonb,$4,$4)',[hash(['payout-log',payoutId,recordingKey]).slice(0,24),actor.id,JSON.stringify({payoutId,amountPaise:amount,bookingId:source.bookingId,driverId:source.driverId}),date()]);
   await queueCaptainNotice(c,{driverRef:saved.driverId,key:"CAPTAIN_PAYOUT_PROCESSED",sourceId:payoutId,at:date()});
   return {success:true,message:'Driver installment recorded as paid. No funds were transferred.',data:dto(saved)};
  });
 }
 const run=work=>async(req,res)=>{res.set('Cache-Control','private, no-store');try{res.json(await work(req));}catch(error){const status=[400,401,403,404,409,503].includes(error.status)?error.status:503;res.status(status).json({success:false,code:status===503?error.code??'PAYOUT_SERVICE_UNAVAILABLE':error.code??'PAYOUT_REVIEW_REQUIRED',message:status===503&&error.code!=='POSTGRES_PAYOUT_PROOF_HOLD'?'Payout ledger temporarily unavailable.':error.message});}};
 router.get('/admin/driver-payouts',run(req=>listAdmin(bearer(req),req.query)));
 router.get('/driver/payouts',run(req=>listDriver(bearer(req),req.query)));
 router.put('/admin/driver-payouts/:id/paid',run(req=>recordPaid(bearer(req),req.params.id,req.body)));
 const held=()=>{throw fail('Private proof streaming requires a reviewed storage adapter.',503,'POSTGRES_PAYOUT_PROOF_HOLD');};
 router.get('/driver/payouts/:id/proof',run(async req=>{await sessions.verifyAccess(bearer(req),{kind:'driver'});return held();}));
 return Object.freeze({router,ensureBookingPayouts,listAdmin,listDriver,recordPaid});
}
