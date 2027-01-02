import {createPostgresRazorpayLive} from '../../services/postgresRazorpaySandbox.js';
import {createPaymentWebhookRouter} from '../../persistence/postgres/paymentWebhookInbox.js';
import {createPaymentRecovery} from '../../persistence/postgres/paymentRecovery.js';
import {createPaymentSupervisor} from './paymentSupervisor.js';
import {productionCaptureAcl} from './productionCaptureAcl.js';

import {productionPaymentMode} from './productionPaymentMode.js';
import {prepareCashfreeProductionStartup,combinePaymentSupervisors} from './cashfreeProductionStartup.js';

// Prepare the live payment components before the HTTP server starts listening.
// The caller mounts the raw-body webhook before JSON middleware and owns shutdown.
export function validateLivePaymentConfiguration(env) {
 const keyId=env.ASAN_LIVE_RAZORPAY_KEY_ID;
 const keySecret=env.ASAN_LIVE_RAZORPAY_KEY_SECRET;
 const webhookSecret=env.ASAN_LIVE_RAZORPAY_WEBHOOK_SECRET;
 const expectedAccountId=env.ASAN_LIVE_RAZORPAY_ACCOUNT_ID;
 const database=env.ASAN_PRODUCTION_DATABASE;
 if(productionPaymentMode(env)!=='live'||!/^rzp_live_[A-Za-z0-9]+$/.test(keyId??'')||
   typeof keySecret!=='string'||!keySecret.trim()||/[\r\n]/.test(keySecret)||!/^[a-z][a-z0-9_]{2,62}$/.test(database??'')||
   database.endsWith('_stage')||!/^acc_[A-Za-z0-9]{1,80}$/.test(expectedAccountId??'')||
   typeof webhookSecret!=='string'||Buffer.byteLength(webhookSecret)<32||
   Buffer.byteLength(webhookSecret)>256||webhookSecret===keySecret){
  throw Object.assign(new Error('Live payments require explicit matching credentials and merchant configuration'),{code:'SQL_LIVE_PAYMENT_CONFIGURATION_REQUIRED'});
 }

 return {keyId,keySecret,webhookSecret,expectedAccountId,database};
}

export async function prepareLivePaymentStartup(pool, env, {fetchImpl, supervisorOptions} = {}) {
 const {keyId,keySecret,webhookSecret,expectedAccountId,database}=validateLivePaymentConfiguration(env);
 const {rows:[state]}=await pool.query(`SELECT current_database() AS database,
  coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
  CASE WHEN to_regclass('asan_app.live_payment_webhook_inbox') IS NULL THEN false
    ELSE has_table_privilege(current_user,'asan_app.live_payment_webhook_inbox','SELECT')
      AND has_table_privilege(current_user,'asan_app.live_payment_webhook_inbox','INSERT')
      AND has_table_privilege(current_user,'asan_app.live_payment_webhook_inbox','UPDATE')
  END AS inbox_ready,
  to_regclass('asan_app.cashfree_live_checkout_refs') IS NOT NULL AS cashfree_refs_present`);
 if(state?.database!==database||state.tls!==true||state.inbox_ready!==true){
  throw new Error('Live payment database identity, TLS or webhook inbox grants failed verification');
 }
 const permissions=await productionCaptureAcl(pool);
 if(permissions.ready!==true)throw Object.assign(new Error('Live payment settlement permissions not verified'),{code:'SQL_PRODUCTION_CAPTURE_GRANTS_REQUIRED'});
 const gateway=createPostgresRazorpayLive({keyId,keySecret,fetchImpl});
 const recovery=createPaymentRecovery(pool,{liveEnabled:true,keyId,gateway,expectedAccountId});
 const cashfree=await prepareCashfreeProductionStartup(pool,env,{legacyGateway:gateway,keyId,fetchImpl,supervisorOptions,refsPresent:state.cashfree_refs_present===true});
 return Object.freeze({
  finance:Object.freeze({liveEnabled:true,keyId,gateway,...cashfree?.finance}),
  cashfreeWebhook:cashfree?Object.freeze({path:cashfree.webhookPath,router:cashfree.webhook}):undefined,
  webhookPath:'/api/webhooks/razorpay/live',
  webhook:createPaymentWebhookRouter(pool,{environment:'production',keyId,webhookSecret,expectedAccountId}),
  supervisor:combinePaymentSupervisors(createPaymentSupervisor(recovery,supervisorOptions),cashfree?.supervisor),
 });
}
