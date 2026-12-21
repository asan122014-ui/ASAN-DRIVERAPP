// SQL builder only. Does not read credentials or open any database connections.
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {instituteBridgeManifest,instituteEnrollmentDocumentMigrationPin as pin} from './instituteBridgeLedger.js';

const app='asanrides_prod_app',doc='asanrides_doc_exec';
const signature='asan_private_docs.verify_institute_driver_documents(text,text,text,bigint,bigint,jsonb)';
const literal=value=>"'"+String(value).replaceAll("'","''")+"'";

export function instituteDriverDocumentAclSql(){
 return "SELECT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid=to_regprocedure("+literal(signature)+")"+
  " AND p.prosecdef AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='asanrides_doc_definer')"+
  " AND has_function_privilege('"+app+"',p.oid,'EXECUTE') AND NOT has_function_privilege('"+doc+"',p.oid,'EXECUTE')"+
  " AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.privilege_type='EXECUTE'"+
  " AND a.grantee NOT IN(p.proowner,(SELECT oid FROM pg_roles WHERE rolname='"+app+"'))))"+
  " AND EXISTS(SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid=n.nspowner WHERE n.nspname='asan_private_docs' AND r.rolname='asanrides_doc_definer')"+
  " AND EXISTS(SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.oid=to_regprocedure('asan_private_docs.lock_institute_document_writer(text,text,text,bigint,bigint)') AND NOT p.prosecdef AND r.rolname='asanrides_doc_definer')"+
  " AND has_schema_privilege('asanrides_doc_definer','asan_app','USAGE')"+
  " AND EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='asan_app' AND t.relname='institute_enrollment_upload_reservations' AND has_column_privilege('asanrides_doc_definer',t.oid,'asset_id','SELECT') AND has_column_privilege('asanrides_doc_definer',t.oid,'institute_id','SELECT') AND has_column_privilege('asanrides_doc_definer',t.oid,'field','SELECT'))"+
  " AND has_schema_privilege('"+app+"','asan_private_docs','USAGE')"+
  " AND NOT has_schema_privilege('"+app+"','asan_private_docs','CREATE')"+
  " AND NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace"+
  " WHERE n.nspname='asan_private_docs' AND p.oid<>to_regprocedure("+literal(signature)+") AND has_function_privilege('"+app+"',p.oid,'EXECUTE'))"+
  " AS signature_ready";
}
export const enrollmentNoRawSql=
 "SELECT NOT EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace"+
 " WHERE ((n.nspname='asan_private_docs' AND t.relkind IN('r','p','v','m','f'))"+
 " OR t.oid IN(to_regclass('asan_app.instituteenrollmentassets'),to_regclass('asan_app.institute_enrollment_upload_reservations')))"+
 " AND (has_table_privilege('"+app+"',t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')"+
 " OR has_any_column_privilege('"+app+"',t.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) AS no_raw";

export async function instituteEnrollmentMigrationPlan(){
 const manifest=await instituteBridgeManifest();
 const migration=(await readFile(new URL('../../persistence/postgres/migrations/'+pin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(createHash('sha256').update(migration).digest('hex')!==pin.digest)throw new Error('Unpinned Institute document migration');
 const actual="(SELECT jsonb_agg(jsonb_build_array(ordinal,name,digest) ORDER BY ordinal) FROM asan_app.runtime_migrations)";
 const expected=rows=>literal(JSON.stringify(rows))+'::jsonb';
 const base=expected(manifest.schoolOffers),next=expected(manifest.instituteEnrollmentDocuments);
 const verify=" IF "+actual+" IS DISTINCT FROM "+next+" OR ("+instituteDriverDocumentAclSql()+") IS DISTINCT FROM true OR ("+enrollmentNoRawSql+") IS DISTINCT FROM true THEN RAISE EXCEPTION 'Institute document migration readback failed'; END IF;";
 const identity=" IF current_database()<>'asanrides_prod' OR current_user<>'postgres' OR NOT EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl) THEN RAISE EXCEPTION 'Wrong Institute document migration connection'; END IF;";
 const baseGuard=[
  " IF "+actual+" IS DISTINCT FROM "+base+" OR to_regprocedure("+literal(signature)+") IS NOT NULL",
  " OR (SELECT count(*) FROM pg_roles WHERE rolname IN('"+app+"','"+doc+"') AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls)<>2",
  " OR EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename IN('"+app+"','"+doc+"'))",
  " OR EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles u ON u.oid=m.member WHERE r.rolname='asanrides_doc_definer' AND u.rolname='postgres')",
  " OR ("+enrollmentNoRawSql+") IS DISTINCT FROM true THEN RAISE EXCEPTION 'Wrong Institute document migration baseline'; END IF;"
 ].join('\n');
 const append="INSERT INTO asan_app.runtime_migrations(ordinal,name,digest) VALUES("+pin.ordinal+","+literal(pin.name)+","+literal(pin.digest)+");";
 const begin="SET LOCAL lock_timeout='5s';\nSET LOCAL statement_timeout='30s';";
 const body="DO $identity$ BEGIN\n"+identity+"\nEND $identity$;\n";
 const check="DO $check$ BEGIN\n"+verify+"\nEND $check$;\n";
 return Object.freeze({
  applySql:"BEGIN ISOLATION LEVEL SERIALIZABLE;\n"+begin+"\n"+body+"LOCK TABLE asan_app.runtime_migrations IN SHARE ROW EXCLUSIVE MODE;\nDO $base$ BEGIN\n"+baseGuard+"\nEND $base$;\n"+migration+"\n"+append+"\n"+check+"COMMIT;\n",
  readbackSql:"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n"+begin+"\n"+body+check+"SELECT 'INSTITUTE_ENROLLMENT_DOCUMENT_ACL_EXACT' AS result;\nROLLBACK;\n"
 });
}
