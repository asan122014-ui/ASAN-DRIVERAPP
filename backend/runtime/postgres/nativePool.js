import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import tls from 'node:tls';
import {stagingMigrationManifest} from './manifest.js';
import {verifyInstituteBridgeHistory} from './instituteBridgeLedger.js';

const fault=code=>Object.assign(new Error(code),{code});
export async function nativePoolOptions({connectionString,expectedHost,expectedDatabase,caPath,maxConnections=5,expectedCaSha256,productionRelayPort}){
 let url;try{url=new URL(connectionString);}catch{throw fault('SQL_CONNECTION_CONFIGURATION_INVALID');}
 if(!['postgres:','postgresql:'].includes(url.protocol)||!url.username||!url.password||url.hash||url.search||!expectedHost||!expectedDatabase||url.hostname!==expectedHost||decodeURIComponent(url.pathname.slice(1))!==expectedDatabase||!caPath)throw fault('SQL_CONNECTION_CONFIGURATION_INVALID');
 if(!Number.isInteger(maxConnections)||maxConnections<1||maxConnections>5)throw fault('SQL_CONNECTION_POOL_LIMIT_INVALID');
 const ca=await readFile(caPath,'utf8');if(!ca.includes('-----BEGIN CERTIFICATE-----'))throw fault('SQL_CA_INVALID');
 if(expectedCaSha256!==undefined&&(!/^[0-9a-f]{64}$/.test(expectedCaSha256)||createHash('sha256').update(ca).digest('hex')!==expectedCaSha256))throw fault('SQL_CONNECTION_CA_PIN_MISMATCH');
 if(productionRelayPort!==undefined){
  if(expectedDatabase!=='asanrides_prod'||url.username!=='asanrides_prod_app'||!/^[a-f0-9]{64}$/.test(expectedCaSha256??'')||!Number.isInteger(productionRelayPort)||productionRelayPort<1024||productionRelayPort>65535)throw fault('SQL_PRODUCTION_RELAY_CONFIGURATION_INVALID');
  url.hostname='127.0.0.1';url.port=String(productionRelayPort);
 }
 return {connectionString:productionRelayPort===undefined?connectionString:url.href,max:maxConnections,connectionTimeoutMillis:10000,idleTimeoutMillis:30000,statement_timeout:10000,query_timeout:15000,idle_in_transaction_session_timeout:15000,application_name:'asanrides-private-sql-stage',ssl:{ca,rejectUnauthorized:true,servername:expectedHost,checkServerIdentity:(_host,cert)=>tls.checkServerIdentity(expectedHost,cert)}};
}

export async function openNativePool(config,{PoolClass,onError=()=>{}}={}){
 const options=await nativePoolOptions(config);
 const NativePool=PoolClass??(await import('pg')).Pool;
 const pool=new NativePool(options);
 pool.on('error',error=>onError(/^[A-Z0-9_]{2,40}$/.test(error?.code??'')?error.code:'SQL_POOL_ERROR'));
 return pool;
}

export async function verifyNativeProductionDatabase(pool,config){
 if(config?.expectedDatabase!=='asanrides_prod'||config.expectedRole!=='asanrides_prod_app')throw fault('SQL_PRODUCTION_DATABASE_POLICY_FAILED');
 const verified=await verifyNativeDatabase(pool,config,null);
 const {rows:[lock]}=await pool.query(`SELECT p.prosecdef
   AND p.proowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
   AND has_function_privilege(current_user,p.oid,'EXECUTE')
   AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
   AS ready
 FROM pg_proc p WHERE p.oid=to_regprocedure('asan_app.lock_institute_duty_routes(text,text,text)')`);
 if(lock?.ready!==true)throw fault('SQL_PRODUCTION_DUTY_ROUTE_LOCK_REQUIRED');
 const {rows:[device]}=await pool.query(`SELECT
   has_table_privilege(current_user,'asan_app.parent_device_registrations','DELETE')
   AND NOT has_table_privilege(current_user,'asan_app.parent_device_registrations','TRUNCATE')
   AND NOT has_any_column_privilege(current_user,'asan_app.parent_device_registrations','UPDATE')
   AND has_column_privilege(current_user,'asan_app.parents','fcmTokens','UPDATE')
   AND NOT EXISTS (
     SELECT 1 FROM unnest(ARRAY['session_id','parent_id','token_hash']) AS field(name)
     WHERE NOT has_column_privilege(current_user,'asan_app.parent_device_registrations',field.name,'SELECT')
        OR NOT has_column_privilege(current_user,'asan_app.parent_device_registrations',field.name,'INSERT')
   ) AS ready`);
 if(device?.ready!==true)throw fault('SQL_PRODUCTION_PARENT_DEVICE_GRANTS_REQUIRED');
 const {rows:[payout]}=await pool.query(`SELECT p.prosecdef
   AND p.proowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
   AND has_function_privilege(current_user,p.oid,'EXECUTE')
   AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
   AND NOT has_any_column_privilege(current_user,'asan_app.driverpayouts','UPDATE')
   AND NOT has_table_privilege(current_user,'asan_app.driverpayouts','TRUNCATE')
   AND NOT has_table_privilege(current_user,'asan_app.driverpayouts','DELETE') AS ready
 FROM pg_proc p WHERE p.oid=to_regprocedure('asan_app.lock_booking_payout_installments(text)')`);
 if(payout?.ready!==true)throw fault('SQL_PRODUCTION_PAYOUT_LOCK_REQUIRED');
 return verified;
}

