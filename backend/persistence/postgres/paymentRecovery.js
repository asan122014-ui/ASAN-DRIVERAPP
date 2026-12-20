import {randomUUID} from 'node:crypto';
import {createBookingCheckout} from './bookingCheckout.js';
import {createInstituteInvoiceCheckoutRouter} from './instituteInvoiceCheckout.js';
import {createBookingActivation} from './bookingActivation.js';
import {createPostgresPayoutLedger} from './payoutLedger.js';
const hold=code=>Object.assign(new Error(code),{recoveryHold:true,code});
const retry=code=>Object.assign(new Error(code),{code});

// Internal opt-in payment worker, not an HTTP authentication mechanism. It never
// creates orders, mints user sessions, sends money or starts its own timer.
export function createPaymentRecovery(pool,{testOnly,liveEnabled=false,keyId,gateway,expectedAccountId,clock=()=>new Date()}={}){
 const live=liveEnabled===true;
 const environment=live?'production':'sandbox';
 const table=live?'asan_app.live_payment_webhook_inbox':'asan_app.payment_webhook_inbox';
 const accountValid=typeof expectedAccountId==='string'&&/^acc_[A-Za-z0-9]{1,80}$/.test(expectedAccountId);
 const modeValid=live?testOnly!==true&&accountValid&&/^rzp_live_[A-Za-z0-9]+$/.test(keyId??''):
  testOnly===true&&/^rzp_test_[A-Za-z0-9]+$/.test(keyId??'')&&(expectedAccountId===undefined||accountValid);
 if(!modeValid||!pool?.query||!pool?.connect||typeof gateway?.inspectOrder!=='function')throw TypeError('Explicit matching payment recovery configuration required');
 const now=()=>{const d=new Date(clock());if(!Number.isFinite(+d))throw TypeError('Invalid recovery clock');return d;};
 const noCreate=async()=>{throw hold('RECOVERY_ORDER_CREATION_FORBIDDEN');};
 const readGateway={createOrder:noCreate,inspectOrder:input=>gateway.inspectOrder(input),verifyCheckoutSignature:async()=>false};
 async function settle(row){
  if(expectedAccountId!==undefined&&row.account_id!==expectedAccountId)throw hold('RECOVERY_ACCOUNT_MISMATCH');
  const candidates=(await pool.query(`SELECT 'booking' AS kind,booking_id AS record_id,parent_id,intent_id,amount_paise,currency,environment,state,provider_order_id,provider_payment_id,'asan_'||intent_id AS receipt FROM asan_app.booking_checkout_intents WHERE provider_order_id=$1
   UNION ALL SELECT 'invoice',invoice_id,parent_id,intent_id,amount_paise,currency,environment,state,provider_order_id,provider_payment_id,receipt FROM asan_app.invoice_checkout_intents WHERE provider_order_id=$1`,[row.order_id])).rows;
  if(candidates.length!==1)throw hold(candidates.length?'RECOVERY_ORDER_AMBIGUOUS':'RECOVERY_ORDER_UNKNOWN');
  const intent=candidates[0];
  if(intent.environment!==environment||intent.currency!=='INR'||Number(intent.amount_paise)!==Number(row.amount_paise)||row.currency!=='INR'||row.environment!==environment||!['order_known','captured'].includes(intent.state))throw hold('RECOVERY_INTENT_MISMATCH');
  const evidence=await gateway.inspectOrder({orderId:row.order_id,signal:AbortSignal.timeout(10000)}),order=evidence?.order;
  if(evidence?.verified!==true||evidence.environment!==environment||order?.id!==row.order_id||order.currency!=='INR'||order.amount!==Number(intent.amount_paise)||order.receipt!==intent.receipt||!Array.isArray(evidence.payments)||evidence.payments.length>100)throw hold('RECOVERY_PROVIDER_MISMATCH');
  if(evidence.payments.some(p=>!p||!/^pay_[A-Za-z0-9]+$/.test(p.id??'')||p.order_id!==row.order_id||p.currency!=='INR'||p.amount!==order.amount||!['created','authorized','failed','captured'].includes(p.status)))throw hold('RECOVERY_PAYMENT_MISMATCH');
  const captured=evidence.payments.filter(p=>p.status==='captured');
  if(captured.length>1||order.status==='paid'&&captured.length!==1||captured.length===1&&order.status!=='paid'||captured.length&&evidence.payments.some(p=>['created','authorized'].includes(p.status)))throw hold('RECOVERY_CAPTURE_AMBIGUOUS');
  if(row.event_type==='payment.captured'&&captured.length===1&&row.payment_id!==captured[0].id)throw hold('RECOVERY_CAPTURE_REFERENCE_MISMATCH');
  if(intent.state==='captured'&&(captured.length!==1||intent.provider_payment_id!==captured[0].id))throw hold('RECOVERY_CAPTURE_LEDGER_MISMATCH');
  if(!captured.length){
   if(row.event_type==='payment.failed'&&evidence.payments.some(p=>p.id===row.payment_id&&p.status==='failed'))return {paid:false};
   throw retry('RECOVERY_CAPTURE_NOT_CONFIRMED');
  }
  // Scope comes only from the durable SQL intent. No webhook field selects the
  // parent/tenant. The unforgeable capability is confined to this invocation.
  const capability=Symbol('private-payment-recovery');
  const verifyAccess=async(token,{kind},client=pool)=>{
   if(token!==capability||kind!=='parent')throw hold('RECOVERY_AUTHORITY_INVALID');
   const actor=(await client.query('SELECT "_id","accountSource","instituteId","instituteName","isActive","deletedAt" FROM asan_app.parents WHERE "_id"=$1'+(client!==pool?' FOR SHARE':''),[intent.parent_id])).rows[0];
   if(!actor||actor.isActive!==true||actor.deletedAt)throw hold('RECOVERY_ACCOUNT_UNAVAILABLE');return actor;
  };
  const sessions={verifyAccess};let result;
  try{
   if(intent.kind==='booking'){
    const ledger=createPostgresPayoutLedger(pool,{sessions,clock:now,paymentEnvironment:environment,restrictedPayoutWrites:live,restrictedCheckoutLocks:live});
    const service=createBookingCheckout(pool,{authenticate:verifyAccess,gateway:readGateway,environment,keyId,clock:now,restrictedCheckoutLocks:live,finalizeCaptured:createBookingActivation({ensureBookingPayouts:ledger.ensureBookingPayouts,restrictedCheckoutLocks:live})});
    result=await service.status(capability,intent.record_id);
   }else{
    const router=createInstituteInvoiceCheckoutRouter(pool,{sessions,gateway:readGateway,environment,keyId,clock:now,restrictedCheckoutLocks:live});
    result=await router.invoiceCheckoutService.order(capability,intent.record_id);
   }
  }catch(e){
   if(e.recoveryHold)throw e;
   if([400,401,403,404,409].includes(e.status)||['CAPTURE_REVIEW_REQUIRED','INVOICE_CHECKOUT_HELD'].includes(e.code))throw hold('RECOVERY_SETTLEMENT_REVIEW');
   throw retry('RECOVERY_SETTLEMENT_UNAVAILABLE');
  }
  if(result?.paid!==true)throw retry('RECOVERY_CAPTURE_NOT_CONFIRMED');
  return {paid:true};
 }
 async function runOne(eventId){
  if(typeof eventId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(eventId))throw TypeError('Valid event ID required');
  const date=now(),lease=randomUUID();
  // Crash on the final leased attempt becomes a visible hold, not an immortal job.
  await pool.query(`UPDATE ${table} SET state='held',lease_token=NULL,lease_expires_at=NULL,last_code='RECOVERY_ATTEMPTS_EXHAUSTED' WHERE event_id=$1 AND state='processing' AND lease_expires_at<=$2 AND attempts>=5 AND ($3::text IS NULL OR account_id=$3)`,[eventId,date,expectedAccountId??null]);
  const row=(await pool.query(`UPDATE ${table} SET state='processing',attempts=attempts+1,lease_token=$2,lease_expires_at=$3
   WHERE event_id=$1 AND ($5::text IS NULL OR account_id=$5) AND attempts<5 AND ((state='pending' AND available_at<=$4) OR (state='processing' AND lease_expires_at<=$4)) RETURNING *`,[eventId,lease,new Date(+date+120000),date,expectedAccountId??null])).rows[0];
  if(!row)return {claimed:false};
  let state='processed',code=null,result;
  try{result=await settle(row);}catch(e){state=e.recoveryHold||row.attempts>=5?'held':'pending';code=/^[A-Z_]{1,80}$/.test(e.code??'')?e.code:'RECOVERY_PROVIDER_UNAVAILABLE';}
  const completed=(await pool.query(`UPDATE ${table} SET state=$3,last_code=$4,available_at=$5,completed_at=$6,lease_token=NULL,lease_expires_at=NULL
   WHERE event_id=$1 AND state='processing' AND lease_token=$2 RETURNING event_id`,[eventId,lease,state,code,new Date(+now()+Math.min(900000,10000*2**(row.attempts-1))),state==='processed'?now():null])).rows.length===1;
  return {claimed:true,acknowledged:completed,state:completed?state:'lease-lost',...(completed&&result?{paid:result.paid}:{})};
 }
 async function runBatch({limit=10}={}){
  if(!Number.isInteger(limit)||limit<1||limit>20)throw TypeError('Recovery batch limit must be 1 to 20');
  const date=now(),rows=(await pool.query(`SELECT event_id FROM ${table} WHERE
   ($3::text IS NULL OR account_id=$3) AND ((state='pending' AND available_at<=$1) OR (state='processing' AND lease_expires_at<=$1))
   ORDER BY received_at,event_id LIMIT $2`,[date,limit,expectedAccountId??null])).rows;
  const results=[];for(const row of rows)results.push(await runOne(row.event_id));return results;
 }
 return Object.freeze({runOne,runBatch});
}
