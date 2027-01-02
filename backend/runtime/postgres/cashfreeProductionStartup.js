import {createPostgresCashfreeProduction} from '../../services/postgresCashfreeProduction.review.js';
import {createCashfreeProductionWebhookRuntime} from '../../persistence/postgres/cashfreeProductionWebhookRuntime.js';
import {createPostgresPayoutLedger} from '../../persistence/postgres/payoutLedger.js';
import {createBookingActivation} from '../../persistence/postgres/bookingActivation.js';
import {createPaymentSupervisor} from './paymentSupervisor.js';
const fail=()=>Object.assign(Error('Cashfree production mode, schema or merchant readiness not verified'),{code:'SQL_CASHFREE_LIVE_READINESS_REQUIRED'});
export function cashfreeProductionMode(env){
 const value=env?.ASAN_CASHFREE_LIVE_MODE??'disabled';
 if(!['disabled','reconcile_only','new_orders'].includes(value))throw fail();
 return value;
}
export async function cashfreeProductionAcl(pool){
 const tables=['cashfree_live_checkout_refs','cashfree_live_capture_claims','cashfree_live_webhook_inbox','cashfree_live_recovery_jobs','cashfree_live_settlement_attestations'];
 const {rows:[row]}=await pool.query(`SELECT count(*)::int AS found FROM unnest($1::text[]) AS t(name) WHERE to_regclass('asan_app.'||name) IS NOT NULL`,[tables]);
 if(row?.found!==tables.length)return false;
 const {rows:[acl]}=await pool.query(`SELECT
  current_database()='asanrides_prod' AND current_user='asanrides_prod_app' AND coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS identity,
  NOT EXISTS(SELECT 1 FROM unnest($1::text[]) AS t(name) WHERE NOT has_table_privilege(current_user,'asan_app.'||name,'SELECT') OR has_table_privilege(current_user,'asan_app.'||name,'DELETE') OR has_table_privilege(current_user,'asan_app.'||name,'UPDATE')) AS narrow,
  NOT EXISTS(SELECT 1 FROM unnest($2::text[]) AS t(name) WHERE NOT has_table_privilege(current_user,'asan_app.'||name,'INSERT')) AS inserts,
  NOT has_table_privilege(current_user,'asan_app.cashfree_live_settlement_attestations','INSERT')
  AND NOT has_any_column_privilege(current_user,'asan_app.cashfree_live_settlement_attestations','INSERT')
  AND NOT has_any_column_privilege(current_user,'asan_app.cashfree_live_settlement_attestations','UPDATE')
  AND NOT has_any_column_privilege(current_user,'asan_app.cashfree_live_capture_claims','UPDATE') AS immutable,
  has_column_privilege(current_user,'asan_app.cashfree_live_checkout_refs','provider_cf_order_id','UPDATE')
  AND NOT has_column_privilege(current_user,'asan_app.cashfree_live_checkout_refs','amount_paise','UPDATE')
  AND NOT has_column_privilege(current_user,'asan_app.cashfree_live_checkout_refs','account_ref','UPDATE')
  AND has_column_privilege(current_user,'asan_app.invoices','cashfreeOrderId','UPDATE')
  AND has_column_privilege(current_user,'asan_app.invoices','cashfreePaymentId','UPDATE')
  AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['state','attempts','available_at','lease_token','lease_expires_at','completed_at','last_code']) col
    WHERE NOT has_column_privilege(current_user,'asan_app.cashfree_live_webhook_inbox',col,'UPDATE')
       OR NOT has_column_privilege(current_user,'asan_app.cashfree_live_recovery_jobs',col,'UPDATE')) AS columns,
  EXISTS(SELECT 1 FROM pg_proc f WHERE f.oid=to_regprocedure('asan_app.lock_booking_payout_installments(text)') AND f.prosecdef
   AND f.proowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
   AND has_function_privilege(current_user,f.oid,'EXECUTE') AND position('cashfree_live_capture_claims' in pg_get_functiondef(f.oid))>0
   AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')) AS payout_lock`,[tables,tables.slice(0,4)]);
 return ['identity','narrow','inserts','immutable','columns','payout_lock'].every(k=>acl?.[k]===true);
}
export async function prepareCashfreeProductionStartup(pool,env,{legacyGateway,keyId,fetchImpl,supervisorOptions,refsPresent=false}={}){
 const mode=cashfreeProductionMode(env);
 if(mode==='disabled'){
  // After any Cashfree obligation exists, removing the configuration is unsafe.
  if(refsPresent&&(await pool.query('SELECT EXISTS(SELECT 1 FROM asan_app.cashfree_live_checkout_refs) AS existing')).rows[0]?.existing!==false)throw fail();
  return null;
 }
 if(env.ASAN_CASHFREE_MERCHANT_VERIFIED!=='yes'||env.ASAN_CASHFREE_SCHEMA_VERIFIED!=='yes'||env.ASAN_LIVE_PAYMENTS!=='enabled'||env.ASAN_LIVE_PAYMENT_RECOVERY!=='enabled'||!legacyGateway||!/^rzp_live_[A-Za-z0-9]+$/.test(keyId??''))throw fail();
 if(!await cashfreeProductionAcl(pool))throw fail();
 // New orders must wait for compatible clients and the independently reviewed
 // renewal migration, including the exact seven-day acceptance boundary.
 if(mode==='new_orders'&&(env.ASAN_CASHFREE_CLIENT_RELEASE_VERIFIED!=='yes'||env.ASAN_CASHFREE_RENEWAL_GATE_VERIFIED!=='yes'))throw fail();
 const renewalReady=(await pool.query("SELECT to_regclass('asan_app.school_renewal_offers') IS NOT NULL AS present")).rows[0]?.present===true;
 if(mode==='new_orders'&&!renewalReady)throw fail();
 const gateway=createPostgresCashfreeProduction({appId:env.ASAN_CASHFREE_LIVE_APP_ID,secret:env.ASAN_CASHFREE_LIVE_SECRET_KEY,expectedAccountRef:env.ASAN_CASHFREE_LIVE_ACCOUNT_REF,mode:'explicit-live',merchantActivated:true,fetchImpl});
 // No exposed session or payout mutation endpoint in recovery's private context.
 const sessions={verifyAccess:async()=>{throw fail();}};
 const ledger=createPostgresPayoutLedger(pool,{sessions,paymentEnvironment:'production',restrictedCheckoutLocks:true,restrictedPayoutWrites:true,allowCashfreeLive:true});
 const finalizeCaptured=createBookingActivation({ensureBookingPayouts:ledger.ensureBookingPayouts,restrictedCheckoutLocks:true,allowCashfreeLive:true});
 const runtime=createCashfreeProductionWebhookRuntime(pool,{productionReady:true,environment:'production',gateway,secret:env.ASAN_CASHFREE_LIVE_SECRET_KEY,legacyGateway,keyId,finalizeCaptured});
 // Alternate webhook and fallback polling so a busy webhook queue cannot starve recovery.
 let poll=false;
 const supervisor=createPaymentSupervisor({async runBatch(){poll=!poll;return poll?runtime.pollOnce():runtime.runOnce();}},supervisorOptions);
 return Object.freeze({finance:Object.freeze({cashfreeLiveGateway:gateway,cashfreeLiveDefault:mode==='new_orders',cashfreeLiveReady:true,renewalGate:renewalReady}),webhookPath:'/api/webhooks/cashfree/live',webhook:runtime.router,supervisor});
}
export function combinePaymentSupervisors(primary,secondary){
 if(!secondary)return primary;
 return Object.freeze({start(){primary.start();secondary.start();},async stop(){await Promise.all([primary.stop(),secondary.stop()]);},healthy(){return primary.healthy()&&secondary.healthy();}});
}
