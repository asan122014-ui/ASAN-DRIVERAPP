import {mountCaptainDispatchAvailability} from '../../persistence/postgres/captainDispatchAvailability.js';
import {nearbyDispatchMode,createNearbyDispatchWorker,assertNearbyDispatchAcl} from './nearbyDispatchWorker.js';
import {schoolOfferReleaseMode, directSchoolOfferReleaseMode, isSchoolOfferReleasePath, assertSchoolOfferReleaseAcl, assertDirectCreationAcl, assertSchoolOfferReleaseHistory, createSchoolOfferExpiry, mountSchoolOfferRelease} from './schoolOfferRelease.js';
import {createPaymentSupervisor} from './paymentSupervisor.js';
import {createParentFcmSupervisor,verifyParentFcmBoundary} from './parentFcm.js';
import {createCaptainFcmSupervisor,verifyCaptainFcmBoundary} from './captainFcm.js';
import {assertCaptainRegistrationAcl,createCaptainRegistrationCleanup} from './captainRegistrationStartup.js';
import {createPaymentWebhookRouter} from '../../persistence/postgres/paymentWebhookInbox.js';
import {createPaymentRecovery} from '../../persistence/postgres/paymentRecovery.js';
import express from 'express';
import {createServer} from 'node:http';
import {Server as SocketServer} from 'socket.io';
import {randomUUID} from 'node:crypto';
import {attachPostgresFeatures} from '../../persistence/postgres/features.js';
import {openNativePool,verifyNativeProductionDatabase,verifyNativeStagingDatabase} from './nativePool.js';
import {assertParentNotificationWriteAcl} from './parentNotificationWriteAcl.js';
import {assertParentFeedReadAcl} from './parentFeedReadAcl.js';
import {assertCaptainScreenAcl} from '../../persistence/postgres/captainScreenReads.js';
import {assertSchoolReviewAcl,createSchoolReviewSupervisor} from './schoolReviewStartup.js';
import {mountStagingManagement} from './management.js';
import {freshIdentityPresent} from './freshStageRuntime.js';
import {freshAppStagingConfig,verifyFreshAppStagingDatabase} from './freshAppStaging.js';
import {prepareLivePaymentStartup} from './livePaymentStartup.js';
import {cashfreeProductionMode} from './cashfreeProductionStartup.js';
import {productionPaymentMode} from './productionPaymentMode.js';
import {renewalOfferMode,assertRenewalAcl,mountSchoolRenewals,createRenewalSupervisor} from '../../persistence/postgres/schoolRenewalOffers.js';
import {manualWalletMode,assertManualWalletAcl} from './manualWalletAcl.js';
import {getHealthStatus} from '../../services/healthStatus.js';
import {assertDailyAttendanceAcl,mountDailyRideAttendance,createAttendanceSupervisor} from '../../persistence/postgres/dailyRideAttendance.js';
import {assertWebsiteEnquiryAcl,createWebsiteEnquirySupervisor,mountWebsiteEnquiries} from './websiteEnquiries.js';
import {assertReviewedInstituteDocumentActivation} from './renderInstituteDocuments.js';

const fail=code=>Object.assign(new Error(code),{code});
export function stagingConfig(input){
 if(input?.purpose!=='isolated-staging'||input.host!=='127.0.0.1'||!Number.isInteger(input.port)||input.port<0||input.port>65535)throw fail('SQL_PRIVATE_STAGING_CONFIGURATION_REQUIRED');
 if(!input.database?.expectedDatabase||!input.database.expectedDatabase.endsWith('_stage'))throw fail('SQL_ISOLATED_STAGING_DATABASE_REQUIRED');
 if(freshIdentityPresent(input.database.expectedDatabase,input.database.connectionString))throw fail('SQL_FRESH_STAGE_PROFILE_REQUIRED');
 const origins=new Set(input.origins??[]);
 for(const value of origins){let url;try{url=new URL(value);}catch{throw fail('SQL_STAGING_ORIGIN_INVALID');}if(url.origin!==value||url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname)))throw fail('SQL_STAGING_ORIGIN_INVALID');}
 return {...input,origins};
}

