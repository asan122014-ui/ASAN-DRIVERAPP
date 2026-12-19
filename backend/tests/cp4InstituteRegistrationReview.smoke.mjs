import {startProductionPostgres} from '../runtime/postgres/runtime.js';
import {preparePostgresTracking} from '../persistence/postgres/trackingComposition.js';

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
const pgModule=process.env.ASAN_REHEARSAL_PGLITE;
if(!pgModule)throw Error('Set ASAN_REHEARSAL_PGLITE to the local PGlite module path. This smoke test uses a fresh in-memory DB.');
const {PGlite}=await import(pathToFileURL(pgModule).href);
import express from 'express';
import bcrypt from 'bcryptjs';
import {createHash} from 'node:crypto';
import {createInstituteRecords} from '../persistence/postgres/instituteRecords.js';
import {createInstituteRequestMailer,parseInstituteReviewRecipients} from '../persistence/postgres/instituteRegistrationReview.js';
import {mountStagingManagement} from '../runtime/postgres/management.js';
import {productionMigrationManifest} from '../runtime/postgres/manifest.js';
import {preparePostgresAuth} from '../persistence/postgres/authComposition.js';
import {createPostgresAuthSessions} from '../persistence/postgres/authSessionsCore.js';
import {createParentAuth} from '../persistence/postgres/parentAuth.js';
import {createPostgresDriverAuth,createPostgresDriverAuthRouter} from '../persistence/postgres/driverAuth.js';
const db = new PGlite(); let server;
const pool={query:(...a)=>db.query(...a),connect:async()=>({query:(...a)=>db.query(...a),release(){}})};
const issued=[]; let official=true;
try{
 await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN;');
 for(const m of await productionMigrationManifest())await db.exec(m.sql);
 await db.exec(await readFile(new URL('../runtime/postgres/instituteSelfSignupClaims.review.sql',import.meta.url),'utf8'));

 await db.exec(await readFile(new URL('../runtime/postgres/instituteRegistrationReview.review.sql',import.meta.url),'utf8'));
 const pw='Fictional-only-password!',ownerEmail='school-admin@fixture.example.invalid',desk='ops@fixture.example.invalid',desk2='review@fixture.example.invalid';
 const notificationEmails=[desk,desk2].join(',');
 assert.throws(()=>parseInstituteReviewRecipients(desk));assert.throws(()=>parseInstituteReviewRecipients(desk+','+desk));
 const ids={admin:'a'.repeat(24),reviewer:'b'.repeat(24)},pwHash=await bcrypt.hash(pw,10);
 for(const role of Object.keys(ids))await db.query('INSERT INTO asan_app.admins("_id",email,password,role) VALUES($1,$2,$3,$4)',[ids[role],role+'@fixture.example.invalid',pwHash,role==='admin'?'superadmin':'reviewer']);
 const box=new Map(),emailOut=[];
 const auth=preparePostgresAuth(pool,{sessions:{secret:Buffer.alloc(32,1)},otp:{secret:Buffer.alloc(32,2),deliver:async m=>{assert.ok(m.email.endsWith('@fixture.example.invalid'));box.set(m.email,m.code);return{accepted:true,id:'fixture-only'};}},staff:{registrationReview:true}},
  {createSessions:createPostgresAuthSessions,createParent:createParentAuth,createDriver:createPostgresDriverAuth,createDriverRouter:createPostgresDriverAuthRouter});
 const noExternal=async()=>{throw Error('External providers are forbidden in this fictional test');};
 const tracking={productionEnabled:true,photoStorage:{upload:noExternal,read:noExternal,remove:noExternal}};
 // Verify the actual production listener with all outbound integrations held.
 // Database permissions are independently checked against the real AWS schema.
 const origCutover=process.env.ASAN_POSTGRES_CUTOVER;
 process.env.ASAN_POSTGRES_CUTOVER='enabled'; // this isolated process, not Render
 let boot;
 try{
  boot=await startProductionPostgres({purpose:'production',host:'127.0.0.1',port:44919,origins:['https://institute.asanrides.com','https://admin.asanrides.com','https://localhost'],
   database:{expectedDatabase:'asanrides_prod',expectedRole:'asanrides_prod_app'},paymentEnv:{ASAN_PRODUCTION_DATABASE:'asanrides_prod',ASAN_LIVE_PAYMENTS:'disabled',ASAN_LIVE_PAYMENT_RECOVERY:'disabled'},
   schoolReview:{enabled:false,mailEnabled:false},tracking,
   auth:{sessions:{secret:Buffer.alloc(32,20)},otp:{secret:Buffer.alloc(32,21),deliver:noExternal},parent:{securityEmailFrom:'no-reply@fixture.example.invalid'}}},
   {openPool:async()=>({...pool,end:async()=>{}}),verifyDatabase:async()=>{}});
  assert.equal(boot.address.address,'127.0.0.1');
  const get=async(path,status)=>{
   const r=await fetch('http://127.0.0.1:44919'+path);const data=await r.json();
   assert.equal(r.status,status,path+' '+JSON.stringify(data));return data;
  };
  await get('/api/health',200);
  assert.equal((await get('/api/institute/auth/status',200)).schoolReviewAvailable,false);
  for(const p of ['/api/parent/me','/api/driver-auth/me','/api/admin-auth/me','/api/institute/auth/me','/api/institute/dashboard'])await get(p,401);
  for(const p of ['/api/institute/dashboard/legacy','/api/institute/live-tracking','/api/institute/live-map','/api/institute/records/Attendance'])await get(p,501);
 }finally{
  await boot?.close();
  if(origCutover===undefined)delete process.env.ASAN_POSTGRES_CUTOVER;else process.env.ASAN_POSTGRES_CUTOVER=origCutover;
 }
 const app=express();app.use(express.json());
 // Same production tracking-before-management order as the real listener.
 preparePostgresTracking(pool,{auth,config:tracking}).mount(app);
 auth.mount(app);
 mountStagingManagement(app,{auth,instituteRecords:createInstituteRecords(pool)});
 server=await new Promise((resolve,reject)=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));s.once('error',reject)});
 const base='http://127.0.0.1:'+server.address().port,school='/api/institute/auth',queue='/api/admin-auth/school-requests';
 const call=async(path,code,b,t)=>{
  const r=await fetch(base+path,{method:b?'POST':'GET',headers:{...(b?{'Content-Type':'application/json'}:{}),...(t?{'Authorization':'Bearer '+t}:{})},body:b?JSON.stringify(b):undefined});
  const body=await r.json();assert.equal(r.status,code,JSON.stringify(body));return body;
 };
 const form={name:'School Contact',contactName:'School Contact',schoolName:'Fictional Review Academy',schoolReference:'fixture:request',email:ownerEmail,instituteLocation:{lat:0,lng:0,address:'Fictional Campus'},role:'Institute Admin',password:pw};
 const status=await call(school+'/status',200);assert.equal(status.schoolReviewAvailable,true);
 await call(school+'/send-signup-otp',403,form);
 const otp1=await call(school+'/school-requests/send-otp',200,form);const correct=box.get(ownerEmail);
 await call(school+'/school-requests',400,{...form,challengeId:otp1.challengeId,otp:correct==='000000'?'000001':'000000'});
 const sent=await call(school+'/school-requests',201,{...form,challengeId:otp1.challengeId,otp:correct});assert.equal(sent.status,'pending');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM asan_app.institutes')).rows[0].n,0);
 await call(school+'/send-signup-otp',403,form);
 assert.equal(emailOut.length,0);
 const worker=createInstituteRequestMailer(pool,{notificationEmails,deliver:async m=>{emailOut.push(m);assert.deepEqual(m.to,[desk,desk2]);assert.ok(!m.text.includes(ownerEmail));assert.ok(!m.text.includes(pw));return {accepted:true,id:'fake-receipt'};}});
 assert.equal(await worker(),'sent');assert.equal(await worker(),'idle');assert.equal(emailOut.length,1);
 const signAdmin=async role=>{
  const email=role+'@fixture.example.invalid';
  const a=await call('/api/admin-auth/login',200,{email,password:pw});
  return (await call('/api/admin-auth/login',200,{email,password:pw,challengeId:a.challengeId,otp:box.get(email)})).token;
 };
 const reviewer=await signAdmin('reviewer'),admin=await signAdmin('admin');
 await call(queue,401);await call(queue,403,null,reviewer);
 const pending=await call(queue,200,null,admin);assert.equal(pending.data.length,1);assert.equal(pending.data[0].notificationStatus,'sent');
 const decide=queue+'/'+sent.requestId+'/decision';const approval={decision:'approved',contactVerified:true,note:'Fictional verification completed'};
 await call(decide,403,approval,reviewer);
 await call(decide,400,{...approval,contactVerified:false},admin);
 await call(decide,200,approval,admin);await call(decide,409,approval,admin);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM asan_app.institutes')).rows[0].n,0);
 await call(school+'/send-signup-otp',403,{...form,email:'different@fixture.example.invalid'});
 const otp2=await call(school+'/send-signup-otp',200,form);
 const newSchool=await call(school+'/signup',201,{...form,challengeId:otp2.challengeId,otp:box.get(ownerEmail)});
 const dash=await call('/api/institute/dashboard',200,null,newSchool.token);assert.match(dash.instituteCode,/^ASAN-[A-F0-9]{32}$/);
 const other={...form,schoolReference:'fixture:denied',schoolName:'Rejected Fixture',email:'rejected@fixture.example.invalid'};
 const otherOtp=await call(school+'/school-requests/send-otp',200,other);
 const rejected=await call(school+'/school-requests',201,{...other,challengeId:otherOtp.challengeId,otp:box.get(other.email)});
 await call(queue+'/'+rejected.requestId+'/decision',200,{decision:'rejected',note:'Fictional rejection'},admin);
 await call(school+'/send-signup-otp',403,other);
 const unknown=createInstituteRequestMailer(pool,{notificationEmails,deliver:async()=>{throw Error('simulated provider timeout');}});
 assert.equal(await unknown(),'uncertain');assert.equal(await unknown(),'idle');
 assert.equal(box.size,4);
 console.log('PASS school requests, simulated email queue, Super Admin approve/reject, no pre-approval account, blocked wrong email and final Institute dashboard');
} catch(e){console.error(e.stack??e.message);process.exitCode=1;} finally{if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await db.close();}
