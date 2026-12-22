import test from 'node:test';
import assert from 'node:assert/strict';
import {createRenderInstituteDocumentsPlan,assertReviewedInstituteDocumentActivation} from '../runtime/postgres/renderInstituteDocuments.js';
import {renderProductionConfig} from '../runtime/postgres/renderProductionStart.mjs';
import {startProductionPostgres} from '../runtime/postgres/runtime.js';

const service='srv-d6i0fghr0fns73b18v50';
const host='asanrides-hyderabad.fixture.ap-south-2.rds.amazonaws.com';
const api='https://asan-driverapp.onrender.com';
const env=Object.freeze({
 RENDER:'true',IS_PULL_REQUEST:'false',RENDER_SERVICE_TYPE:'web',RENDER_EXTERNAL_URL:api,
 RENDER_SERVICE_ID:service,ASAN_PRODUCTION_RENDER_SERVICE_ID:service,
 ASAN_POSTGRES_CUTOVER:'enabled',ASAN_PRODUCTION_TRANSPORT:'mtls-relay',PORT:'12345',
 ASAN_PRODUCTION_DATABASE:'asanrides_prod',ASAN_PRODUCTION_DATABASE_HOST:host,
 ASAN_PRODUCTION_DATABASE_URL:'postgresql://asanrides_prod_app:synthetic@'+host+'/asanrides_prod',
 ASAN_PRODUCTION_CA_PATH:'/never-read-test-certificate',ASAN_PRODUCTION_CA_SHA256:'1'.repeat(64),
 ASAN_PRODUCTION_ORIGINS:'https://parent.asanrides.com,https://admin.asanrides.com,https://institute.asanrides.com',
 ASAN_PRODUCTION_SESSION_KEY:'11'.repeat(32),ASAN_PRODUCTION_OTP_KEY:'22'.repeat(32),
 ASAN_PRODUCTION_CAPTAIN_REJECTION_KEY:'33'.repeat(32),
 ASAN_PRODUCTION_EMAIL_FROM:'Fixture <qa@example.test>',ASAN_PRODUCTION_RESEND_API_KEY:'SYNTHETIC_FIXTURE',
 ASAN_PRODUCTION_MAPS_API_KEY:'SYNTHETIC_FIXTURE',ASAN_TRIP_PHOTO_API_ORIGIN:api,
 R2_ACCOUNT_ID:'a'.repeat(32),R2_BUCKET_NAME:'fixture-trip-photos',
 R2_ACCESS_KEY_ID:'TRIPKEYONLYTEST1',R2_SECRET_ACCESS_KEY:'synthetic-trip-secret-only',
 ASAN_INSTITUTE_DOC_R2_ACCOUNT_ID:'b'.repeat(32),ASAN_INSTITUTE_DOC_R2_BUCKET_NAME:'asanrides-institute-documents',
 ASAN_INSTITUTE_DOC_R2_PUT_ACCESS_KEY_ID:'DOCUMENTWRITERTEST1',ASAN_INSTITUTE_DOC_R2_PUT_SECRET_ACCESS_KEY:'synthetic-document-writer',
 ASAN_INSTITUTE_DOC_R2_READ_ACCESS_KEY_ID:'DOCUMENTREADERTEST1',ASAN_INSTITUTE_DOC_R2_READ_SECRET_ACCESS_KEY:'synthetic-document-reader',
 ASAN_INSTITUTE_DOC_TENANT_SCOPE:'managed-institutes',ASAN_PRODUCTION_INSTITUTE_DOCUMENTS:'enabled',
 ASAN_PARENT_NOTIFICATION_WRITES:'enabled',ASAN_LIVE_PAYMENTS:'disabled',ASAN_LIVE_PAYMENT_RECOVERY:'disabled',
 ASAN_PRODUCTION_INSTITUTE_INVITATIONS:'disabled',ASAN_PRODUCTION_INSTITUTE_STAFF_INVITATIONS:'disabled',
 ASAN_SCHOOL_REVIEW:'enabled',ASAN_SCHOOL_REVIEW_MAIL:'disabled'
});
const rejectConfig={code:'SQL_INSTITUTE_DOCUMENT_CONFIGURATION_INVALID'};
const held={code:'SQL_INSTITUTE_DOCUMENT_ACTIVATION_HELD'};
const dummy=()=>{throw Error('No I/O allowed in this test');};

