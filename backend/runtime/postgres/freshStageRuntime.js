import {createServer} from 'node:http';
import {openNativePool,verifyNativeStagingDatabase} from './nativePool.js';

export const FRESH_DATABASE='asanrides_fresh_stage';
export const FRESH_APP_ROLE='asanrides_fresh_stage_app';
const purpose='fresh-stage-smoke';
const freshPort=4193;
const fail=code=>Object.assign(new Error(code),{code});
const envNames=new Set(['ASAN_FRESH_STAGE_DATABASE_URL','ASAN_FRESH_STAGE_DATABASE_HOST',
 'ASAN_FRESH_STAGE_CA_PATH','ASAN_FRESH_STAGE_CA_SHA256']);

export function freshIdentityPresent(database,connectionString){
 if(database===FRESH_DATABASE)return true;
 try{
  const url=new URL(connectionString);
  return decodeURIComponent(url.pathname.slice(1))===FRESH_DATABASE||decodeURIComponent(url.username)===FRESH_APP_ROLE;
 }catch{return false;}
}

function freshDatabase(config){
 const {connectionString,expectedHost,expectedDatabase,expectedCaSha256,caPath}=config??{};
 let url;try{url=new URL(connectionString);}catch{throw fail('SQL_FRESH_STAGE_CONNECTION_INVALID');}
 if(expectedDatabase!==FRESH_DATABASE||typeof expectedHost!=='string'||
    !/^asanrides-hyderabad\.[a-z0-9]+\.ap-south-2\.rds\.amazonaws\.com$/.test(expectedHost)||
    typeof connectionString!=='string'||connectionString!==connectionString.trim()||
    !/^postgres(?:ql)?:\/\/asanrides_fresh_stage_app:[^@\s]+@/.test(connectionString)||
    url.username!==FRESH_APP_ROLE||!url.password||url.hostname!==expectedHost||
    !['','5432'].includes(url.port)||url.pathname!=='/'+FRESH_DATABASE||
    url.href.includes('?')||url.href.includes('#')||
    typeof caPath!=='string'||!caPath||/[\x00-\x1f]/.test(caPath)||
    typeof expectedCaSha256!=='string'||!/^[0-9a-f]{64}$/.test(expectedCaSha256))throw fail('SQL_FRESH_STAGE_CONNECTION_INVALID');
 return Object.freeze({connectionString,expectedHost,expectedDatabase,expectedCaSha256,caPath,maxConnections:2});
}

export function freshStageEnvironment(env){
 if(Object.keys(env??{}).some(key=>key.startsWith('ASAN_STAGE_')||
    key.startsWith('ASAN_FRESH_STAGE_')&&!envNames.has(key)))throw fail('SQL_FRESH_STAGE_ENVIRONMENT_FENCE');
 const database=freshDatabase({connectionString:env?.ASAN_FRESH_STAGE_DATABASE_URL,
  expectedHost:env?.ASAN_FRESH_STAGE_DATABASE_HOST,expectedDatabase:FRESH_DATABASE,
  expectedCaSha256:env?.ASAN_FRESH_STAGE_CA_SHA256,caPath:env?.ASAN_FRESH_STAGE_CA_PATH});
 return Object.freeze({purpose,database});
}

export async function verifyFreshStageAppDatabase(pool,database){
 await verifyNativeStagingDatabase(pool,database);
 const client=await pool.connect();
 try{
  await client.query('BEGIN READ ONLY');
  const {rows:[state]}=await client.query(`SELECT
    current_database()::text AS database,current_user::text AS role,session_user::text AS session_role,
    EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname=current_user
      AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolinherit OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)) AS role_restricted,
    NOT has_database_privilege(current_user,current_database(),'CREATE,TEMPORARY') AS db_restricted,
    to_regnamespace('migration_backup') IS NULL AS no_archive,
    has_table_privilege(current_user,'asan_app.runtime_migrations','SELECT') AS ledger_readable,
    NOT has_table_privilege(current_user,'asan_app.runtime_migrations','REFERENCES,TRIGGER') AS ledger_other_grants_held,
    NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='asan_app' AND c.relkind IN ('r','p','v','m')
        AND c.relname<>'runtime_migrations'
        AND (has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) AS business_grants_held`);
  if(state?.database!==FRESH_DATABASE||state.role!==FRESH_APP_ROLE||state.session_role!==FRESH_APP_ROLE||
     state.role_restricted!==true||state.db_restricted!==true||state.no_archive!==true||
     state.ledger_readable!==true||state.ledger_other_grants_held!==true||state.business_grants_held!==true)throw fail('SQL_FRESH_STAGE_ROLE_POLICY_FAILED');
  await client.query('ROLLBACK');
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}
}

function result(res,status,value,head){
 const body=JSON.stringify(value);
 res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
  'Content-Length':Buffer.byteLength(body)});
 res.end(head?undefined:body);
}

export async function startFreshStageSmoke(config,{
 openPool=openNativePool,verifyDatabase=verifyFreshStageAppDatabase,createListener=createServer
}={}){
 if(config?.purpose!==purpose||Reflect.ownKeys(config).some(key=>!['purpose','database'].includes(key)))throw fail('SQL_FRESH_STAGE_PROFILE_REQUIRED');
 const database=freshDatabase(config.database);
 const scope=Object.freeze({purpose,storage:'postgres',appReady:false,productionReady:false,workersEnabled:false,providersEnabled:false});
 let pool,server,shutdown,ready=false;
 async function close(){
  if(!shutdown)shutdown=(async()=>{
   ready=false;
   if(server?.listening)await new Promise(resolve=>{
    const deadline=setTimeout(()=>server.closeAllConnections(),5000);deadline.unref();
    server.close(()=>{clearTimeout(deadline);resolve();});server.closeIdleConnections();
   });
   await pool?.end();
  })();
  return shutdown;
 }
 try{
  pool=await openPool(database);
  await verifyDatabase(pool,database);
  server=createListener(async(req,res)=>{
   const head=req.method==='HEAD';
   if(req.headers.origin!==undefined)return result(res,403,{status:'origin-not-approved',...scope},head);
   if(!head&&req.method!=='GET')return result(res,405,{status:'method-not-allowed',...scope},head);
   if(req.url==='/health')return result(res,200,{status:'ok',...scope},head);
   if(req.url==='/ready'){
    try{if(!ready)throw fail('SQL_FRESH_STAGE_NOT_READY');await pool.query('SELECT 1');
     return result(res,200,{status:'ready-for-smoke-only',...scope},head);
    }catch{return result(res,503,{status:'unavailable',...scope},head);}
   }
   return result(res,501,{status:'app-workflows-held',...scope},head);
  });
  server.requestTimeout=10000;server.headersTimeout=5000;
  await new Promise((resolve,reject)=>{
   server.once('error',reject);
   server.listen(freshPort,'127.0.0.1',()=>{server.off('error',reject);resolve();});
  });
  ready=true;
  return Object.freeze({address:server.address(),close,...scope});
 }catch(error){await close().catch(()=>{});throw error;}
}
