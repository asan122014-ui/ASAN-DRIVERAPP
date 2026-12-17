import {createHash} from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import {createPostgresDriverRegistration} from './driverRegistration.js';
import {postgresDriverRegistrationHttp} from './driverRegistrationHttp.js';

// SQL-only opt-in Captain auth. Import never loads provider configuration,
// starts a timer, connects to a database, or selects the Mongo implementation.
const problem=(message,status=400,code='DRIVER_AUTH_INVALID')=>Object.assign(new Error(message),{status,code});
const normalizeEmail=value=>{if(typeof value!=='string'||value.length>254)throw problem('Enter a valid email address.');const result=value.trim().toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result))throw problem('Enter a valid email address.');return result;};
const bearer=req=>{const match=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')||'');if(!match||match[1].length>8192)throw problem('Driver authentication required.',401);return match[1];};
const safeDriver=row=>{
 // Do not expose KYC storage references, tokens, review access flags or session state.
 const fields=['_id','name','phone','email','address','homeLocation','vehicleNumber','vehicleType','vehicleModel','licenseNumber','driverId','status','approvedAt','createdAt','updatedAt','accountSource','instituteId','instituteName','instituteReference','rating','totalTrips','todayTrips','studentsAssigned','isOnline','currentStatus'];
 const result=Object.fromEntries(fields.filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));
 for(const key of ['rating','totalTrips','todayTrips','studentsAssigned'])if(result[key]!==undefined)result[key]=Number(result[key]);
 result.id=row._id;return result;
};
const statusInfo=row=>row.status==='approved'?{status:'approved',code:'DRIVER_APPROVED',nextStep:'dashboard',message:'Login successful',rejectionReason:null}:{status:'pending',code:'DRIVER_PENDING',nextStep:'approval-pending',message:'Your Driver application is under review',rejectionReason:null};
const safeRejection=row=>({rejectionId:row._id,name:row.name,email:row.email,driverId:row.originalDriverId??null,originalDriverMongoId:row.originalDriverMongoId,status:'rejected',rejectionReason:row.rejectionReason,rejectedAt:row.rejectedAt,acknowledged:Boolean(row.acknowledged)});
const rejectionResult=row=>({success:true,rejected:true,status:'rejected',code:'DRIVER_REJECTED',nextStep:'application-rejected',message:'Your Driver application was rejected',rejectionReason:row.rejectionReason,rejectedAt:row.rejectedAt,data:safeRejection(row)});
const held=()=>{throw problem('Captain registration requires the reviewed OTP-first protected document upload pipeline. It has not been enabled in PostgreSQL.',503,'POSTGRES_DRIVER_REGISTRATION_HOLD');};