test('exact Render configuration allows notifications, school review, and a split 4+1 pool; invitations and payments stay off',()=>{
 const config=renderProductionConfig(env);
 assert.deepEqual(config.websiteEnquiries,{enabled:false});
 const websiteEnv={...env,ASAN_PRODUCTION_WEBSITE_ENQUIRIES:'enabled'};
 assert.throws(()=>renderProductionConfig(websiteEnv),{code:'SQL_WEBSITE_ENQUIRY_CONFIGURATION_INVALID'});
 const website=renderProductionConfig({...websiteEnv,ASAN_PRODUCTION_ORIGINS:env.ASAN_PRODUCTION_ORIGINS+',https://asanrides.com'});
 assert.equal(website.websiteEnquiries.enabled,true);
 assert.equal(typeof website.websiteEnquiries.send,'function');
 assert.equal(config.parentNotificationReads,true);assert.equal(config.parentNotificationWrites,true);
 assert.deepEqual(config.schoolReview,{enabled:true,mailEnabled:false});
 assert.equal(config.auth.staff.registrationReview,true);assert.equal(config.auth.staff.invitations,undefined);
 assert.equal(config.database.maxConnections,4);
 assert.equal(renderProductionConfig({...env,ASAN_PRODUCTION_INSTITUTE_DOCUMENTS:'disabled'}).database.maxConnections,5);
 assert.throws(()=>renderProductionConfig({...env,ASAN_PRODUCTION_INSTITUTE_INVITATIONS:'enabled'}),{code:'SQL_INSTITUTE_BRIDGE_FEATURES_HELD'});
 assert.throws(()=>renderProductionConfig({...env,ASAN_PRODUCTION_INSTITUTE_STAFF_INVITATIONS:'enabled'}),{code:'SQL_INSTITUTE_BRIDGE_FEATURES_HELD'});
 const live={...env,ASAN_LIVE_PAYMENTS:'enabled',ASAN_LIVE_PAYMENT_RECOVERY:'enabled'};
 assert.throws(()=>renderProductionConfig(live),{code:'SQL_LIVE_PAYMENT_CONFIGURATION_REQUIRED'});
 assert.throws(()=>renderProductionConfig({...live,ASAN_LIVE_PAYMENT_RECOVERY:'disabled'}),{code:'SQL_PRODUCTION_PAYMENT_MODE_REQUIRED'});
 const configured={...live,ASAN_LIVE_RAZORPAY_KEY_ID:'rzp_live_Fictional',ASAN_LIVE_RAZORPAY_KEY_SECRET:'synthetic-adapter-secret',ASAN_LIVE_RAZORPAY_WEBHOOK_SECRET:'x'.repeat(32),ASAN_LIVE_RAZORPAY_ACCOUNT_ID:'acc_Fictional'};
 assert.equal(renderProductionConfig(configured).paymentEnv.ASAN_LIVE_PAYMENTS,'enabled');
 assert.throws(()=>renderProductionConfig({...configured,ASAN_LIVE_RAZORPAY_KEY_ID:'rzp_test_Fictional'}),{code:'SQL_LIVE_PAYMENT_CONFIGURATION_REQUIRED'});
 assert.throws(()=>renderProductionConfig({...env,ASAN_POSTGRES_CUTOVER:'disabled'}),{code:'SQL_PRODUCTION_CUTOVER_HELD'});
});
test('uploads opt in only on the exact existing service and private bucket with dedicated credentials',()=>{
 assert.deepEqual(createRenderInstituteDocumentsPlan({...env,ASAN_PRODUCTION_INSTITUTE_DOCUMENTS:'disabled'}),{});
 const deps={prepareVerifiedInstituteDocumentPool:dummy,loadFactories:dummy};
 const plan=createRenderInstituteDocumentsPlan(env,deps);
 const prepare=plan.deps.prepareInstituteEnrollmentDocuments;
 assert.equal(plan.config.enabled,true);
 assert.doesNotThrow(()=>assertReviewedInstituteDocumentActivation(plan.config,prepare,'render'));
 for(const diff of [
  {IS_PULL_REQUEST:'true'},
  {RENDER_SERVICE_ID:'srv-fictional',ASAN_PRODUCTION_RENDER_SERVICE_ID:'srv-fictional'},
  {ASAN_PRODUCTION_DATABASE:'asanrides_fresh_stage'},
  {ASAN_INSTITUTE_DOC_R2_BUCKET_NAME:'another-doc-bucket'},
  {R2_BUCKET_NAME:'asanrides-institute-documents'},
  {ASAN_INSTITUTE_DOC_R2_READ_ACCESS_KEY_ID:env.ASAN_INSTITUTE_DOC_R2_PUT_ACCESS_KEY_ID},
  {ASAN_INSTITUTE_DOC_R2_PUT_SECRET_ACCESS_KEY:env.R2_SECRET_ACCESS_KEY},
  {ASAN_INSTITUTE_DOC_CANARY_TENANT_ID:'a'.repeat(24)}
 ])assert.throws(()=>createRenderInstituteDocumentsPlan({...env,...diff},deps),rejectConfig);
 assert.throws(()=>assertReviewedInstituteDocumentActivation({...plan.config},prepare,'render'),held);
 assert.throws(()=>assertReviewedInstituteDocumentActivation(plan.config,dummy,'render'),held);
 assert.throws(()=>assertReviewedInstituteDocumentActivation(plan.config,prepare,'local'),held);
});
test('runtime refuses direct unreviewed options before connecting or listening',async()=>{
 await assert.rejects(startProductionPostgres({deploymentTarget:'render',instituteEnrollmentDocuments:{enabled:true}},
  {openPool:dummy,createHttpServer:dummy,prepareInstituteEnrollmentDocuments:dummy}),held);
});
test('wrong or unverified document pool closes and never initializes storage',async()=>{
 const sharedPool={connect:dummy},privatePool={connect:dummy};
 for(const diff of [{database:'asanrides_fresh_stage'},{role:'asanrides_prod_app'},{strictTls:false},{executeOnly:false},{exactLedger:false}]){
  let closed=0;
  const loadFactories=()=>{assert.fail('Storage may not be initialized before exact database proof');};
  const readback={database:'asanrides_prod',role:'asanrides_doc_exec',strictTls:true,executeOnly:true,exactLedger:true,...diff};
  const plan=createRenderInstituteDocumentsPlan(env,{loadFactories,prepareVerifiedInstituteDocumentPool:async ({sharedPool:checked})=>{
   assert.equal(checked,sharedPool);return {pool:privatePool,close:async()=>{closed++;},readback};
  }});
  await assert.rejects(plan.deps.prepareInstituteEnrollmentDocuments({pool:sharedPool,verifyInstituteClaims:dummy,idleMs:604800000}),rejectConfig);
  assert.equal(closed,1);
 }
});

test('verified native pool composes the real document services without contacting storage',async()=>{
 const sharedPool={connect:dummy},privatePool={connect:dummy};
 let closed=0;
 const plan=createRenderInstituteDocumentsPlan(env,{prepareVerifiedInstituteDocumentPool:async ({sharedPool:checked})=>{
  assert.equal(checked,sharedPool);
  return {pool:privatePool,close:async()=>{closed++;},readback:{
   database:'asanrides_prod',role:'asanrides_doc_exec',strictTls:true,executeOnly:true,exactLedger:true
  }};
 }});
 const ready=await plan.deps.prepareInstituteEnrollmentDocuments({
  pool:sharedPool,idleMs:604800000,verifyInstituteClaims:async()=>null
 });
 for(const key of ['upload','read','verifyEnrollment','close'])assert.equal(typeof ready[key],'function');
 await assert.rejects(ready.read({token:'synthetic-invalid',assetId:'a'.repeat(24)}),{status:404});
 await Promise.all([ready.close(),ready.close()]);
 assert.equal(closed,1);
});