export async function verifyNativeStagingDatabase(pool,config){
 return verifyNativeDatabase(pool,config,stagingMigrationManifest);
}

async function verifyNativeDatabase(pool,{expectedDatabase,expectedRole},manifest){
 const client=await pool.connect();try{
  await client.query('BEGIN READ ONLY');
  const info=(await client.query(`SELECT current_database() AS database,current_user AS role,
   current_setting('server_version_num')::integer AS version,
   coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls,
   EXISTS(SELECT 1 FROM pg_roles r WHERE (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolname IN ('rds_superuser','pg_read_all_data','pg_write_all_data')) AND pg_has_role(current_user,r.oid,'MEMBER')) AS privileged,
   has_database_privilege(current_user,current_database(),'CREATE') AS can_create_schema,
   has_schema_privilege(current_user,'asan_app','CREATE') AS can_create,
   CASE WHEN to_regnamespace('migration_backup') IS NULL THEN false ELSE has_schema_privilege(current_user,'migration_backup','USAGE') END AS archive_access`)).rows[0];
  if(!info||info.database!==expectedDatabase||(expectedRole!==undefined&&info.role!==expectedRole)||info.version<170000||info.tls!==true||info.privileged!==false||info.can_create_schema!==false||info.can_create!==false||info.archive_access!==false)throw fault('SQL_STAGING_DATABASE_POLICY_FAILED');
  const required=['authsessions','auth_otp_challenges','worker_jobs','booking_checkout_intents','invoice_checkout_intents','tracking_runs','payment_webhook_inbox'];
  // Names are owned constants; missing schema/migration definitions reject boot.
  for(const table of required){const result=await client.query('SELECT to_regclass($1) IS NOT NULL AS present',['asan_app.'+table]);if(result.rows[0]?.present!==true)throw fault('SQL_STAGING_MIGRATIONS_MISSING');}
  const history=(await client.query('SELECT name,ordinal,digest FROM asan_app.runtime_migrations ORDER BY ordinal')).rows;
  let migrationState;
  if(manifest===null)migrationState=await verifyInstituteBridgeHistory(history);
  else {
   const expected=await manifest();
   if(history.length!==expected.length||history.some((row,index)=>row.name!==expected[index].name||Number(row.ordinal)!==expected[index].ordinal||row.digest!==expected[index].digest))throw fault('SQL_STAGING_MIGRATION_DIGEST_MISMATCH');
  }
  const acl=(await client.query(`SELECT has_table_privilege(current_user,'asan_app.runtime_migrations','INSERT') OR has_table_privilege(current_user,'asan_app.runtime_migrations','UPDATE') OR has_table_privilege(current_user,'asan_app.runtime_migrations','DELETE') OR has_table_privilege(current_user,'asan_app.runtime_migrations','TRUNCATE') AS can_change_history`)).rows[0];
  if(acl?.can_change_history!==false)throw fault('SQL_STAGING_MIGRATION_PERMISSION_INVALID');
  await client.query('ROLLBACK');return {databaseVerified:true,tlsVerified:true,leastPrivilegeVerified:true,...(migrationState?{migrationState}:{})};
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}
