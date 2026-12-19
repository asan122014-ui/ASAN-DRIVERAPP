import {openNativePool,verifyNativeProductionDatabase} from './nativePool.js';
import {openRenderProductionRelay} from './renderProductionRelay.mjs';
import {productionCaptureAcl} from './productionCaptureAcl.js';
import {assertParentFeedReadAcl} from './parentFeedReadAcl.js';
const db='asanrides_prod';
const role='asanrides_prod_app';
const fail=code=>Object.assign(new Error(code),{code});
export function renderProductionDatabase(env){
 if(env.RENDER!=='true'||env.IS_PULL_REQUEST!=='false')throw fail('SQL_RENDER_PRODUCTION_REQUIRED');
 let url;try{url=new URL(env.ASAN_PRODUCTION_DATABASE_URL);}catch{throw fail('SQL_PRODUCTION_DATABASE_URL_REQUIRED');}
 const host=env.ASAN_PRODUCTION_DATABASE_HOST;
 if(!/^asanrides-hyderabad\.[a-z0-9]+\.ap-south-2\.rds\.amazonaws\.com$/.test(host??'')||
    url.hostname!==host||url.username!==role||url.pathname!==('/'+db)||
    !env.ASAN_PRODUCTION_CA_PATH||!/^[a-f0-9]{64}$/.test(env.ASAN_PRODUCTION_CA_SHA256??''))throw fail('SQL_PRODUCTION_DATABASE_IDENTITY_REQUIRED');
 return {connectionString:url.href,expectedHost:host,expectedDatabase:db,expectedRole:role,caPath:env.ASAN_PRODUCTION_CA_PATH,expectedCaSha256:env.ASAN_PRODUCTION_CA_SHA256,maxConnections:1};
}
async function verify(){
 const config=renderProductionDatabase(process.env);let relay,pool;
 try{
  relay=await openRenderProductionRelay(process.env);
  pool=await openNativePool({...config,productionRelayPort:relay.port});
  await verifyNativeProductionDatabase(pool,config);
  const c=await pool.connect();
  try{
   await c.query('BEGIN READ ONLY');
   const {rows:[r]}=await c.query(`SELECT
    has_table_privilege(current_user,'asan_app.live_payment_webhook_inbox','SELECT') AND
    has_table_privilege(current_user,'asan_app.live_payment_webhook_inbox','INSERT') AND
    has_table_privilege(current_user,'asan_app.live_payment_webhook_inbox','UPDATE') AND
    NOT has_table_privilege(current_user,'asan_app.live_payment_webhook_inbox','DELETE') AS live_inbox_grants,
    has_table_privilege(current_user,'asan_app.adminlogs','SELECT') AS admin_read,
    has_table_privilege(current_user,'asan_app.authsessions','INSERT') AS auth_write,
    has_table_privilege(current_user,'asan_app.tracking_connections','INSERT') AND
    has_table_privilege(current_user,'asan_app.tracking_connections','SELECT') AND
    has_table_privilege(current_user,'asan_app.tracking_connections','DELETE') AND
    has_column_privilege(current_user,'asan_app.tracking_connections','lease_until','UPDATE') AND
    has_column_privilege(current_user,'asan_app.tracking_connections','updated_at','UPDATE') AND
    NOT has_column_privilege(current_user,'asan_app.tracking_connections','account_id','UPDATE') AS tracking_write,
    pg_has_role(current_user,(SELECT datdba FROM pg_database WHERE datname=current_database()),'MEMBER') AS owns_db`);
   if(!r||r.owns_db!==false)throw fail('SQL_PRODUCTION_OWNER_ROLE_NOT_PERMITTED');
   const finance=await productionCaptureAcl(c);
   const parentFeedReads=await assertParentFeedReadAcl(c).catch(error=>{
    if(error?.code==='SQL_PARENT_FEED_READ_GRANTS_REQUIRED')return false;
    throw error;
   });
   await c.query('ROLLBACK');
   console.log(JSON.stringify({database:db,roleVerified:true,tlsVerified:true,ledgerVerified:true,liveInboxGrants:r.live_inbox_grants,adminRead:r.admin_read,authGrantsPresent:r.auth_write,trackingGrantsPresent:r.tracking_write,parentFeedReadGrantsPresent:parentFeedReads,captureGrantsPresent:finance.ready,captureGrantsMissing:finance.missing,apiStarted:false,productionReady:false}));
   if(!r.live_inbox_grants||!r.admin_read||!r.auth_write||!r.tracking_write||!parentFeedReads||!finance.ready)process.exitCode=2;
  }finally{await c.query('ROLLBACK').catch(()=>{});c.release();}
 }finally{try{await pool?.end();}finally{await relay?.close();}}
}
if(process.argv[1]&&(await import('node:url')).pathToFileURL(process.argv[1]).href===import.meta.url){
 try{await verify();}catch(error){process.stderr.write(JSON.stringify({status:'held',code:/^SQL_[A-Z0-9_]+$/.test(error?.code??'')?error.code:'SQL_RENDER_PRODUCTION_READBACK_FAILED'})+'\n');process.exitCode=1;}
}
