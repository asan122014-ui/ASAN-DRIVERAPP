import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import express from 'express';
import sharp from 'sharp';
import {S3Client,GetObjectCommand,PutObjectCommand} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';
import {attachPostgresFeatures} from '../persistence/postgres/features.js';
import {createInstituteRecords} from '../persistence/postgres/instituteRecords.js';
import {mountStagingManagement} from '../runtime/postgres/management.js';
import {createRenderInstituteDocumentsPlan} from '../runtime/postgres/renderInstituteDocuments.js';
import {createInstituteDocumentNativeAdapters} from '../persistence/postgres/instituteDocumentNativeAdapters.js';
import {createInstituteConditionalUpload} from '../services/instituteEnrollmentPrivateStorage.js';
import {instituteBridgeManifest,verifyInstituteBridgeHistory} from '../runtime/postgres/instituteBridgeLedger.js';
import {instituteEnrollmentMigrationPlan} from '../runtime/postgres/instituteEnrollmentMigrationPlan.review.mjs';

if(!process.env.ASAN_REHEARSAL_PGLITE)throw Error('Select the installed embedded PostgreSQL dependency.');
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
const sqlFile=id=>readFile(new URL('../persistence/postgres/migrations/'+id+'.sql',import.meta.url),'utf8');
const oid=n=>String(n).padStart(24,'0');
const docs='/api/institute/enrollment/documents';
const bucket='fictional-institute-qa',endpoint='https://'+'c'.repeat(32)+'.r2.cloudflarestorage.com';

