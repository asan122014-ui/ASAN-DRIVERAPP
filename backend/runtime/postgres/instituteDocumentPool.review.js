// Preflight for the dedicated Institute document login. This module does not
// activate the feature or provision the role or provider credentials.
import {nativePoolOptions,verifyNativeProductionDatabase} from './nativePool.js';
import {verifyInstituteBridgeHistory} from './instituteBridgeLedger.js';
import {instituteDriverDocumentAclSql,enrollmentNoRawSql} from './instituteEnrollmentMigrationPlan.review.mjs';

const database='asanrides_prod';
const role='asanrides_doc_exec';
const fault=code=>Object.assign(new Error(code),{code});
const signatures=Object.freeze([
 'asan_private_docs.reserve_institute_document(text,text,text,bigint,bigint,text,uuid,text)',
 'asan_private_docs.claim_institute_document(text,text,text,bigint,bigint,text,uuid,uuid)',
 'asan_private_docs.finalize_institute_document(text,text,text,bigint,bigint,text,uuid,uuid,text)',
 'asan_private_docs.read_institute_document_key(text,text,text,bigint,bigint,text,text)'
]);

export const documentAclQuery='WITH expected(oid) AS ('+
 'SELECT to_regprocedure(name)::oid FROM unnest($1::text[]) AS item(name)) SELECT '+
 " EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname='asanrides_doc_exec' AND r.rolcanlogin "+
 " AND NOT(r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls) "+
 " AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)) "+
 " AND EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname='asanrides_doc_definer' AND NOT(r.rolcanlogin OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)) "+
 " AND has_schema_privilege('asanrides_doc_exec','asan_private_docs','USAGE') "+
 " AND NOT has_schema_privilege('asanrides_doc_exec','asan_private_docs','CREATE') "+
 " AND NOT has_schema_privilege('asanrides_doc_exec','asan_app','USAGE,CREATE') "+
 " AND NOT has_database_privilege('asanrides_doc_exec',current_database(),'CREATE') "+
 " AND (SELECT count(*) FROM expected e JOIN pg_proc p ON p.oid=e.oid "+
 " WHERE p.prosecdef AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='asanrides_doc_definer') "+
 " AND has_function_privilege('asanrides_doc_exec',p.oid,'EXECUTE') "+
 " AND NOT has_function_privilege('asanrides_prod_app',p.oid,'EXECUTE') "+
 " AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a "+
 " WHERE a.privilege_type='EXECUTE' AND a.grantee NOT IN(p.proowner,(SELECT oid FROM pg_roles WHERE rolname='asanrides_doc_exec'))))=4 "+
 " AND NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace "+
 " WHERE n.nspname='asan_private_docs' AND has_function_privilege('asanrides_doc_exec',p.oid,'EXECUTE') "+
 " AND p.oid NOT IN(SELECT oid FROM expected WHERE oid IS NOT NULL)) "+
 " AND NOT EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace "+
 " WHERE n.nspname IN('asan_app','asan_private_docs','migration_backup') AND t.relkind IN('r','p','v','m','f') AND "+
 " (has_table_privilege('asanrides_doc_exec',t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') "+
 " OR has_any_column_privilege('asanrides_doc_exec',t.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) AS ready";

export async function assertInstituteDocumentAcl(client){
 const result=await client.query(documentAclQuery,[signatures]);
 if(result.rows.length!==1||result.rows[0].ready!==true)throw fault('SQL_INSTITUTE_DOCUMENT_EXECUTE_ONLY_REQUIRED');
}

export async function instituteDocumentPoolOptions({sharedDatabase,connectionString}={}){
 const {expectedHost,expectedDatabase,expectedRole,caPath,expectedCaSha256,productionRelayPort,maxConnections}=sharedDatabase??{};
 let url;try{url=new URL(connectionString);}catch{throw fault('SQL_INSTITUTE_DOCUMENT_DB_CONFIGURATION_INVALID');}
 if(expectedDatabase!==database||expectedRole!=='asanrides_prod_app'||!/^asanrides-hyderabad\.[a-z0-9]+\.ap-south-2\.rds\.amazonaws\.com$/.test(expectedHost??'')||
    url.hostname!==expectedHost||url.username!==role||url.pathname!=='/'+database||url.search||url.hash||
    !['','5432'].includes(url.port)||!url.password||!caPath||!/^[a-f0-9]{64}$/.test(expectedCaSha256??'')||
    !Number.isInteger(productionRelayPort)||productionRelayPort<1024||productionRelayPort>65535||
    !Number.isInteger(maxConnections)||maxConnections<1||maxConnections>4)throw fault('SQL_INSTITUTE_DOCUMENT_DB_CONFIGURATION_INVALID');
 // Validate the original, exact RDS endpoint and CA first. Redirect only
 // the TCP connection, never the pinned TLS hostname or certificate verifier.
 const options=await nativePoolOptions({connectionString,expectedHost,expectedDatabase,caPath,expectedCaSha256,maxConnections:1});
 url.hostname='127.0.0.1';url.port=String(productionRelayPort);
 return {...options,connectionString:url.href,application_name:'asanrides-institute-documents'};
}

export async function prepareDedicatedInstituteDocumentPool(input){
 const options=await instituteDocumentPoolOptions(input);
 const sharedPool=input?.sharedPool;
 if(typeof sharedPool?.connect!=='function')throw fault('SQL_INSTITUTE_DOCUMENT_LEDGER_REQUIRED');
 await verifyNativeProductionDatabase(sharedPool,input.sharedDatabase);
 const source=await sharedPool.connect();
 try{
  await source.query('BEGIN READ ONLY');
  const {rows}=await source.query('SELECT name,ordinal,digest FROM asan_app.runtime_migrations ORDER BY ordinal');
  if(!['institute-enrollment-documents-17','website-enquiries-18','direct-school-offers-19','parent-child-deletion-20','daily-ride-attendance-21','nearby-captain-dispatch-22','manual-wallet-23','school-renewals-24','cashfree-25'].includes(await verifyInstituteBridgeHistory(rows)))throw fault('SQL_INSTITUTE_DOCUMENT_LEDGER_REQUIRED');
  const acl=(await source.query(instituteDriverDocumentAclSql())).rows[0];
  const raw=(await source.query(enrollmentNoRawSql)).rows[0];
  if(acl?.signature_ready!==true||raw?.no_raw!==true)throw fault('SQL_INSTITUTE_ENROLLMENT_DOCUMENT_ACL_REQUIRED');
  await source.query('ROLLBACK');
 }catch(error){await source.query('ROLLBACK').catch(()=>{});throw error;}finally{source.release();}
 const {Pool}=await import('pg');
 const pool=new Pool(options);
 pool.on('error',()=>{});
 try{
  const client=await pool.connect();
  try{
   await client.query('BEGIN READ ONLY');
   const {rows}=await client.query("SELECT current_database()='asanrides_prod' AND current_user='asanrides_doc_exec' AND session_user=current_user AND current_setting('server_version_num')::integer>=170000 AND EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl) AS ready");
   if(rows.length!==1||rows[0].ready!==true)throw fault('SQL_INSTITUTE_DOCUMENT_DB_IDENTITY_REQUIRED');
   await assertInstituteDocumentAcl(client);
   await client.query('ROLLBACK');
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
 }catch(error){await pool.end().catch(()=>{});throw error;}
 let closing;
 return Object.freeze({pool,close:()=>closing??=pool.end(),readback:Object.freeze({database,role,strictTls:true,executeOnly:true,exactLedger:true})});
}
