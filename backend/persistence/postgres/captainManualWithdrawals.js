import express from 'express';
import {randomUUID,createHash} from 'node:crypto';
import {payoutPaise} from './payoutLedger.js';
const fail=(message,status=409)=>Object.assign(Error(message),{status});
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const integer=v=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<0)throw fail('Payment record requires review.');return n;};
const sum=(rows,field)=>integer(rows.reduce((n,r)=>n+BigInt(integer(r[field])),0n));
const hash=array=>createHash('sha256').update(JSON.stringify(array)).digest('hex');
const dto=r=>({id:r.id,amountPaise:integer(r.amount_paise),status:r.status,createdAt:r.created_at,updatedAt:r.updated_at,bankReference:r.bank_reference??null,driverRef:r.driver_ref,claimedByMe:r.claimed_by_me===true});
// Existing captured obligations only. Claim requires human verification of bank settlement,
// actual service and beneficiary. No gateway, fund access, payment or bank details collected.
const sourceSql=`SELECT p."_id" payout_id,p."sourceHash" source_hash,p.installment,p.status,p.amount,
 d."_id" driver_id,d."driverId" driver_ref,b."_id" booking_id,b."parentId" parent_id,b.quote,
 b."serviceStartsAt" starts_at,b."serviceEndsAt" ends_at,
 pay."_id" payment_id,pay."orderId" order_ref,pay."paymentId" receipt_ref,pay.amount paid_amount,pay."quoteSnapshot" paid_quote,pay.provider,pay.environment,pay.currency
 FROM asan_app.driverpayouts p JOIN asan_app.drivers d ON d."driverId"=p."driverId"
 JOIN asan_app.bookings b ON b."_id"=p."bookingId" AND b."assignedDriverId"=p."driverId"
 JOIN asan_app.parents a ON a."_id"=b."parentId"
 JOIN asan_app.bookingpayments pay ON pay."_id"=b."paymentId" AND pay."bookingId"=b."_id" AND pay."parentId"=a."_id"
 JOIN asan_app.booking_checkout_intents i ON i.booking_id=b."_id" AND i.payment_id=pay."_id" AND i.parent_id=a."_id" AND i.driver_id=d."driverId"
 AND i.provider_order_id=pay."orderId" AND i.provider_payment_id=pay."paymentId" AND i.amount_paise=pay.amount*100 AND i.currency=pay.currency AND i.environment=pay.environment AND i.state='captured'
 WHERE d."_id"=$1 AND p.status='Pending' AND p."invoiceId" IS NULL AND b.status IN ('active','expired')
 AND d."accountSource"='individual' AND d."instituteId" IS NULL AND d.status='approved' AND d."isActive"=true AND d."deletedAt" IS NULL AND a."accountSource"='individual' AND a."instituteId" IS NULL AND a."isActive"=true AND a."deletedAt" IS NULL
 AND b."couponAppliedAt" IS NULL AND COALESCE(b."couponCode",'')='' AND COALESCE(b."waivedAmount",0)=0
 AND pay.status='PAID' AND pay.provider='razorpay' AND pay.environment=$2 AND pay.currency='INR' AND pay."paidAt" IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM asan_app.bookingpayments z WHERE z."bookingId"=b."_id" AND z.status IN ('REFUNDING','REFUNDED','REFUND_FAILED'))
 ORDER BY p."_id"`;
// Both queries are server-owned constants. Cashfree is never available for
// withdrawal until a separate bank-settlement attestation exactly binds the
// capture; the runtime cannot write or forge settlement attestations.
const cfCaptured=`pay.provider='cashfree' AND EXISTS(
 SELECT 1 FROM asan_app.cashfree_live_checkout_refs cf JOIN asan_app.cashfree_live_capture_claims cap ON cap.intent_id=cf.intent_id
 WHERE cf.booking_intent_id=i.intent_id AND cf.environment='production' AND cap.provider_order_id=pay."orderId"
 AND cap.provider_payment_id=pay."paymentId" AND cap.amount_paise=i.amount_paise)`;
