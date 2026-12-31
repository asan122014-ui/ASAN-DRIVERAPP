import {activeDispatchAvailabilitySQL} from '../../persistence/postgres/captainDispatchAvailability.js';
import {randomUUID} from 'node:crypto';
import {attendanceReminderTtl} from './attendanceReminderTtl.js';
import {initializeApp,getApps,cert} from 'firebase-admin/app';
import {getMessaging} from 'firebase-admin/messaging';
import {captainPushPreview} from './captainPushMessages.js';

const HOLD=()=>Object.assign(Error('SQL_CAPTAIN_FCM_CONFIGURATION_INVALID'),{code:'SQL_CAPTAIN_FCM_CONFIGURATION_INVALID'});
const expectedProject='asan-driver-e8a38';
export function planCaptainFcm(env){
 const mode=env.ASAN_PRODUCTION_CAPTAIN_FCM??'disabled';
 if(mode==='disabled')return null;
 if(mode!=='enabled'||env.FIREBASE_PROJECT_ID!==expectedProject||
    !env.FIREBASE_CLIENT_EMAIL||!env.FIREBASE_PRIVATE_KEY||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(env.ASAN_CAPTAIN_FCM_SINCE??''))throw HOLD();
 const since=new Date(env.ASAN_CAPTAIN_FCM_SINCE);
 if(!Number.isFinite(+since)||+since>Date.now())throw HOLD();
 const name='postgres-captain-push';
 const app=getApps().find(a=>a.name===name)??initializeApp({credential:cert({projectId:expectedProject,clientEmail:env.FIREBASE_CLIENT_EMAIL,privateKey:env.FIREBASE_PRIVATE_KEY.replace(/\\n/g,'\n')})},name);
 const messaging=getMessaging(app);
 return {since,send:message=>messaging.sendEachForMulticast(message)};
}
export async function verifyCaptainFcmBoundary(pool){
 const {rows:[row]}=await pool.query(`SELECT count(*)::int AS n FROM pg_proc f JOIN pg_namespace s ON s.oid=f.pronamespace
 WHERE s.nspname='asan_app' AND f.oid IN(to_regprocedure('asan_app.claim_captain_fcm_notice(timestamptz,text)'),to_regprocedure('asan_app.finish_captain_fcm_notice(text,text,text)'),to_regprocedure('asan_app.register_captain_fcm_device(text,text,text)'))
 AND f.prosecdef AND pg_get_userbyid(f.proowner)='postgres' AND f.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
 AND has_function_privilege(current_user,f.oid,'EXECUTE') AND NOT EXISTS(SELECT 1 FROM aclexplode(f.proacl) WHERE grantee=0 AND privilege_type='EXECUTE')`);
 if(row?.n!==3)throw HOLD();
 const {rows:[acl]}=await pool.query(`SELECT has_column_privilege(current_user,'asan_app.notifications','notificationKey','SELECT') AS ready`);
 if(acl?.ready!==true)throw HOLD();
}
export function createCaptainFcmSupervisor(pool,{since,send,clock=()=>new Date(),timeoutMs=20000,intervalMs=5000,nearbyDispatch=false,onError=()=>{}}){
 if(typeof pool?.query!=='function'||typeof send!=='function'||!Number.isFinite(+since)||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000||!Number.isSafeInteger(intervalMs)||intervalMs<1000)throw HOLD();
 let closed=false,timer,active;
 async function runOnce(){
  const lease=randomUUID();
  const {rows:[job]}=await pool.query(`SELECT j.*,n."notificationKey" AS notification_key,n."createdAt" AS notice_created_at FROM asan_app.claim_captain_fcm_notice($1,$2) j LEFT JOIN asan_app.notifications n ON n."_id"=j.notice_id AND n."recipientType"='driver'`,[since,lease]);
  if(!job)return false;
  let nearbyTtl=null;
  if(!nearbyDispatch&&job.notification_key==='CAPTAIN_NEARBY_RIDE_REQUEST'){await pool.query('SELECT asan_app.finish_captain_fcm_notice($1,$2,$3)',[job.job_key,lease,'failed']);return true;}
  if(nearbyDispatch&&job.notification_key==='CAPTAIN_NEARBY_RIDE_REQUEST'){
   const date=new Date(clock());
   const {rows:[offer]}=await pool.query(`SELECT x.expires_at FROM asan_app.notifications n JOIN asan_app.nearby_dispatch_recipients v ON v.offer_id=n.meta->>'sourceId'
    JOIN asan_app.nearby_dispatch_batches x ON x.request_id=v.request_id JOIN asan_app.driverrequests r ON r."_id"=v.request_id JOIN asan_app.drivers d ON d."_id"=v.driver_id
    JOIN asan_app.captain_dispatch_availability a ON a.driver_id=d."_id" JOIN asan_app.authsessions s ON s."_id"=a.session_id
    WHERE n."_id"=$1 AND n.driver=v.driver_ref AND v.declined_at IS NULL AND x.state='open' AND x.expires_at>$2 AND r.status='Pending' AND r."matchingStatus"='Offered' AND r."currentOfferDriverIds" ? v.driver_ref
    AND ${activeDispatchAvailabilitySQL('a','d','s','$2')}`,[job.notice_id,date]);
   if(!offer){await pool.query('SELECT asan_app.finish_captain_fcm_notice($1,$2,$3)',[job.job_key,lease,'failed']);return true;}
   nearbyTtl=Math.max(0,+new Date(offer.expires_at)-+date);
  }
  const reminder=job.notification_key==='CAPTAIN_AVAILABILITY_CONFIRM';
  const ttl=reminder?attendanceReminderTtl(job.notice_created_at,clock()):null;
  if(reminder&&ttl===0){await pool.query('SELECT asan_app.finish_captain_fcm_notice($1,$2,$3)',[job.job_key,lease,'failed']);return true;}
  let status='uncertain',deadline;
  try{
   if(!/^[a-f0-9]{24}$/.test(job.notice_id)||!Array.isArray(job.tokens)||!job.tokens.length||job.tokens.length>20||job.tokens.some(t=>typeof t!=='string'||!t||t.length>4096||/\s/.test(t)))throw HOLD();
   const preview=captainPushPreview(job.notification_key);
   const request={tokens:job.tokens,notification:{title:preview.title,body:preview.body},data:{notificationId:job.notice_id,notificationKey:typeof job.notification_key==='string'&&/^[A-Z0-9_]{1,80}$/.test(job.notification_key)?job.notification_key:'GENERAL',type:preview.type,recipientType:'driver'},android:{priority:'high',notification:{visibility:'private',channelId:preview.type==='emergency'?'captain_safety':'asan_captain_updates_v2',sound:'notification_sound',priority:preview.type==='emergency'?'max':'default'}},webpush:{fcmOptions:{link:'https://driver.asanrides.com/notifications'}}};
   if(reminder||nearbyTtl!==null){const value=reminder?ttl:nearbyTtl;request.android.ttl=value;request.webpush.headers={TTL:String(Math.floor(value/1000))};}
   const result=await Promise.race([Promise.resolve().then(()=>send(request)),new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error('PUSH_OUTCOME_UNKNOWN')),timeoutMs);deadline.unref?.();})]);
   if(Array.isArray(result?.responses)&&result.responses.length===job.tokens.length&&result.responses.every(r=>typeof r?.success==='boolean'))status=result.responses.some(r=>r.success)?'done':'failed';
  }catch{}finally{clearTimeout(deadline);}
  await pool.query('SELECT asan_app.finish_captain_fcm_notice($1,$2,$3)',[job.job_key,lease,status]);
  return true;
 }
 function queue(ms){if(!closed){timer=setTimeout(tick,ms);timer.unref?.();}}
 function tick(){if(closed||active)return;active=runOnce().then(found=>found?1000:intervalMs,()=>{onError('CAPTAIN_FCM_TICK_FAILED');return 30000;}).then(ms=>{active=undefined;queue(ms);});return active;}
 return Object.freeze({runOnce,start(){if(!closed&&!timer&&!active)queue(0);},async stop(){closed=true;clearTimeout(timer);await active;}});
}