for (const tenantScope of ['canary','managed-institutes']) test('fictional Institute files: '+tenantScope,async t=>{
 const multi=tenantScope==='managed-institutes';
 const db=new PGlite(),app=express(),disabled=express();
 const oidSchool=oid(1),otherSchool=oid(2),admin=oid(11),manager=oid(12),outsider=oid(13),accounts=oid(14);
 let server,disabledServer,authSetup,barrier=Promise.resolve(),writes=0,signs=0,providerFailure=false;
 const objects=new Map();
 const pool={
  async query(...args){await barrier;return db.query(...args);},
  async connect(){const prior=barrier;let release;barrier=new Promise(r=>release=r);await prior;
   return {query:(...args)=>db.query(...args),release};}
 };
 const documentPool={async connect(){
  const connection=await pool.connect();
  return {async query(text,args){
   // Model a dedicated EXECUTE-only connection per transaction.
   if(text==='BEGIN'){await connection.query(text,args);await connection.query('SET LOCAL ROLE asanrides_doc_exec');return;}
   return connection.query(text,args);
  },release:connection.release};
 }};
 class FakePrivateBucket {
  constructor(options){assert.equal(options.endpoint,endpoint);assert.equal(options.maxAttempts,1);}
  async send(command,{abortSignal}){
   writes++;const p=command.input;
   assert.equal(p.Bucket,bucket);assert.equal(p.IfNoneMatch,'*');assert.equal(p.CacheControl,'private, no-store');
   assert.equal(p.ContentType,'image/jpeg');assert.equal(abortSignal.aborted,false);
   assert.equal(p.Body[0],255);assert.equal(p.Body[1],216);
   assert.match(p.Key,new RegExp('^asan/institute-enrollment/'+(multi?'(?:'+oidSchool+'|'+otherSchool+')':oidSchool)+'/[a-f0-9]{24}\\.jpg$'));
   if(providerFailure)return {$metadata:{httpStatusCode:200,attempts:2},ETag:'uncertain'};
   assert.equal(objects.has(p.Key),false);
   objects.set(p.Key,Buffer.from(p.Body));
   return {$metadata:{httpStatusCode:200,attempts:1},ETag:'fictional-object'};
  }
 }
 const sdkRead=new S3Client({endpoint,region:'auto',forcePathStyle:true,followRegionRedirects:false,maxAttempts:1,retryMode:'standard',requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED',
  credentials:{accessKeyId:'SYNTHETICONLY',secretAccessKey:'SYNTHETIC-FIXTURE-NOT-A-SECRET'},
  requestHandler:{handle(){throw Error('No provider network is permitted.');}}
 });
 try{
  assert.deepEqual(createRenderInstituteDocumentsPlan({ASAN_PRODUCTION_INSTITUTE_DOCUMENTS:'disabled'}),{});
  assert.throws(()=>createRenderInstituteDocumentsPlan({ASAN_PRODUCTION_INSTITUTE_DOCUMENTS:'enabled'}),{code:'SQL_INSTITUTE_DOCUMENT_CONFIGURATION_INVALID'});
  assert.equal((await db.query('select current_database() as db')).rows[0].db,'template1');
  for(const name of ['001-operational-schema','004-worker-runtime','005-authentication'])await db.exec(await sqlFile(name));
  await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN');
  // Embedded fixture only; retain every ACL, function, role, and database-state
  // guard. The isolated fixture has no TLS transport and is not asanrides_prod.
  const migration=(await sqlFile('018-institute-private-document-boundary')).replaceAll('\r\n','\n');
  assert.equal(migration.split('\n').filter(line=>!line.trim().startsWith('--')&&line.includes('pg_stat_ssl')).length,4);
  const local=migration.replaceAll("current_database()<>'asanrides_prod'","current_database()<>'template1'")
   .replace(" OR NOT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false)\n","")
   .replaceAll("    OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)\n","")
   .replace("   OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)\n","");
  assert.ok(!local.split('\n').some(line=>!line.trim().startsWith('--')&&line.includes('pg_stat_ssl')));
  await db.exec(local);
  for(const [n,name,id] of [[1,'Fictional Institute',oidSchool],[2,'Other Fictional Institute',otherSchool]]){
   await db.query('INSERT INTO asan_app.institutes("_id",name,code,"adminEmail","driverPrefix","managedEnrollmentEnabled") VALUES($1,$2,$3,$4,$5,true)',[id,name,'SCHOOL'+n,'school'+n+'@example.test','QA'+n]);
  }
  for(const [id,role,index] of [[admin,'Institute Admin',1],[manager,'Transport Manager',1],[outsider,'Institute Admin',2],[accounts,'Accounts/Admin Staff',1]]){
   await db.query('INSERT INTO asan_app.institute_users("_id",name,email,password,role,"instituteName","instituteCode") VALUES($1,$2,$3,$4,$5,$6,$7)',
     [id,'Fictional Staff','staff'+id+'@example.test','not-a-password',role,index===1?'Fictional Institute':'Other Fictional Institute','SCHOOL'+index]);
  }
  const bundle=attachPostgresFeatures(app,pool,{auth:{sessions:{secret:Buffer.alloc(32,42),installInstituteDocumentSessionConfig:v=>authSetup=v},
    otp:{secret:Buffer.alloc(32,43),deliver(){throw Error('No email delivery permitted.');}}}});
  const sessions=bundle.auth.sessions;
  const issue=async accountId=>(await sessions.issueAccess({kind:'institute',accountId})).token;
  const owner=await issue(admin),transport=await issue(manager),other=await issue(outsider),finance=await issue(accounts);
  const adapters=createInstituteDocumentNativeAdapters({documentPool,sharedPool:pool,...authSetup,endpoint,bucket,tenantScope,canaryTenantId:multi?undefined:oidSchool,
   signGetObject:async({key,tenantId,expiresIn,responseCacheControl,responseContentType})=>{
    signs++;assert.ok(objects.has(key));assert.equal(key.split('/')[2],tenantId);
    return getSignedUrl(sdkRead,new GetObjectCommand({Bucket:bucket,Key:key,ResponseCacheControl:responseCacheControl,ResponseContentType:responseContentType}),{expiresIn});
   }});
  const writer=createInstituteConditionalUpload({store:adapters.store,S3Client:FakePrivateBucket,PutObjectCommand,endpoint,bucket,
   credentialsProvider:()=>{throw Error('Fake bucket uses no credentials.');}});
  const restrictedEnrollmentPool={
   query:(...args)=>pool.query(...args),
   async connect(){
    const c=await pool.connect();
    return {async query(text,args){
     let result;try{result=await c.query(text,args);}
     catch(error){console.error('Fictional enrollment SQL:',error.code,error.message);throw error;}
     if(text==='BEGIN')await c.query('SET LOCAL ROLE asanrides_prod_app');
     return result;
    },release:c.release};
   }
  };
  app.use(express.json({limit:'128kb'}));
  disabled.use(express.json({limit:'128kb'}));
  const enrolledBundle={...bundle,instituteRecords:createInstituteRecords(restrictedEnrollmentPool)};
  mountStagingManagement(app,enrolledBundle,{instituteDocuments:{enabled:true,service:{upload:writer.upload,read:adapters.read,verifyEnrollment:adapters.verifyEnrollment},readOrigin:endpoint}});
  mountStagingManagement(disabled,enrolledBundle);
  const listen=async application=>{const s=createServer(application);s.listen(0,'127.0.0.1');await once(s,'listening');return s;};
  server=await listen(app);disabledServer=await listen(disabled);
  const url=s=>'http://127.0.0.1:'+s.address().port;
  const request=(path,token,opts={},host=server)=>fetch(url(host)+path,{...opts,headers:token?{Authorization:'Bearer '+token}:{}});
  const photo=await sharp({create:{width:8,height:8,channels:3,background:'white'}}).png().toBuffer();
  const form=(bytes=photo,field='licenseFront')=>{const body=new FormData();body.set('field',field);body.set('image',new Blob([bytes],{type:'image/png'}),'fictional.png');return {method:'POST',body};};
  let asset;
  await t.test('disabled route never writes; only the correct Institute Admin can upload',async()=>{
   assert.equal((await request(docs,owner,form(),disabledServer)).status,503);
   assert.equal((await request(docs,null,form())).status,401);
   assert.equal((await request(docs,transport,form())).status,403);
   if(!multi)assert.equal((await request(docs,other,form())).status,403);
   assert.equal((await request(docs,owner,form(Buffer.from('not an image')))).status,400);
   assert.equal(writes,0);
   const uploaded=await request(docs,owner,form());
   assert.equal(uploaded.status,201,await uploaded.clone().text());
   asset=await uploaded.json();assert.deepEqual(Object.keys(asset).sort(),['field','id','name']);
   assert.equal(asset.field,'licenseFront');assert.equal(writes,1);
   assert.equal(objects.size,1);
  });
  await t.test('same-Institute Admin and Transport Manager get a private 60-second link',async()=>{
   for(const bearer of [owner,transport]){
    const result=await request(docs+'/'+asset.id,bearer);
    assert.equal(result.status,200,await result.clone().text());
    assert.equal(result.headers.get('cache-control'),'private, no-store');
    assert.equal(result.headers.get('referrer-policy'),'no-referrer');
    const signed=new URL((await result.json()).url);
    assert.equal(signed.origin,endpoint);
    assert.equal(signed.searchParams.get('X-Amz-Expires'),'60');
    assert.equal(signed.pathname,'/'+bucket+'/asan/institute-enrollment/'+oidSchool+'/'+asset.id+'.jpg');
   }
   assert.equal((await request(docs+'/'+asset.id,finance)).status,403);
   assert.equal((await request(docs+'/'+asset.id,other)).status,multi?404:403);
   assert.equal((await request(docs+'/'+oid(123),owner)).status,404);
   assert.equal((await request(docs+'/'+asset.id,owner,{method:'HEAD'})).status,405);
   assert.equal(signs,2);
  });
  if(multi)await t.test('second school uploads and opens its own JPEG, both cross-school reads fail',async()=>{
   const secondPhoto=await sharp({create:{width:8,height:8,channels:3,background:'black'}}).png().toBuffer();
   const uploaded=await request(docs,other,form(secondPhoto));
   assert.equal(uploaded.status,201,await uploaded.clone().text());
   const second=await uploaded.json();
   assert.notEqual(second.id,asset.id);
   assert.equal((await request(docs+'/'+second.id,owner)).status,404);
   const opened=await request(docs+'/'+second.id,other);
   assert.equal(opened.status,200,await opened.clone().text());
   const actual=new URL((await opened.json()).url);
   const key='asan/institute-enrollment/'+otherSchool+'/'+second.id+'.jpg';
   assert.equal(actual.pathname,'/'+bucket+'/'+key);
   assert.equal(actual.searchParams.get('X-Amz-Expires'),'60');
   assert.notDeepEqual(objects.get(key),objects.get('asan/institute-enrollment/'+oidSchool+'/'+asset.id+'.jpg'));
   assert.equal(objects.size,2);assert.equal(writes,2);assert.equal(signs,3);
  });
  await t.test('an uncertain PUT never publishes an asset',async()=>{
   providerFailure=true;
   assert.equal((await request(docs,owner,form())).status,503);
   assert.equal(objects.size,multi?2:1);
   assert.equal((await db.query('SELECT count(*)::int AS n FROM asan_app.instituteenrollmentassets')).rows[0].n,multi?2:1);
  });
  await t.test('revocation stops link issuance and private roles cannot read raw tables',async()=>{
   await db.query('UPDATE asan_app.authsessions SET "revokedAt"=now() WHERE "accountId"=$1',[manager]);
   assert.equal((await request(docs+'/'+asset.id,transport)).status,401);
   assert.equal(signs,multi?3:2);
   for(const role of ['asanrides_doc_exec','asanrides_prod_app']){
    await db.exec('BEGIN;SET LOCAL ROLE '+role);
    try{await assert.rejects(db.query('SELECT * FROM asan_app.instituteenrollmentassets'),{code:'42501'});}
    finally{await db.exec('ROLLBACK');}
   }
  });
  if(multi)await t.test('review verifier accepts seven own assets and rejects foreign, mismatched, unfinished and revoked sets',async()=>{
   const {schoolOffers}=await instituteBridgeManifest();
   const plan=await instituteEnrollmentMigrationPlan();
   const localize=sql=>sql.replace("current_database()<>'asanrides_prod'","current_database()<>'template1'")
    .replace(' OR NOT EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)','');
   const localApply=localize(plan.applySql),localReadback=localize(plan.readbackSql);
   assert.ok(!localApply.includes('pg_stat_ssl')&&!localReadback.includes('pg_stat_ssl'));
   await db.exec('CREATE TABLE IF NOT EXISTS asan_app.runtime_migrations (ordinal integer PRIMARY KEY,name text NOT NULL,digest text NOT NULL)');
   for(const [o,n,d] of schoolOffers)await db.query('INSERT INTO asan_app.runtime_migrations(ordinal,name,digest) VALUES ($1,$2,$3)',[o,n,d]);
   const countLedger=async()=>(await db.query('SELECT count(*)::int AS n FROM asan_app.runtime_migrations')).rows[0].n;
   const history=async()=>verifyInstituteBridgeHistory((await db.query('SELECT ordinal,name,digest FROM asan_app.runtime_migrations ORDER BY ordinal')).rows);
   assert.equal(await history(),'school-offers-16');
   await assert.rejects(db.exec(plan.applySql),/wrong Institute document migration connection/i);
   await db.exec('ROLLBACK');
   await db.query('UPDATE asan_app.runtime_migrations SET digest=$1 WHERE ordinal=16',['0'.repeat(64)]);
   await assert.rejects(db.exec(localApply),/wrong Institute document migration baseline/i);
   await db.exec('ROLLBACK');
   assert.equal(await countLedger(),16);
   await db.query('UPDATE asan_app.runtime_migrations SET digest=$1 WHERE ordinal=16',[schoolOffers.at(-1)[2]]);
   await db.exec(localApply.replace(/COMMIT;\s*$/,'ROLLBACK;'));
   assert.equal(await history(),'school-offers-16');
   await db.exec(localApply);
   assert.equal(await history(),'institute-enrollment-documents-17');
   const report=await db.exec(localReadback);
   assert.ok(report.flatMap(x=>x.rows).some(row=>row.result==='INSTITUTE_ENROLLMENT_DOCUMENT_ACL_EXACT'));
   await db.exec('BEGIN; GRANT SELECT ON asan_app.instituteenrollmentassets TO asanrides_prod_app; COMMIT;');
   await assert.rejects(db.exec(localReadback),/Institute document migration readback failed/i);
   await db.exec('ROLLBACK; REVOKE SELECT ON asan_app.instituteenrollmentassets FROM asanrides_prod_app;');
   providerFailure=false;
   const fields=['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack'];
   const uploadSet=async token=>{
    const items={};
    for(const field of fields){
     const response=await request(docs,token,form(photo,field));
     assert.equal(response.status,201);
     items[field]=(await response.json()).id;
    }
    return items;
   };
   const first=await uploadSet(owner),second=await uploadSet(other);
   const ownerClaims=await authSetup.verifyInstituteClaims(owner),otherClaims=await authSetup.verifyInstituteClaims(other);
   async function verified(claims,items){
    await db.exec('BEGIN;SET LOCAL ROLE asanrides_prod_app');
    try{
     const {rows}=await db.query('SELECT asan_private_docs.verify_institute_driver_documents($1,$2,$3,$4,$5,$6::jsonb) AS ok',
      [claims.id,claims.instituteId,claims.sid,claims.sv,claims.exp,JSON.stringify(items)]);
     return rows[0].ok;
    }finally{await db.exec('ROLLBACK');}
   }
   assert.equal(await verified(ownerClaims,first),true);
   assert.equal(await verified(otherClaims,second),true);
   assert.equal(await verified(ownerClaims,{...first,idBack:second.idBack}),false);
   assert.equal(await verified(ownerClaims,{...first,idBack:oid(199)}),false);
   assert.equal(await verified(ownerClaims,{...first,idFront:first.idBack,idBack:first.idFront}),false);
   assert.equal(await verified(ownerClaims,{...first,idBack:first.idFront}),false);
   assert.equal(await verified(ownerClaims,{...first,extra:oid(200)}),false);
   // Fictional ACL only: allow ordinary enrollment work but NEVER raw asset
   // reads. The same authenticated HTTP routes and SQL writer run below.
   await db.exec(`GRANT USAGE ON SCHEMA asan_app TO asanrides_prod_app;
    GRANT EXECUTE ON FUNCTION asan_app.geo_point(jsonb) TO asanrides_prod_app;
    GRANT INSERT ON asan_app.admin_activity_events TO asanrides_prod_app;
    GRANT SELECT,UPDATE ON asan_app.institute_users,asan_app.institutes,asan_app.active_drivers TO asanrides_prod_app;
    GRANT SELECT,INSERT,UPDATE ON asan_app.drivers,asan_app.notifications,asan_app.institute_records TO asanrides_prod_app;
    UPDATE asan_app.institutes SET location='{"lat":17.4,"lng":78.4,"address":"Fictional Campus"}'::jsonb;`);
   const driverRow=(n,documents)=>({kind:'driver',name:'Fictional Captain',email:'fixture-captain-'+n+'@example.test',phone:'900000000'+n,
    address:'Fictional address',vehicleNumber:'TS09AB000'+n,vehicleType:'Van',licenseNumber:'TS092020001234'+n,documents});
   const submit=(path,token,rows,host=server)=>fetch(url(host)+'/api/institute/enrollment/'+path,{method:'POST',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({rows})});
   const enrolled=async()=>(await db.query("SELECT email,\"instituteId\",\"licenseFront\",\"idBack\" FROM asan_app.drivers WHERE email LIKE 'fixture-captain-%' ORDER BY email")).rows;
   assert.equal((await submit('commit',owner,[driverRow(1,first)],disabledServer)).status,503);
   let response=await submit('preview',owner,[driverRow(1,first)]);
   assert.equal(response.status,200,await response.clone().text());
   assert.equal((await enrolled()).length,0);
   response=await submit('commit',owner,[driverRow(1,first),driverRow(3,{...first,idBack:second.idBack})]);
   assert.equal(response.status,400,await response.clone().text());
   assert.equal((await enrolled()).length,0);
   for(const [token,n,docs] of [[owner,1,first],[other,2,second]]){
    response=await submit('commit',token,[driverRow(n,docs)]);
    assert.equal(response.status,200,await response.clone().text());
   }
   const savedDrivers=await enrolled();
   assert.deepEqual(savedDrivers.map(r=>r.instituteId),[oidSchool,otherSchool]);
   assert.deepEqual(savedDrivers.map(r=>r.licenseFront),[first,second].map(r=>'/api/institute/enrollment/documents/'+r.licenseFront));
   assert.deepEqual(savedDrivers.map(r=>r.idBack),[first,second].map(r=>'/api/institute/enrollment/documents/'+r.idBack));

   await db.query('UPDATE asan_app.instituteenrollmentassets SET "cleanupPending"=true WHERE "_id"=$1',[first.idBack]);
   assert.equal(await verified(ownerClaims,first),false);
   await db.query('UPDATE asan_app.authsessions SET "revokedAt"=now() WHERE "_id"=$1',[otherClaims.sid]);
   assert.equal(await verified(otherClaims,second),false);
   await db.exec('BEGIN;SET LOCAL ROLE asanrides_prod_app');
   try{await assert.rejects(db.query('SELECT * FROM asan_app.instituteenrollmentassets'),{code:'42501'});}
   finally{await db.exec('ROLLBACK');}
  });
 }finally{
  for(const s of [server,disabledServer])if(s)await new Promise(r=>s.close(r));
  sdkRead.destroy();await db.close();
 }
});