export async function startPrivatePostgresStaging(input,deps){
 return startConfiguredStaging(stagingConfig(input),deps);
}

// Intentionally not exposed through the legacy CLI, server.js or production env.
export async function startFreshPostgresAppStaging(input,deps={}){
 return startConfiguredStaging(freshAppStagingConfig(input),{...deps,
  verifyDatabase:deps.verifyDatabase??verifyFreshAppStagingDatabase});
}

export async function startProductionPostgres(input,deps={}){
 if(input?.instituteEnrollmentDocuments?.enabled===true)assertReviewedInstituteDocumentActivation(input.instituteEnrollmentDocuments,deps.prepareInstituteEnrollmentDocuments,input.deploymentTarget);
 // Connectivity and catalog checks use renderProductionReadback, not this
 // listener. This runtime mounts live checkout and starts reconciliation.
 if(process.env.ASAN_POSTGRES_CUTOVER!=='enabled')throw fail('SQL_PRODUCTION_CUTOVER_HELD');
 const paymentMode=productionPaymentMode(input?.paymentEnv);
 const schoolOffers=schoolOfferReleaseMode(input?.paymentEnv); const directSchoolOffers=directSchoolOfferReleaseMode(input?.paymentEnv);
 // Offers can assign a Captain while checkout and reconciliation remain disabled.
 const origins=new Set(input?.origins??[]);
 const expectedDatabase=input?.database?.expectedDatabase;
 const render=input?.deploymentTarget==='render';
 const validBind=render
  ? process.env.RENDER==='true'&&process.env.IS_PULL_REQUEST==='false'&&input.host==='0.0.0.0'&&String(input.port)===process.env.PORT&&![18012,18013,19099].includes(input.port)
  : input?.deploymentTarget===undefined&&input?.host==='127.0.0.1';
 if(input?.purpose!=='production'||!validBind||
   !Number.isInteger(input.port)||input.port<1||input.port>65535||
   expectedDatabase!=='asanrides_prod'||input.database?.expectedRole!=='asanrides_prod_app'||
   expectedDatabase!==input.paymentEnv?.ASAN_PRODUCTION_DATABASE||
   !origins.size||[...origins].some(value=>{
    try{const url=new URL(value);return url.protocol!=='https:'||url.origin!==value;}catch{return true;}
   }))throw fail('SQL_PRODUCTION_CONFIGURATION_INVALID');
 const tracking=input.tracking;
 if(tracking?.productionEnabled!==true||tracking.testOnly===true||
    ['read','upload','remove'].some(key=>typeof tracking.photoStorage?.[key]!=='function'))throw fail('SQL_PRODUCTION_TRACKING_CONFIGURATION_REQUIRED');
 return startConfiguredStaging({...input,origins,tracking,paymentMode,schoolOffers,directSchoolOffers},{...deps,verifyDatabase:deps.verifyDatabase??verifyNativeProductionDatabase});
}