export function mountCaptainFcmRegistration(app,pool,{sessions}){
 app.post('/api/driver/save-token',async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  const bearer=req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];
  if(!bearer)return res.status(401).json({success:false,code:'SESSION_INVALID'});
  const token=typeof req.body?.token==='string'?req.body.token.trim():'';
  if(!token||token.length>4096||/\s/.test(token))return res.status(400).json({success:false,code:'INVALID_FCM_TOKEN'});
  let c;
  try{
   const initial=await sessions.verifyAccess(bearer,{kind:'driver'},pool);
   c=await pool.connect();await c.query('BEGIN');
   await c.query('SELECT "_id" FROM asan_app.drivers WHERE "_id"=$1 FOR UPDATE',[initial._id]);
   const actor=await sessions.verifyAccess(bearer,{kind:'driver'},c);
   if(actor._id!==initial._id||actor.sid!==initial.sid)throw Object.assign(Error('SESSION_INVALID'),{status:401});
   const {rows:[r]}=await c.query('SELECT asan_app.register_captain_fcm_device($1,$2,$3) AS ok',[actor.sid,actor._id,token]);
   if(r?.ok!==true){await c.query('ROLLBACK');return res.status(409).json({success:false,code:'CAPTAIN_FCM_REGISTRATION_HELD',message:'This device registration needs review.'});}
   await c.query('COMMIT');return res.json({success:true,message:'FCM token saved successfully'});
  }catch(e){if(c)await c.query('ROLLBACK').catch(()=>{});const status=[401,403].includes(e?.status)?e.status:503;return res.status(status).json({success:false,code:status===503?'CAPTAIN_FCM_UNAVAILABLE':'SESSION_INVALID'});}
  finally{c?.release();}
 });
}