export function createPostgresDriverAuth(pool,{otp,sessions,rejectionSecret,registrationStorage,clock=()=>new Date()}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function')throw new TypeError('An owned PostgreSQL pool is required');
 if(typeof otp?.issue!=='function'||typeof otp?.consume!=='function'||!sessions)throw new TypeError('Explicit PostgreSQL OTP and session services are required');
 if(rejectionSecret!==undefined&&(!(typeof rejectionSecret==='string'||Buffer.isBuffer(rejectionSecret))||Buffer.byteLength(rejectionSecret)<32))throw new TypeError('An explicit rejection signing secret of at least 32 bytes is required');
 const rejectionKey=rejectionSecret===undefined?null:Buffer.from(rejectionSecret);
 const registration=registrationStorage?createPostgresDriverRegistration(pool,{otp,sessions,storage:registrationStorage,clock}):null;
 const date=()=>{const value=new Date(clock());if(!Number.isFinite(value.getTime()))throw new TypeError('Invalid clock');return value;};
 const rejectionFingerprint=row=>createHash('sha256').update(JSON.stringify([row._id,row.originalDriverMongoId,row.email,row.rejectedAt])).digest('hex');
 async function transaction(fn){const client=await pool.connect();try{await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 async function driverById(id,client=pool,lock=false){
  const row=(await client.query('SELECT * FROM asan_app.drivers WHERE "_id"=$1'+(lock?' FOR UPDATE':''),[String(id)])).rows[0];
  if(!row||row.isActive!==true||row.deletedAt||!['approved','pending'].includes(row.status))throw problem('This Driver account is not available.',403,'SESSION_ACCOUNT_UNAVAILABLE');
  if(row.accountSource==='institute'){
   if(!row.instituteId||!(await client.query('SELECT "_id" FROM asan_app.institutes WHERE "_id"=$1'+(lock?' FOR SHARE':''),[row.instituteId])).rows.length)throw problem('Institute membership is unavailable.',403,'SESSION_ACCOUNT_UNAVAILABLE');
  }else if(row.accountSource!=='individual'||row.instituteId)throw problem('Account membership needs review.',403,'SESSION_ACCOUNT_UNAVAILABLE');
  return row;
 }
 async function activeRejection(email,client=pool,lock=false){return(await client.query('SELECT * FROM asan_app.rejecteddrivers WHERE lower(btrim(email))=$1 AND active=true AND acknowledged=false AND "emailSent"=true ORDER BY "rejectedAt" DESC,"_id" DESC LIMIT 1'+(lock?' FOR UPDATE':''),[email])).rows[0];}
 async function context(email,client=pool,lock=false){
  const row=(await client.query('SELECT * FROM asan_app.drivers WHERE lower(btrim(email))=$1'+(lock?' FOR UPDATE':''),[email])).rows[0];
  if(row&&row.isActive===true&&!row.deletedAt&&['pending','approved'].includes(row.status)){
   await driverById(row._id,client,lock);
   return{kind:'driver',row,email,purpose:'driver_login',subject:row._id,binding:JSON.stringify(['driver-login',row._id,Number(row.sessionVersion??0)])};
  }
  const rejection=await activeRejection(email,client,lock);
  if(rejection)return{kind:'rejection',row:rejection,email,purpose:'driver_login',subject:rejection.originalDriverMongoId,binding:JSON.stringify(['driver-rejection',rejectionFingerprint(rejection)])};
  throw problem('Driver account not found. Please register or contact ASAN support.',404,'DRIVER_NOT_FOUND');
 }
 async function sendLoginOtp(body){
  const email=normalizeEmail(body?.email),target=await context(email);
  if(target.kind==='rejection'&&!rejectionKey)throw problem('Rejected application sign-in is temporarily unavailable.',503,'DRIVER_REJECTION_HOLD');
  const result=await otp.issue(target);
  return{success:true,message:'Login OTP sent successfully',expiresIn:result.expiresInSeconds,challengeId:result.challengeId};
 }
 async function verifyLoginOtp(body){
  const email=normalizeEmail(body?.email),target=await context(email);
  return otp.consume({...target,code:body?.otp,challengeId:body?.challengeId},async client=>{
   const current=await context(email,client,true);
   if(current.kind!==target.kind||current.binding!==target.binding)throw problem('Account state changed. Please request a new OTP.',409,'DRIVER_AUTH_STATE_CHANGED');
   if(current.kind==='rejection'){
    if(!rejectionKey)throw problem('Rejected application sign-in is temporarily unavailable.',503,'DRIVER_REJECTION_HOLD');
    const now=Math.floor(date().getTime()/1000);
    const token=jwt.sign({tokenType:'driver_rejection',rejectionId:current.row._id,originalDriverMongoId:current.row.originalDriverMongoId,rf:rejectionFingerprint(current.row),iat:now},rejectionKey,{algorithm:'HS256',issuer:'asan-postgres-driver-rejection',audience:'asan-driver-rejection',expiresIn:600});
    return{...rejectionResult(current.row),token,accessToken:token,tokenType:'Bearer',expiresIn:'10m'};
   }
   const row=await driverById(current.row._id,client,true);
   const session=await sessions.issueSession({kind:'driver',accountId:row._id},client);
   return{...session,success:true,...statusInfo(row),tokenType:'Bearer',data:safeDriver(row)};
  });
 }
 async function authenticate(token,client=pool,lock=false){
  const actor=await sessions.verifyAccess(token,{kind:'driver'},client);
  const row=await driverById(actor.id??actor._id,client,lock);
  if(Number(actor.sessionVersion)!==Number(row.sessionVersion??0))throw problem('Sign in again.',401,'SESSION_REVOKED');
  return{actor,row};
 }
 async function me(token){const{row}=await authenticate(token);return{success:true,...statusInfo(row),data:safeDriver(row)};}
 async function logout(token,body={}){
  const tokenValue=typeof body.fcmToken==='string'?body.fcmToken.trim():'';
  if(tokenValue.length>4096)throw problem('Invalid notification token.');
  const{actor}=await authenticate(token);
  // Session service owns revocation. Shared multi-device presence belongs to Task 7.
  await sessions.revokeSession({kind:'driver',accessToken:token});
  return transaction(async client=>{
   const row=await driverById(actor.id??actor._id,client,true);
   const token=typeof body.fcmToken==='string'?body.fcmToken.trim():'';
   if(token.length>4096)throw problem('Invalid notification token.');
   const tokens=Array.isArray(row.fcmTokens)?row.fcmTokens.filter(value=>value!==token):[];
   await client.query('UPDATE asan_app.drivers SET "fcmTokens"=$2::jsonb,"updatedAt"=$3 WHERE "_id"=$1',[row._id,JSON.stringify(tokens),date()]);
   return{success:true,message:'Logged out successfully'};
  });
 }
 async function rejectionFromToken(token,client=pool,lock=false){
  if(!rejectionKey)throw problem('Rejected application status is temporarily unavailable.',503,'DRIVER_REJECTION_HOLD');
  let decoded;try{decoded=jwt.verify(token,rejectionKey,{algorithms:['HS256'],issuer:'asan-postgres-driver-rejection',audience:'asan-driver-rejection',clockTimestamp:Math.floor(date().getTime()/1000)});}catch{throw problem('Sign in again to view your application.',401);}
  if(decoded.tokenType!=='driver_rejection'||typeof decoded.rejectionId!=='string'||typeof decoded.originalDriverMongoId!=='string'||typeof decoded.rf!=='string'||!Number.isInteger(decoded.exp)||!Number.isInteger(decoded.iat)||decoded.exp-decoded.iat>600)throw problem('Invalid application access token.',401);
  const row=(await client.query('SELECT * FROM asan_app.rejecteddrivers WHERE "_id"=$1 AND "originalDriverMongoId"=$2 AND active=true AND acknowledged=false AND "emailSent"=true'+(lock?' FOR UPDATE':''),[decoded.rejectionId,decoded.originalDriverMongoId])).rows[0];
  if(!row||decoded.rf!==rejectionFingerprint(row))throw problem('Application access is no longer valid.',401);
  return row;
 }
 async function rejectionStatus(token){
  // Ordinary current sessions may ask about their status, but a revoked/deleted
  // identity never gains privileged access through this polling route.
  try{const{row}=await authenticate(token);return{success:true,rejected:false,...statusInfo(row)};}catch(error){if(error.status===503)throw error;}
  return rejectionResult(await rejectionFromToken(token));
 }
 async function acknowledgeRejection(token){return transaction(async client=>{
  const row=await rejectionFromToken(token,client,true);
  await client.query('UPDATE asan_app.rejecteddrivers SET active=false,acknowledged=true,"acknowledgedAt"=$2,"updatedAt"=$2 WHERE "_id"=$1',[row._id,date()]);
  // Invalidate old code rows. New-code budgets remain durable and are not reset.
  await client.query('DELETE FROM asan_app.otps WHERE email=$1 AND purpose IN (\'driver_login\',\'driver_register\')',[row.email]);
  return{success:true,message:'Driver rejection acknowledged successfully',acknowledged:true,nextStep:'signin'};
 });}
 return Object.freeze({sendLoginOtp,verifyLoginOtp,me,logout,rejectionStatus,acknowledgeRejection,sendRegisterOtp:registration?.sendRegisterOtp??held,verifyRegisterOtp:held,registration,authenticate});
}

export function createPostgresDriverAuthRouter(service){
 const router=express.Router();
 const run=fn=>async(req,res)=>{res.set('Cache-Control','no-store');try{return res.json(await fn(req));}catch(error){if(error.retryAfterSeconds)res.set('Retry-After',String(error.retryAfterSeconds));const status=error.status??error.statusCode;return res.status(Number.isInteger(status)&&status>=400&&status<600?status:503).json({success:false,code:error.code??'DRIVER_AUTH_UNAVAILABLE',message:status?error.message:'Driver authentication temporarily unavailable.',...(error.retryAfterSeconds?{retryAfter:error.retryAfterSeconds}:{})});}};
 router.post('/send-login-otp',run(req=>service.sendLoginOtp(req.body)));
 router.post('/verify-login-otp',run(req=>service.verifyLoginOtp(req.body)));
 router.post('/send-register-otp',run(req=>service.sendRegisterOtp(req.body)));
 router.post('/verify-register-otp',service.registration?postgresDriverRegistrationHttp(service.registration):run(req=>service.verifyRegisterOtp(req.body)));
 router.get('/me',run(req=>service.me(bearer(req))));
 router.post('/logout',run(req=>service.logout(bearer(req),req.body)));
 router.get('/rejection-status',run(req=>service.rejectionStatus(bearer(req))));
 router.post('/acknowledge-rejection',run(req=>service.acknowledgeRejection(bearer(req))));
 return router;
}