async function startConfiguredStaging(config,{openPool=openNativePool,verifyDatabase=verifyNativeStagingDatabase,
 attachFeatures=attachPostgresFeatures,createHttpServer=createServer,preparePayments=prepareLivePaymentStartup,prepareInstituteEnrollmentDocuments}={}){
 let attendanceWorker,nearbyWorker,renewalWorker;
 let supervisor,parentFcmWorker,captainFcmWorker,captainRegistrationCleanup,websiteEnquiryWorker,schoolReviewWorker,schoolOfferExpiry,pool,server,bundle,io,trackingSockets,documentService,closePromise,ready=false;
 function close(){
  if(closePromise)return closePromise;
  closePromise=(async()=>{ready=false;
  const drained=supervisor?.stop();
  const attendanceDrained=attendanceWorker?.stop();const nearbyDrained=nearbyWorker?.stop();const renewalDrained=renewalWorker?.stop();
  const pushDrained=parentFcmWorker?.stop(),captainPushDrained=captainFcmWorker?.stop();
  const drainedCaptainRegistration=captainRegistrationCleanup?.stop();
  const drainedSchoolReview=schoolReviewWorker?.stop();
  const drainedWebsiteEnquiry=websiteEnquiryWorker?.stop();
  await trackingSockets?.stop();
  if(io)await new Promise(resolve=>io.close(resolve));
  if(server?.listening)await new Promise(resolve=>{const deadline=setTimeout(()=>server.closeAllConnections(),10000);deadline.unref();server.close(()=>{clearTimeout(deadline);resolve();});server.closeIdleConnections();});
  await drained;
  await attendanceDrained;await nearbyDrained;await renewalDrained;
  await pushDrained;
  await captainPushDrained;
  await drainedSchoolReview;
  await drainedWebsiteEnquiry;
  await drainedCaptainRegistration;
  await schoolOfferExpiry?.stop();
  if(bundle?.workers)await bundle.workers.stop();
  try{await documentService?.close();}
  finally{if(pool)await pool.end();}
  })();return closePromise;
 }
 try{
  pool=await openPool(config.database);
  const verifiedDatabase=await verifyDatabase(pool,config.database);
  const requestedWallet=config.purpose==='production'?manualWalletMode(config.paymentEnv):'disabled';
  const renewalMigrated=['school-renewals-24','cashfree-25'].includes(verifiedDatabase?.migrationState);
  if(config.purpose==='production'&&cashfreeProductionMode(config.paymentEnv)!=='disabled'&&(verifiedDatabase?.migrationState!=='cashfree-25'||config.paymentMode!=='live'))throw fail('SQL_CASHFREE_PINNED_MIGRATION_REQUIRED');
  const walletMigrated=renewalMigrated||verifiedDatabase?.migrationState==='manual-wallet-23';
  const renewalsEnabled=config.purpose==='production'&&renewalOfferMode(config.paymentEnv);
  if(renewalsEnabled&&!renewalMigrated)throw fail('SQL_SCHOOL_RENEWAL_MIGRATION_REQUIRED');
  if(renewalMigrated&&config.purpose==='production')await assertRenewalAcl(pool);
  // Once migration is present, history remains readable even when requests are shut off.
  if(requestedWallet!=='disabled'&&!walletMigrated)throw fail('SQL_MANUAL_WALLET_MIGRATION_REQUIRED');
  if(walletMigrated&&config.purpose==='production')await assertManualWalletAcl(pool);
  const walletMode=walletMigrated?(requestedWallet==='enabled'?'enabled':'read_only'):'disabled';
  if(config.purpose==='production'&&config.auth?.driver?.registrationStorage)await assertCaptainRegistrationAcl(pool);
  const schoolReview=config.schoolReview;
  if(schoolReview?.enabled===true){
   if(config.purpose!=='production'||config.auth?.staff?.registrationReview!==true)throw fail('SQL_SCHOOL_REVIEW_CONFIGURATION_INVALID');
   await assertSchoolReviewAcl(pool);
   if(schoolReview.mailEnabled===true)schoolReviewWorker=createSchoolReviewSupervisor(pool,schoolReview);
  }else if(config.auth?.staff?.registrationReview===true||schoolReview?.mailEnabled===true)throw fail('SQL_SCHOOL_REVIEW_CONFIGURATION_INVALID');
  const website=config.websiteEnquiries;
  if(website?.enabled===true){
   if(config.purpose!=='production'||config.deploymentTarget!=='render'||typeof website.send!=='function')throw fail('SQL_WEBSITE_ENQUIRY_CONFIGURATION_INVALID');
   await assertWebsiteEnquiryAcl(pool);
   websiteEnquiryWorker=createWebsiteEnquirySupervisor(pool,website);
  }
  if(config.parentFcm){
   if(config.purpose!=='production'||config.deploymentTarget!=='render')throw fail('SQL_PARENT_FCM_CONFIGURATION_INVALID');
   await verifyParentFcmBoundary(pool);
   parentFcmWorker=createParentFcmSupervisor(pool,{...config.parentFcm,onError:code=>console.warn(code)});
  }
  if(config.captainFcm){
   if(config.purpose!=='production'||config.deploymentTarget!=='render')throw fail('SQL_CAPTAIN_FCM_CONFIGURATION_INVALID');
   await verifyCaptainFcmBoundary(pool);
   captainFcmWorker=createCaptainFcmSupervisor(pool,{...config.captainFcm,nearbyDispatch:config.purpose==='production'&&nearbyDispatchMode(config.paymentEnv),onError:code=>console.warn(code)});
  }
  const parentNotificationReads=config.purpose==='production'&&config.parentNotificationReads===true;
  if(parentNotificationReads)await assertParentFeedReadAcl(pool);
  const parentNotificationWrites=config.parentNotificationWrites===true;
  if(parentNotificationWrites){if(!parentNotificationReads)throw fail('SQL_PARENT_NOTIFICATION_WRITE_CONFIGURATION_INVALID');await assertParentNotificationWriteAcl(pool);}
  if(config.purpose==='production'&&config.tracking?.productionEnabled===true)await assertCaptainScreenAcl(pool,{notificationWrites:parentNotificationWrites});
  const schoolOffers=config.purpose==='production'&&config.schoolOffers===true;
  const directSchoolOffers=schoolOffers&&config.directSchoolOffers===true;
  const nearbyDispatch=config.purpose==='production'&&nearbyDispatchMode(config.paymentEnv);
  let directSchoolOfferLedger=false;
  if(schoolOffers){const history=await assertSchoolOfferReleaseHistory(pool,{directSchoolOffers});directSchoolOfferLedger=['direct-school-offers-19','parent-child-deletion-20','daily-ride-attendance-21','nearby-captain-dispatch-22','manual-wallet-23','school-renewals-24','cashfree-25'].includes(history);const nearbyMigrationPresent=['nearby-captain-dispatch-22','manual-wallet-23','school-renewals-24','cashfree-25'].includes(history);if(nearbyDispatch&&!nearbyMigrationPresent)throw fail('SQL_NEARBY_DISPATCH_MIGRATION_REQUIRED');if(nearbyDispatch){if(!captainFcmWorker)throw fail('SQL_NEARBY_DISPATCH_FCM_REQUIRED');await assertNearbyDispatchAcl(pool);}await assertSchoolOfferReleaseAcl(pool,{directMigrationPresent:directSchoolOfferLedger});if(directSchoolOffers)await assertDirectCreationAcl(pool);}
  if(renewalsEnabled&&(!parentFcmWorker||!captainFcmWorker))throw fail('SQL_SCHOOL_RENEWAL_FCM_REQUIRED');
  if(walletMode==='enabled'&&(config.paymentMode!=='live'||!captainFcmWorker))throw fail('SQL_MANUAL_WALLET_REQUIRES_LIVE_LEDGER_AND_CAPTAIN_FCM');
  const payments=config.purpose==='production'&&config.paymentMode==='live'?await preparePayments(pool,config.paymentEnv):null;
  const app=express();app.disable('x-powered-by');app.set('trust proxy',false);
  app.use((req,res,next)=>{
   res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Request-Id':randomUUID()});
   const origin=req.get('origin');
   if(origin&&!config.origins.has(origin))return res.status(403).json({success:false,message:'Origin not permitted.'});
   if(origin){res.set('Access-Control-Allow-Origin',origin);res.vary('Origin');res.set('Access-Control-Allow-Headers','Authorization,Content-Type');res.set('Access-Control-Allow-Methods','GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS');}
   if(req.method==='OPTIONS')return res.status(204).end();return next();
  });
  // Keep the existing Render health contract during a future database switch.
  if(config.purpose==='production')app.get('/api/health',async(_req,res)=>{
   let readyState=0;
   if(ready&&supervisor?.healthy()!==false){
    try{await pool.query('SELECT 1');readyState=1;}catch{}
   }
   const health=getHealthStatus(readyState,{captainMaintenance:config.captainMaintenance===true});
   return res.status(health.httpStatus).json(health.body);
  });
  app.get('/health',(_req,res)=>res.json({status:'ok',storage:'postgres',purpose:config.purpose,productionReady:false}));
  app.get('/ready',async(_req,res)=>{
   if(!ready||supervisor?.healthy()===false)return res.status(503).json({status:'unavailable',productionReady:false});
   try{await pool.query('SELECT 1');return res.json({status:'ready-for-private-staging',productionReady:false});}catch{return res.status(503).json({status:'unavailable',productionReady:false});}
  });
  if(config.paymentRecovery!==undefined){
   const options=config.paymentRecovery;
   if(config.database.expectedDatabase!=='asanrides_stage'||options?.testOnly!==true||options.environment!=='sandbox'||!options.webhookSecret?.trim?.())throw fail('SQL_SANDBOX_RECOVERY_CONFIGURATION_REQUIRED');
   const router=createPaymentWebhookRouter(pool,options);
   supervisor=createPaymentSupervisor(createPaymentRecovery(pool,options));
   app.use('/api/webhooks/razorpay/test',router);
  }
  if(payments){
   if(supervisor)throw fail('SQL_MIXED_PAYMENT_MODE');
   app.use(payments.webhookPath,payments.webhook);
   if(payments.cashfreeWebhook)app.use(payments.cashfreeWebhook.path,payments.cashfreeWebhook.router);
   supervisor=payments.supervisor;
  }
  // The SQL form budgets requests before the form's own bounded JSON parser.
  if(websiteEnquiryWorker)mountWebsiteEnquiries(app,pool);
  const sharedJson=express.json({limit:'64kb'});
  app.use((req,res,next)=>schoolOffers&&isSchoolOfferReleasePath(req.originalUrl)?next():sharedJson(req,res,next));
  if(config.purpose==='fresh-app-staging'){
   const getRoutes=new Set(['/api/parent/me','/api/driver-auth/me','/api/admin-auth/me',
    '/api/admin/dashboard','/api/admin/analytics','/api/admin/drivers','/api/admin/logs',
    '/api/institute-admin','/api/institute/auth/me','/api/institute/auth/status','/api/institute/transport-policy']);
   for (const module of ['Vehicles', 'Drivers', 'Students', 'Parents', 'Routes', 'Trips', 'Refunds', 'Settings']) {
    getRoutes.add('/api/institute/records/' + module);
   }
   const loginRoutes=new Set(['/api/parent-auth/send-login-otp','/api/parent-auth/verify-login-otp',
    '/api/driver-auth/send-login-otp','/api/driver-auth/verify-login-otp','/api/admin-auth/login','/api/institute/auth/sign-in']);
   app.use((req,res,next)=>{
    if(['GET','HEAD'].includes(req.method)&&getRoutes.has(req.path))return next();
    if(req.method==='POST'&&loginRoutes.has(req.path)){
     const email=req.body?.data?.email??req.body?.email;
     if(typeof email!=='string'||!/^[a-z0-9][a-z0-9._+-]{0,63}@example\.invalid$/.test(email))
      return res.status(403).json({success:false,code:'SQL_STAGING_FICTIONAL_ACCOUNT_REQUIRED'});
     if(req.body?.data&&req.body?.email!==undefined)
      return res.status(400).json({success:false,code:'SQL_STAGING_AMBIGUOUS_LOGIN_INPUT'});
     return next();
    }
    return res.status(501).json({success:false,code:'SQL_STAGING_WORKFLOW_HOLD'});
   });
  }
  const tracking=['isolated-staging','production'].includes(config.purpose)?config.tracking:undefined;
  const finance=config.purpose==='production'?{...(payments?.finance??{productionPaymentsDisabled:true}),
   manualWalletMode:walletMode,manualWalletProductionReady:walletMigrated,renewalGate:renewalMigrated,
   school:{routeEstimator:config.financeRouting?.school,directSchoolOffers,directSchoolOfferLedger,nearbyDispatch,renewalGate:renewalMigrated,renewalsEnabled},
   commute:{getRoute:config.financeRouting?.commute}}:undefined;
  const documentConfig=config.instituteEnrollmentDocuments;
  const documentsEnabled=config.purpose==='production'&&documentConfig?.enabled===true;
  let documentSessionConfig;
  let auth=config.auth;
  if(documentsEnabled){
   assertReviewedInstituteDocumentActivation(documentConfig,prepareInstituteEnrollmentDocuments,config.deploymentTarget);
   if(!auth?.sessions||typeof prepareInstituteEnrollmentDocuments!=='function')throw fail('SQL_INSTITUTE_DOCUMENT_SERVICE_INVALID');
   auth={...auth,sessions:{...auth.sessions,installInstituteDocumentSessionConfig(value){
    if(documentSessionConfig)throw fail('SQL_INSTITUTE_DOCUMENT_SERVICE_INVALID');
    documentSessionConfig=value;
   }}};
  }
  bundle=attachFeatures(app,pool,{auth,workers:config.workers,tracking,finance,parentNotificationReads,parentNotificationWrites,captainFcm:!!captainFcmWorker});
  if(!bundle.auth)throw fail('SQL_AUTHENTICATION_CONFIGURATION_REQUIRED');
  if(renewalsEnabled){mountSchoolRenewals(app,pool,{sessions:bundle.auth.sessions,enabled:true});renewalWorker=createRenewalSupervisor(pool,{onError:code=>console.warn(code)});}
  if(config.dailyRideAttendance===true){
   if(config.purpose!=='production'||config.deploymentTarget!=='render'||!parentFcmWorker||!captainFcmWorker)throw fail('SQL_DAILY_ATTENDANCE_CONFIGURATION_INVALID');
   await assertDailyAttendanceAcl(pool);
   mountDailyRideAttendance(app,pool,{sessions:bundle.auth.sessions});
   attendanceWorker=createAttendanceSupervisor(pool,{onError:code=>console.warn(code)});
  }
  if(config.purpose==='production'&&config.auth?.driver?.registrationStorage){
   if(!bundle.auth.driver.registration)throw fail('SQL_CAPTAIN_REGISTRATION_CONFIGURATION_INVALID');
   captainRegistrationCleanup=createCaptainRegistrationCleanup(bundle.auth.driver.registration);
  }
  if(schoolOffers){
   mountSchoolOfferRelease(app,pool,{...bundle.auth,directSchoolOffers,nearbyDispatch});
   schoolOfferExpiry=createSchoolOfferExpiry(pool,bundle.auth,{directSchoolOffers});
   if(nearbyDispatch){mountCaptainDispatchAvailability(app,pool,{sessions:bundle.auth.sessions});nearbyWorker=createNearbyDispatchWorker(pool,{sessions:bundle.auth.sessions,onError:code=>console.warn(code)});}
  }
  if(documentsEnabled){
   if(typeof documentSessionConfig?.verifyInstituteClaims!=='function')throw fail('SQL_INSTITUTE_DOCUMENT_SERVICE_INVALID');
   try{documentService=await prepareInstituteEnrollmentDocuments({pool,...documentSessionConfig});}
   catch{throw fail('SQL_INSTITUTE_DOCUMENT_SERVICE_INVALID');}
  }
  mountStagingManagement(app,bundle,{instituteDocuments:{enabled:documentsEnabled,service:documentService,readOrigin:documentConfig?.readOrigin}});
  // Unconverted routes cannot reach the shipping MongoDB backend.
  app.use((_req,res)=>res.status(501).json({success:false,code:'SQL_STAGING_WORKFLOW_HOLD',message:'This operation is awaiting PostgreSQL staging integration.'}));
  app.use((error,_req,res,_next)=>res.status(error?.type==='entity.too.large'?413:error?.type==='entity.parse.failed'?400:503).json({success:false,message:'Unable to process this request.'}));
  server=createHttpServer(app);
  if(bundle.tracking){
   io=new SocketServer(server,{
    cors:{origin:[...config.origins]},
    allowRequest:(request,callback)=>{
     const origin=request.headers.origin;
     callback(null,!origin||config.origins.has(origin));
    },
   });
   if(config.purpose==='production')io.of('/').use((_socket,next)=>next(new Error('Tracking namespace required')));
   trackingSockets=bundle.tracking.prepareSockets(io);
  }
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.port,config.host,()=>{server.off('error',reject);resolve();});});
  supervisor?.start();
  parentFcmWorker?.start();
  captainFcmWorker?.start();
  captainRegistrationCleanup?.start();
  schoolReviewWorker?.start();
  websiteEnquiryWorker?.start();
  schoolOfferExpiry?.start();
  attendanceWorker?.start();nearbyWorker?.start();renewalWorker?.start();
  trackingSockets?.start();
  ready=true;
  return Object.freeze({address:server.address(),close,scope:config.purpose,productionReady:false});
 }catch(error){await close();throw error;}
}
