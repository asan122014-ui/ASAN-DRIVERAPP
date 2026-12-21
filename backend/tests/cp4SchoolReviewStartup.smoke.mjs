import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {planSchoolReview,assertSchoolReviewAcl,createSchoolReviewSupervisor} from '../runtime/postgres/schoolReviewStartup.js';
import {instituteBridgeManifest,verifyInstituteBridgeHistory} from '../runtime/postgres/instituteBridgeLedger.js';

import {createInstituteRegistrationReview} from '../persistence/postgres/instituteRegistrationReview.js';

const envOff={};
assert.deepEqual(planSchoolReview(envOff),{enabled:false,mailEnabled:false});
assert.throws(()=>planSchoolReview({ASAN_SCHOOL_REVIEW_MAIL:'enabled'}),{code:'SQL_SCHOOL_REVIEW_FLAGS_INVALID'});
assert.throws(()=>planSchoolReview({ASAN_SCHOOL_REVIEW:'enabled',ASAN_PRODUCTION_INSTITUTE_INVITATIONS:'enabled'}),{code:'SQL_SCHOOL_REVIEW_UNVERIFIED_INVITATIONS_HELD'});
assert.deepEqual(planSchoolReview({ASAN_SCHOOL_REVIEW:'enabled'}),{enabled:true,mailEnabled:false});
assert.throws(()=>createSchoolReviewSupervisor({},planSchoolReview({ASAN_SCHOOL_REVIEW:'enabled'})),{code:'SQL_SCHOOL_REVIEW_MAIL_HELD'});
assert.throws(()=>planSchoolReview({ASAN_SCHOOL_REVIEW:'enabled',ASAN_SCHOOL_REVIEW_MAIL:'enabled'}),{code:'SQL_SCHOOL_REVIEW_MAIL_CONFIGURATION_INVALID'});
const fake=[];
const mail=planSchoolReview({ASAN_SCHOOL_REVIEW:'enabled',ASAN_SCHOOL_REVIEW_MAIL:'enabled',ASAN_SCHOOL_REVIEW_NOTIFY_EMAILS:'a@example.invalid,b@example.invalid'},
 {email:{sendEmail:async(body,key)=>{fake.push({body,key});return 'fake-provider-receipt';}},from:'noreply@example.invalid'});
assert.equal(fake.length,0);
const fifo=[],pool={query:async(sql,args)=>{fifo.push({sql,args});return {rows:sql.includes('RETURNING request_id')?[{request_id:'a'.repeat(24)}]:[]};}};
let scheduled,cleared=false;
const worker=createSchoolReviewSupervisor(pool,mail,{schedule:fn=>{scheduled=fn;return 1;},cancel:()=>{cleared=true;}});
assert.equal(fifo.length,0);worker.start();assert.equal(fifo.length,0);await scheduled();await worker.stop();
assert.equal(fake.length,1);assert.deepEqual(fake[0].body.to,['a@example.invalid','b@example.invalid']);assert.equal(cleared,true);

const manifest=await instituteBridgeManifest();
const row=([ordinal,name,digest])=>({ordinal,name,digest});
assert.equal(await verifyInstituteBridgeHistory(manifest.current.map(row)),'current-12');
assert.equal(await verifyInstituteBridgeHistory(manifest.successor.map(row)),'successor-13');
assert.equal(await verifyInstituteBridgeHistory(manifest.schoolReview.map(row)),'school-review-14');
assert.equal(await verifyInstituteBridgeHistory(manifest.checkout.map(row)),'checkout-15');
await assert.rejects(verifyInstituteBridgeHistory(manifest.checkout.map(row).map(x=>x.ordinal===15?{...x,digest:'x'.repeat(64)}:x)),{code:'SQL_STAGING_MIGRATION_DIGEST_MISMATCH'});
const tampered=manifest.schoolReview.map(row);tampered[13].digest='0'.repeat(64);
await assert.rejects(verifyInstituteBridgeHistory(tampered),{code:'SQL_STAGING_MIGRATION_DIGEST_MISMATCH'});

const pgModule=process.env.ASAN_REHEARSAL_PGLITE;
if(!pgModule)throw Error('Set ASAN_REHEARSAL_PGLITE for the isolated PostgreSQL grants verification.');
const {PGlite}=await import(pathToFileURL(pgModule).href);
const db=new PGlite();
try{
 await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN;');
 const baseSql=await readFile(new URL('../persistence/postgres/migrations/001-operational-schema.sql',import.meta.url),'utf8');
 await db.exec(baseSql);
 await db.exec('GRANT USAGE ON SCHEMA asan_app TO asanrides_prod_app; CREATE TABLE asan_app.runtime_migrations(ordinal int primary key,name text,digest text); GRANT SELECT ON asan_app.runtime_migrations TO asanrides_prod_app;');
 for(const row of manifest.successor)await db.query('INSERT INTO asan_app.runtime_migrations VALUES($1,$2,$3)',row);
 const fixture={connect:async()=>({release(){},query:(sql,args)=>sql.includes("current_database()='asanrides_prod'")
    ? db.query("SELECT current_user='asanrides_prod_app' AS ready") : db.query(sql,args)})};
 // The server identity/TLS was checked separately on AWS. Only this in-memory
 // fixture substitutes its database name, and exercises real ACLs and SQL.
 await db.exec('SET ROLE asanrides_prod_app;');
 await assert.rejects(assertSchoolReviewAcl(fixture),{code:'SQL_SCHOOL_REVIEW_MIGRATION_REQUIRED'});
 await db.exec('RESET ROLE;');
 const migration=await readFile(new URL('../persistence/postgres/migrations/019-institute-registration-review.sql',import.meta.url),'utf8');
 const localOnly=migration.replace(/DO \$school_review_gate\$[\s\S]*?\$school_review_gate\$;/,'');
 assert.notEqual(localOnly,migration);
 await db.exec(localOnly);
 await db.query('INSERT INTO asan_app.runtime_migrations VALUES($1,$2,$3)',manifest.schoolReview.at(-1));
 await db.exec('SET ROLE asanrides_prod_app;');
 await assertSchoolReviewAcl(fixture);
 const approvedOnly=createInstituteRegistrationReview({query:db.query.bind(db),connect:fixture.connect},
  {otp:{issue(){throw Error('rehearsal never sends OTP');},consume(){throw Error('rehearsal never consumes OTP');}}});
 await db.exec('BEGIN');
 assert.equal(await approvedOnly.resolveVerifiedOwner('fixture:pending',db),null);
 await db.exec('ROLLBACK');
 await db.exec('RESET ROLE; GRANT SELECT ON asan_app.institute_registration_requests TO asanrides_prod_app; SET ROLE asanrides_prod_app;');
 await assert.rejects(assertSchoolReviewAcl(fixture),{code:'SQL_SCHOOL_REVIEW_ACL_REQUIRED'});
 console.log('PASS default-off review and mail, fixture two-inbox delivery, exact migration ledger, true PostgreSQL scoped grants and overbroad-grant denial');
}finally{await db.close();}
