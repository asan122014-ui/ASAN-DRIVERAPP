import {pathToFileURL} from 'node:url';
import {captainRegistrationStorageFromEnvironment} from '../../services/captainRegistrationStorage.js';
import {renderProductionDatabase} from './renderProductionReadback.mjs';
import {openRenderProductionRelay} from './renderProductionRelay.mjs';
import {startProductionPostgres} from './runtime.js';
import {productionPaymentMode} from './productionPaymentMode.js';
import {validateLivePaymentConfiguration} from './livePaymentStartup.js';
import {createStagingEmailAdapter} from './email.js';
import {createParentRouteEstimator} from '../../services/postgresParentRoutes.js';
import {postgresTripPhotoStorageFromEnvironment} from '../../services/postgresTripPhotoStorage.js';
import {createRenderInstituteDocumentsPlan} from './renderInstituteDocuments.js';
import {assertInstituteBridgeFeatureOff} from './instituteBridgeLedger.js';
import {parentNotificationWriteMode} from './parentNotificationWriteAcl.js';
import {schoolOfferReleaseMode,directSchoolOfferReleaseMode} from './schoolOfferRelease.js';
import {planSchoolReview} from './schoolReviewStartup.js';
import {planWebsiteEnquiries} from './websiteEnquiries.js';
import {planParentFcm} from './parentFcm.js';
import {planCaptainFcm} from './captainFcm.js';
import {sendWebsiteEnquiryEmail} from '../../services/websiteEnquiryEmail.js';
import {prepareDedicatedInstituteDocumentPool} from './instituteDocumentPool.review.js';


const apiOrigin='https://asan-driverapp.onrender.com';
const fault=code=>Object.assign(new Error(code),{code});
const required=(env,name)=>{const value=env[name];if(typeof value!=='string'||!value.trim()||/[\r\n]/.test(value))throw fault('SQL_RENDER_RELEASE_CONFIGURATION_REQUIRED');return value;};
const key=(env,name)=>{const value=required(env,name);if(!/^(?:[a-f0-9]{2}){32,64}$/i.test(value))throw fault('SQL_RENDER_RELEASE_KEY_INVALID');return Buffer.from(value,'hex');};
const httpsOrigin=value=>{try{const url=new URL(value);return url.protocol==='https:'&&url.origin===value;}catch{return false;}};

