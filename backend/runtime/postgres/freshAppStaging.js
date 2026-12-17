import {FRESH_DATABASE} from './freshStageRuntime.js';
import {verifyNativeStagingDatabase} from './nativePool.js';

const fault=code=>Object.assign(new Error(code),{code});
const role='asanrides_fresh_stage_workflow';
const originPorts=[4421,4422,4423,4424];

export function freshAppStagingConfig(input){
 const names=['connectionString','expectedHost','caPath','expectedCaSha256','sessionSecret','otpSecret','captureFixtureOtp'];
 if(!input||Reflect.ownKeys(input).some(key=>!names.includes(key)))throw fault('SQL_FRESH_WORKFLOW_CONFIG_REQUIRED');
 const {connectionString,expectedHost,caPath,expectedCaSha256,sessionSecret,otpSecret,captureFixtureOtp}=input;
 let url;try{url=new URL(connectionString);}catch{throw fault('SQL_FRESH_WORKFLOW_TARGET_INVALID');}
 if(!/^[a-z0-9.-]+$/.test(expectedHost??'')||
    !/^asanrides-hyderabad\.[a-z0-9]+\.ap-south-2\.rds\.amazonaws\.com$/.test(expectedHost)||
    !['postgres:','postgresql:'].includes(url.protocol)||url.hostname!==expectedHost||
    !['','5432'].includes(url.port)||url.username!==role||!url.password||
    url.pathname!=='/'+FRESH_DATABASE||url.search||url.hash||typeof caPath!=='string'||
    !caPath||/[\r\n\u0000]/.test(caPath)||! /^[a-f0-9]{64}$/.test(expectedCaSha256??''))
  throw fault('SQL_FRESH_WORKFLOW_TARGET_INVALID');
 if(!Buffer.isBuffer(sessionSecret)||!Buffer.isBuffer(otpSecret)||sessionSecret.length!==32||
    otpSecret.length!==32||sessionSecret.equals(otpSecret)||typeof captureFixtureOtp!=='function')
  throw fault('SQL_FRESH_WORKFLOW_TEST_AUTH_REQUIRED');
 return {purpose:'fresh-app-staging',host:'127.0.0.1',port:4317,
  origins:new Set(originPorts.map(port=>'http://127.0.0.1:'+port)),
  database:{connectionString,expectedHost,expectedDatabase:FRESH_DATABASE,caPath,expectedCaSha256,maxConnections:3},
  auth:{sessions:{secret:Buffer.from(sessionSecret)},otp:{secret:Buffer.from(otpSecret),deliver:async message=>{
   const {email,code,challengeId,purpose}=message??{};
   if(typeof email!=='string'||! /^[a-z0-9][a-z0-9._+-]{0,63}@example\.invalid$/.test(email)||
      typeof code!=='string'||! /^\d{6}$/.test(code)||
      typeof challengeId!=='string'||! /^[a-f0-9]{48}$/.test(challengeId))
    throw fault('SQL_FRESH_WORKFLOW_FICTIONAL_OTP_ONLY');
   // In-process fixture sink only; never mount an endpoint or log the code.
   await captureFixtureOtp({email,code,challengeId,purpose});
   return {accepted:true,id:'fixture-'+challengeId};
  }}}};
}

export async function verifyFreshAppStagingDatabase(pool,database){
 await verifyNativeStagingDatabase(pool,database);
 const client=await pool.connect();
 try{
  await client.query('BEGIN READ ONLY');
  const {rows:[state]}=await client.query(`SELECT current_database()=$1 AND current_user=$2 AND session_user=$2 AS identity,
   EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname=$2 AND r.rolcanlogin AND
    NOT(r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolinherit OR r.rolreplication OR r.rolbypassrls)
    AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR (m.roleid=r.oid AND
      NOT(m.member='postgres'::regrole AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option)))) AS restricted,
   NOT EXISTS(SELECT 1 FROM pg_database d WHERE d.datallowconn AND d.datname<>$1
    AND has_database_privilege(current_user,d.oid,'CONNECT')) AS only_this_database,
   to_regnamespace('migration_backup') IS NULL AS archive_absent,
   NOT has_database_privilege(current_user,current_database(),'CREATE,TEMP') AS no_database_ddl,
   NOT has_table_privilege(current_user,'asan_app.runtime_migrations','TRIGGER,REFERENCES,MAINTAIN') AS ledger_extra_grants_held`,[FRESH_DATABASE,role]);
  if(!state||Object.values(state).some(value=>value!==true))throw fault('SQL_FRESH_WORKFLOW_ROLE_POLICY_FAILED');
  await client.query('ROLLBACK');
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
 finally{client.release();}
}