const cfCleared=`EXISTS(
 SELECT 1 FROM asan_app.cashfree_live_settlement_attestations a
 JOIN asan_app.cashfree_live_capture_claims cap ON cap.intent_id=a.intent_id
 WHERE a.intent_id=i.intent_id AND a.provider_order_id=pay."orderId" AND a.provider_payment_id=pay."paymentId"
 AND a.amount_paise=i.amount_paise AND a.status='settled' AND a.settled_at>=cap.captured_at AND a.settled_at<=CURRENT_TIMESTAMP
 AND a.net_amount_paise>=CASE WHEN (b.quote->>'distanceCharge') ~ '^[0-9]+([.][0-9]{1,2})?$'
 THEN (b.quote->>'distanceCharge')::numeric*100 ELSE NULL END)`;
const withCashfreeSql=sourceSql.replace("pay.provider='razorpay'",()=>`(pay.provider='razorpay' OR (${cfCaptured} AND ${cfCleared}))`);
const pendingCashfreeSql=sourceSql.replace("pay.provider='razorpay'",()=>`(${cfCaptured} AND NOT ${cfCleared})`);
function validated(row,now){
 try{
  const distance=payoutPaise(row.quote?.distanceCharge),total=payoutPaise(row.quote?.totalMonthly),amount=payoutPaise(row.amount),half=Math.floor((distance+1)/2);
  if(!distance||total<distance||payoutPaise(row.paid_amount)!==total||payoutPaise(row.paid_quote?.distanceCharge)!==distance||payoutPaise(row.paid_quote?.totalMonthly)!==total||
    amount!==(row.installment==='mid_service'?half:row.installment==='service_complete'?distance-half:-1))return null;
  const expected=hash(['booking-payout-v1',row.booking_id,row.parent_id,row.driver_ref,row.driver_id,row.payment_id,row.order_ref,row.receipt_ref,row.provider,row.environment,row.currency,distance,total]);
  const start=+new Date(row.starts_at),end=+new Date(row.ends_at);
  if(!row.starts_at||!row.ends_at||!(end>start)||expected!==row.source_hash||now<(row.installment==='mid_service'?Math.floor((start+end)/2):end))return null;
  return {...row,amountPaise:amount};
 } catch{return null;}
}
export function createCaptainManualWithdrawals(pool,{sessions,enabled=false,readOnly=false,productionReady=false,paymentEnvironment='sandbox',allowCashfreeLive=false,clock=Date.now,onDone=async()=>{}}={}){
 if(!sessions?.verifyAccess||!pool?.connect||!['sandbox','production'].includes(paymentEnvironment))throw TypeError('Explicit SQL session and payment mode required');
 // Never enable alongside a legacy manual payout writer or an automatic provider.
 if(allowCashfreeLive&&(paymentEnvironment!=='production'||productionReady!==true))throw TypeError('Cashfree wallet requires verified production schema and bank evidence');
 if((enabled||readOnly)&&paymentEnvironment==='production'&&productionReady!==true)throw TypeError('Manual wallet requires explicit production database verification');
 const active=()=>{if(!enabled)throw fail('Manual withdrawals are not available yet.',503);};
 const now=()=>new Date(clock());
 async function tx(work){const c=await pool.connect();try{await c.query('BEGIN');const r=await work(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
 async function driver(token,c){const a=await sessions.verifyAccess(token,{kind:'driver'},c);if(!a?._id||!a.driverId||a.status!=='approved'||a.isActive===false||a.deletedAt||a.accountSource!=='individual'||a.instituteId)throw fail('Withdrawal requests are not available for this account.',403);return a;}
 async function admin(token,c){const a=await sessions.verifyAccess(token,{kind:'admin'},c);if(a?.role!=='superadmin'||!a.id)throw fail('Super Admin access required.',403);return a;}
 async function lock(c,id){if(paymentEnvironment==='production'){const {rows:[r]}=await c.query('SELECT asan_app.lock_captain_manual_wallet($1) AS locked',[id]);if(r?.locked!==true)throw fail('Wallet lock unavailable.',503);return;}await c.query('INSERT INTO asan_app.captain_manual_wallet_locks(driver_id) VALUES($1) ON CONFLICT DO NOTHING',[id]);await c.query('SELECT driver_id FROM asan_app.captain_manual_wallet_locks WHERE driver_id=$1 FOR UPDATE',[id]);}
 async function rows(c,id,lockSources=false){
  const source=(await c.query((allowCashfreeLive?withCashfreeSql:sourceSql)+(lockSources&&paymentEnvironment==='production'?' FOR SHARE OF b,pay,i':''),[id,paymentEnvironment])).rows.map(x=>validated(x,clock())).filter(Boolean);
  const used=(await c.query(`SELECT a.payout_id,a.source_hash,w.status,a.amount_paise FROM asan_app.captain_manual_allocations a JOIN asan_app.captain_manual_withdrawals w ON w.id=a.request_id WHERE w.driver_id=$1 AND w.status IN ('requested','processing','done')`,[id])).rows;
  const byId=new Map(source.map(x=>[x.payout_id,x]));let review=byId.size!==source.length;
  for(const u of used){const s=byId.get(u.payout_id);if(!s||u.source_hash!==s.source_hash){review=true;continue;}s.used=(s.used||0)+integer(u.amount_paise);if(s.used>s.amountPaise)review=true;}
  return {source:source.map(s=>({...s,available:Math.max(0,s.amountPaise-(s.used||0))})),review};
 }
 async function summary(token){return tx(async c=>{const a=await driver(token,c);if(!enabled&&!readOnly)return {enabled:false};if(enabled)await lock(c,a._id);
  const {source,review}=await rows(c,a._id);
  const totals=(await c.query(`SELECT COALESCE(sum(amount_paise) FILTER(WHERE status='done'),0) done,COALESCE(sum(amount_paise) FILTER(WHERE status IN ('requested','processing')),0) processing FROM asan_app.captain_manual_withdrawals WHERE driver_id=$1`,[a._id])).rows[0];
  const history=(await c.query('SELECT * FROM asan_app.captain_manual_withdrawals WHERE driver_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50',[a._id])).rows;
  const cashfreePending=allowCashfreeLive?(await c.query(pendingCashfreeSql,[a._id,paymentEnvironment])).rows.map(x=>validated(x,clock())).filter(Boolean):[];
  return {enabled,ledgerAvailable:true,cashfreeAwaitingSettlementPaise:sum(cashfreePending,'amountPaise'),availablePaise:review||!enabled?0:sum(source,'available'),receivedPaise:integer(totals.done),processingPaise:integer(totals.processing),reconciliationRequired:review,requests:history.map(dto)};
 });}
 async function request(token,{amountPaise,requestKey}={}){active();if(!Number.isSafeInteger(amountPaise)||amountPaise<1||!uuid(requestKey))throw fail('Enter a valid withdrawal amount.',400);
  return tx(async c=>{const a=await driver(token,c);await lock(c,a._id);
   const prior=(await c.query('SELECT * FROM asan_app.captain_manual_withdrawals WHERE driver_id=$1 AND request_key=$2',[a._id,requestKey])).rows[0];
   if(prior){if(integer(prior.amount_paise)!==amountPaise)throw fail('This request already has a different amount.');return dto(prior);}
   if((await c.query("SELECT 1 FROM asan_app.captain_manual_withdrawals WHERE driver_id=$1 AND status IN ('requested','processing')",[a._id])).rows.length)throw fail('You already have an open withdrawal request.');
   const {source,review}=await rows(c,a._id,true);if(review||sum(source,'available')<amountPaise)throw fail('The requested amount exceeds earnings eligible for review.');
   const id=randomUUID();const inserted=(await c.query("INSERT INTO asan_app.captain_manual_withdrawals(id,driver_id,request_key,amount_paise,status,created_at,updated_at) VALUES($1,$2,$3,$4,'requested',$5,$5) RETURNING *",[id,a._id,requestKey,amountPaise,now()])).rows[0];
   let remaining=amountPaise;for(const s of source){const amount=Math.min(remaining,s.available);if(amount>0){await c.query('INSERT INTO asan_app.captain_manual_allocations VALUES($1,$2,$3,$4)',[id,s.payout_id,amount,s.source_hash]);remaining-=amount;}if(!remaining)break;}
   if(remaining)throw fail('Earnings changed. Refresh and retry.');
   return dto(inserted);
  });
 }
 async function queue(token){return tx(async c=>{const a=await admin(token,c);if(!enabled&&!readOnly)return {enabled:false,requests:[]};
  const list=(await c.query(`SELECT w.*,d."driverId" driver_ref,(w.claimed_by=$1) claimed_by_me FROM asan_app.captain_manual_withdrawals w JOIN asan_app.drivers d ON d."_id"=w.driver_id WHERE w.status IN ('requested','processing') ORDER BY w.created_at,w.id LIMIT 100`,[a.id])).rows;
  const count=integer((await c.query("SELECT count(*) count FROM asan_app.captain_manual_withdrawals WHERE status IN ('requested','processing')")).rows[0].count);
  const recent=(await c.query(`SELECT w.*,d."driverId" driver_ref FROM asan_app.captain_manual_withdrawals w JOIN asan_app.drivers d ON d."_id"=w.driver_id WHERE w.status IN ('done','declined') ORDER BY w.updated_at DESC,w.id DESC LIMIT 50`)).rows;
  return {enabled,ledgerAvailable:true,count,requests:list.map(dto),history:recent.map(dto)};
 });}
 async function transition(token,id,action,body={}){active();if(!uuid(id))throw fail('Invalid request.',400);
 return tx(async c=>{const a=await admin(token,c);const old=(await c.query('SELECT driver_id FROM asan_app.captain_manual_withdrawals WHERE id=$1',[id])).rows[0];if(!old)throw fail('Request not found.',404);
  await lock(c,old.driver_id);const r=(await c.query('SELECT * FROM asan_app.captain_manual_withdrawals WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(action==='claim'){
   if(r.status==='processing'&&r.claimed_by===a.id)return dto(r);
   if(r.status!=='requested'||body.verified!==true)throw fail('Verify service, available funds and bank beneficiary before starting.');
   const {review}=await rows(c,r.driver_id,true);if(review)throw fail('Underlying earnings changed. Review this request.');
   const saved=(await c.query("UPDATE asan_app.captain_manual_withdrawals SET status='processing',claimed_by=$2,updated_at=$3 WHERE id=$1 RETURNING *",[id,a.id,now()])).rows[0];return dto(saved);
  }
  if(action==='decline'){if(r.status==='declined')return dto(r);if(r.status!=='requested')throw fail('A transfer in progress cannot be declined without reconciliation.');return dto((await c.query("UPDATE asan_app.captain_manual_withdrawals SET status='declined',updated_at=$2 WHERE id=$1 RETURNING *",[id,now()])).rows[0]);}
  if(action==='done'){
   const ref=typeof body.bankReference==='string'?body.bankReference.trim().toUpperCase():'';
   if(body.confirmed!==true||!/^[A-Z0-9-]{8,64}$/.test(ref)||body.amountPaise!==integer(r.amount_paise))throw fail('Confirm the exact transferred amount and bank reference.',400);
   if(r.status==='done'&&r.claimed_by===a.id&&r.bank_reference===ref)return dto(r);
   if(r.status!=='processing'||r.claimed_by!==a.id)throw fail('Only the Super Admin who started this transfer can mark it done.');
   if((await c.query('SELECT 1 FROM asan_app.captain_manual_withdrawals WHERE bank_reference=$1',[ref])).rows.length)throw fail('This bank reference was already recorded.');
   const saved=(await c.query("UPDATE asan_app.captain_manual_withdrawals SET status='done',bank_reference=$2,updated_at=$3,confirmation_note='Super Admin confirmed external manual bank transfer' WHERE id=$1 RETURNING *",[id,ref,now()])).rows[0];
   await onDone(c,saved);return dto(saved);
  }
  throw fail('Invalid action.',400);
 });}
 const router=express.Router();const bearer=req=>req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];
 const run=work=>async(req,res)=>{res.set('Cache-Control','private, no-store');try{res.json({success:true,data:await work(req)});}catch(e){const status=[400,401,403,404,409,503].includes(e.status)?e.status:e.code==='23505'?409:503;res.status(status).json({success:false,message:status===503?'Withdrawal service unavailable.':e.code==='23505'?'Request or bank reference already recorded.':e.message});}};
 router.get('/driver/manual-wallet',run(r=>summary(bearer(r))));
 router.post('/driver/manual-wallet/requests',run(r=>request(bearer(r),r.body)));
 router.get('/admin/manual-wallet/requests',run(r=>queue(bearer(r))));
 router.post('/admin/manual-wallet/requests/:id/:action',run(r=>transition(bearer(r),r.params.id,r.params.action,r.body)));
 return Object.freeze({router,summary,request,queue,transition});
}