const instituteOrigin='https://institute.asanrides.com';
function productionInstituteInviteOptions(env,{email,from,origins}){
 const mode=env.ASAN_PRODUCTION_INSTITUTE_INVITATIONS;
 const staffMode=env.ASAN_PRODUCTION_INSTITUTE_STAFF_INVITATIONS;
 if(staffMode!==undefined&&staffMode!=='disabled'&&staffMode!=='enabled')throw fault('SQL_PRODUCTION_INSTITUTE_INVITATIONS_INVALID');
 if(mode===undefined||mode==='disabled'){
  if(staffMode==='enabled')throw fault('SQL_PRODUCTION_INSTITUTE_INVITATIONS_INVALID');
  return {};
 }
 if(mode!=='enabled'||!origins.includes(instituteOrigin)||typeof email?.sendEmail!=='function')throw fault('SQL_PRODUCTION_INSTITUTE_INVITATIONS_INVALID');
 return {staff:{invitations:{origin:instituteOrigin,allowTenantStaffInvitations:staffMode==='enabled',async deliver({email:to,invitationUrl,idempotencyKey,signal}={}){
  if(typeof invitationUrl!=='string'||!invitationUrl.startsWith(instituteOrigin)||!/^\/#invite=[a-f0-9]{64}$/.test(invitationUrl.slice(instituteOrigin.length))||!/^institute-invite\/[a-f0-9]{24}$/.test(idempotencyKey??''))throw fault('SQL_PRODUCTION_INSTITUTE_INVITATIONS_INVALID');
  const subject='Your ASAN Rides Institute invitation';
  const id=await email.sendEmail({from,to:[to],subject,text:subject+'\n\n'+invitationUrl+'\n\nIf you did not expect this email, you can ignore it.'},idempotencyKey,{signal});
  return {accepted:true,id};
 }}}};
}

export function renderProductionConfig(env=process.env){
 if(env.RENDER!=='true'||env.IS_PULL_REQUEST!=='false'||env.RENDER_SERVICE_TYPE!=='web'||
   !/^srv-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(env.ASAN_PRODUCTION_RENDER_SERVICE_ID??'')||env.RENDER_SERVICE_ID!==env.ASAN_PRODUCTION_RENDER_SERVICE_ID||env.RENDER_EXTERNAL_URL!==apiOrigin)throw fault('SQL_RENDER_RELEASE_WRONG_SERVICE');
 assertInstituteBridgeFeatureOff(env,{reviewedRenderDocuments:true});
 if(env.ASAN_POSTGRES_CUTOVER!=='enabled')throw fault('SQL_PRODUCTION_CUTOVER_HELD');
 schoolOfferReleaseMode(env); directSchoolOfferReleaseMode(env); // Assignment is available independently of checkout.
 if(productionPaymentMode(env)==='live')validateLivePaymentConfiguration(env);
 if(!/^[0-9]{1,5}$/.test(env.PORT??'')||Number(env.PORT)<1||Number(env.PORT)>65535||
    env.ASAN_PRODUCTION_TRANSPORT!=='mtls-relay'||env.ASAN_PRODUCTION_DATABASE!=='asanrides_prod'||
    env.ASAN_TRIP_PHOTO_API_ORIGIN!==apiOrigin)throw fault('SQL_RENDER_RELEASE_CONFIGURATION_REQUIRED');
 const database={...renderProductionDatabase(env),maxConnections:env.ASAN_PRODUCTION_INSTITUTE_DOCUMENTS==='enabled'?4:5};
 const origins=[...new Set(required(env,'ASAN_PRODUCTION_ORIGINS').split(',').map(x=>x.trim()))];
 if(!origins.length||origins.length>12||origins.some(x=>!httpsOrigin(x)))throw fault('SQL_RENDER_RELEASE_ORIGIN_INVALID');
 const session=key(env,'ASAN_PRODUCTION_SESSION_KEY'),otp=key(env,'ASAN_PRODUCTION_OTP_KEY');
 const rejection=key(env,'ASAN_PRODUCTION_CAPTAIN_REJECTION_KEY');
 if(session.equals(otp)||session.equals(rejection)||otp.equals(rejection))throw fault('SQL_SEPARATE_AUTHENTICATION_KEYS_REQUIRED');
 const sender=required(env,'ASAN_PRODUCTION_EMAIL_FROM');
 const emailApiKey=required(env,'ASAN_PRODUCTION_RESEND_API_KEY');
 const email=createStagingEmailAdapter({apiKey:emailApiKey,from:sender});
 const schoolReview=planSchoolReview(env,{email,from:sender});
 const websiteEnquiries=planWebsiteEnquiries(env,{origins,send:(message,id,{signal}={})=>sendWebsiteEnquiryEmail(message,id,{apiKey:emailApiKey,signal})});
 const parentFcm=planParentFcm(env),captainFcm=planCaptainFcm(env);
 const captainRegistration=env.ASAN_PRODUCTION_CAPTAIN_REGISTRATION??'disabled';
 if(!['enabled','disabled'].includes(captainRegistration))throw fault('SQL_CAPTAIN_REGISTRATION_CONFIGURATION_INVALID');
 const registrationStorage=captainRegistration==='enabled'?captainRegistrationStorageFromEnvironment(env):undefined;
 const estimateRoute=createParentRouteEstimator({apiKey:required(env,'ASAN_PRODUCTION_MAPS_API_KEY')});
 return {
  purpose:'production',deploymentTarget:'render',host:'0.0.0.0',port:Number(env.PORT),origins,database,paymentEnv:env,parentNotificationReads:true,parentNotificationWrites:parentNotificationWriteMode(env),schoolReview,websiteEnquiries,parentFcm,captainFcm,captainMaintenance:env.ASAN_CAPTAIN_MAINTENANCE==='enabled',dailyRideAttendance:env.ASAN_DAILY_RIDE_ATTENDANCE==='enabled',
  auth:{sessions:{secret:session},otp:{secret:otp,deliver:email.deliverOtp},
   parent:{securityEmailFrom:sender,accountActions:{estimateRoute}},driver:{rejectionSecret:rejection,...(registrationStorage?{registrationStorage}:{})},...(schoolReview.enabled?{staff:{registrationReview:true}}:productionInstituteInviteOptions(env,{email,from:sender,origins}))},
  tracking:{productionEnabled:true,photoStorage:postgresTripPhotoStorageFromEnvironment(env)},
  financeRouting:{
   school:async(pickup,drop,{signal}={})=>{const value=await estimateRoute({pickup,drop,signal});return {distanceKm:value.routeDistance,durationMinutes:value.estimatedDuration};},
   commute:async(pickup,drop)=>{const value=await estimateRoute({pickup,drop});return {distanceMeters:Math.round(value.routeDistance*1000)};},
  },
 };
}

export async function runRenderProduction(env=process.env,{prepareVerifiedInstituteDocumentPool}={}){
 const config=renderProductionConfig(env);
 let relay;
 const documentPlan=createRenderInstituteDocumentsPlan(env,{prepareVerifiedInstituteDocumentPool:prepareVerifiedInstituteDocumentPool??(({sharedPool})=>
  prepareDedicatedInstituteDocumentPool({sharedPool,sharedDatabase:{...config.database,productionRelayPort:relay?.port},connectionString:env.ASAN_INSTITUTE_DOC_DATABASE_URL}))});
 relay=await openRenderProductionRelay(env);
 try{
  const runtime=await startProductionPostgres({...config,database:{...config.database,productionRelayPort:relay.port},
   ...(documentPlan.config?{instituteEnrollmentDocuments:documentPlan.config}:{})},documentPlan.deps);
  let closing;
  return {...runtime,close:()=>closing??=(async()=>{try{await runtime.close();}finally{await relay.close();}})()};
 }catch(error){
  await relay.close();
  throw error;
 }
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 try{
  const runtime=await runRenderProduction();
  console.log(JSON.stringify({status:'postgres-api-listening',productionReady:runtime.productionReady}));
  const stop=()=>{void runtime.close().catch(()=>{process.exitCode=1;});};
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
 }catch(error){
  const code=/^SQL_[A-Z0-9_]{1,80}$/.test(error?.code??'')?error.code:'SQL_RENDER_RELEASE_START_FAILED';
  process.stderr.write(JSON.stringify({status:'held',code})+'\n');
  process.exitCode=1;
 }
}
