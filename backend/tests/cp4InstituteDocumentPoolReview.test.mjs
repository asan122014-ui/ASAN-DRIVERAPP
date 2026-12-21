import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {assertInstituteDocumentAcl,instituteDocumentPoolOptions} from '../runtime/postgres/instituteDocumentPool.review.js';
const { PGlite }=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
const refused={code:'SQL_INSTITUTE_DOCUMENT_EXECUTE_ONLY_REQUIRED'};
test('exact ACL accepts four document functions, rejects role drift',async()=>{
 const db=new PGlite();try{
  for(const file of ['001-operational-schema.sql','005-authentication.sql']){
   await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+file,import.meta.url),'utf8'));
  }
  await db.exec("CREATE ROLE asanrides_prod_app NOLOGIN NOINHERIT;");
  const migration=(await readFile(new URL('../persistence/postgres/migrations/018-institute-private-document-boundary.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
  assert.equal((await db.query('SELECT current_database() AS db')).rows[0].db,'template1');
  assert.equal(migration.split('\n').filter(line=>!line.trim().startsWith('--')&&line.includes('pg_stat_ssl')).length,4);
  const local=migration.replaceAll("current_database()<>'asanrides_prod'","current_database()<>'template1'")
   .replace(" OR NOT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false)\n","")
   .replaceAll("    OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)\n","")
   .replace("   OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)\n","");
  assert.ok(!local.split('\n').some(line=>!line.trim().startsWith('--')&&line.includes('pg_stat_ssl')));
  await db.exec(local);
  await assert.rejects(assertInstituteDocumentAcl(db),refused);
  await db.exec("ALTER ROLE asanrides_doc_exec LOGIN");
  await assertInstituteDocumentAcl(db);
  for(const unsafe of [
   'GRANT SELECT ON asan_app.institutes TO asanrides_doc_exec',
   'GRANT USAGE ON SCHEMA asan_app TO asanrides_doc_exec',
   'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA asan_private_docs TO PUBLIC',
   'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA asan_private_docs TO asanrides_prod_app',
   'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA asan_private_docs TO asanrides_doc_exec',
   'GRANT asanrides_prod_app TO asanrides_doc_exec',
   'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA asan_private_docs FROM asanrides_doc_exec'
  ]){
   await db.exec('BEGIN');
   try{await db.exec(unsafe);await assert.rejects(assertInstituteDocumentAcl(db),refused);}
   finally{await db.exec('ROLLBACK');}
  }
  await assertInstituteDocumentAcl(db);
 }finally{await db.close();}
});
test('pool rejects shared credentials, extra parameters and over-capacity before reading CA',async()=>{
 const host='asanrides-hyderabad.dummy.ap-south-2.rds.amazonaws.com';
 const sharedDatabase={expectedHost:host,expectedDatabase:'asanrides_prod',expectedRole:'asanrides_prod_app',caPath:'does-not-exist',expectedCaSha256:'a'.repeat(64),productionRelayPort:19123,maxConnections:4};
 for(const [user,suffix,maxConnections] of [['asanrides_prod_app','',4],['asanrides_doc_exec','?sslmode=disable',4],['asanrides_doc_exec','',5]]){
  await assert.rejects(instituteDocumentPoolOptions({sharedDatabase:{...sharedDatabase,maxConnections},connectionString:'postgres://'+user+':fixture@'+host+'/asanrides_prod'+suffix}),{code:'SQL_INSTITUTE_DOCUMENT_DB_CONFIGURATION_INVALID'});
 }
});
