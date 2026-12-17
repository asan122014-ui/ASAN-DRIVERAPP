import {createParentAccountActions} from './parentAccountActions.js';
import {randomBytes,createHash} from 'node:crypto';
import express from 'express';

// SQL-only Parent authentication. Explicit adapters are required; importing this
// module never opens a provider, database, listener, timer or .env file.
const problem=(message,status=400,code='PARENT_AUTH_INVALID')=>Object.assign(new Error(message),{status,code});
const emailOf=value=>typeof value==='string'&&value.length<=254?value.trim().toLowerCase():'';
const validEmail=value=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const text=(value,max,label)=>{if(typeof value!=='string'||!value.trim()||value.length>max)throw problem(`Enter a valid ${label}.`);return value.trim();};
const codeOf=value=>{if(typeof value!=='string'||!/^\d{6}$/.test(value))throw problem('Enter a valid 6-digit OTP.');return value;};
const phoneOf=value=>{
 if(typeof value!=='string'||value.length>32)return null;
 const cleaned=value.trim().replace(/[\s()-]/g,'');
 if(/^\+\d{8,15}$/.test(cleaned))return cleaned;
 if(/^[6-9]\d{9}$/.test(cleaned))return '+91'+cleaned;
 if(/^91[6-9]\d{9}$/.test(cleaned))return '+'+cleaned;
 return null;
};
const phoneVariants=value=>{const digits=value.replace(/\D/g,'');return [...new Set([value,digits,...(digits.length===12&&digits.startsWith('91')?[digits.slice(2)]:[])])];};
const coordinates=(latitude,longitude)=>{
 const valid=value=>(typeof value==='number'||typeof value==='string'&&value.trim()!=='')&&Number.isFinite(Number(value));
 if(!valid(latitude)||!valid(longitude))throw problem('Valid latitude and longitude are required.');
 const lat=Number(latitude),lng=Number(longitude);
 if(lat< -90||lat>90||lng< -180||lng>180)throw problem('Latitude or longitude is outside the valid range.');
 return {type:'Point',coordinates:[lng,lat]};
};
const safeParent=row=>row?{_id:row._id,id:row._id,name:row.name,email:row.email,phone:row.phone,address:row.address,homeLocation:row.homeLocation,
 accountSource:row.accountSource,instituteId:row.instituteId,instituteName:row.instituteName,instituteReference:row.instituteReference,
 driverId:row.driverId,driverIds:[...new Set([...(Array.isArray(row.driverIds)?row.driverIds:[]),row.driverId].filter(Boolean))],
 isActive:row.isActive,profilePhoto:row.profilePhoto,referralCode:row.referralCode,referredBy:row.referredBy,
 createdAt:row.createdAt,updatedAt:row.updatedAt}:null;
const bearer=req=>{const match=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')??'');if(!match||match[1].length>8192)throw problem('Parent authentication token missing.',401);return match[1];};
const sha=value=>createHash('sha256').update(value).digest('hex');

export function createParentAuth(database,{sessions,otp,securityEmailFrom,accountActions,now=()=>new Date()}={}){
 if(typeof database?.query!=='function'||typeof database?.connect!=='function')throw new TypeError('A PostgreSQL pool is required');
 if(!sessions||!otp)throw new TypeError('Explicit PostgreSQL session and OTP services are required');
 const authRouter=express.Router(),emailRouter=express.Router(),profileRouter=express.Router();
 const actions=accountActions?createParentAccountActions(database,{...accountActions,sessions,otp,now}):null;
 if(actions)profileRouter.use(actions.profileRouter);
 async function tx(work){const c=await database.connect();try{await c.query('BEGIN');const result=await work(c);await c.query('COMMIT');return result;}catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}}
 const email=value=>{const normalized=emailOf(value);if(!validEmail(normalized))throw problem('Enter a valid email address.');return normalized;};
 async function byEmail(value,c=database,lock=false){return (await c.query('SELECT * FROM asan_app.parents WHERE lower(btrim(email))=$1'+(lock?' FOR UPDATE':''),[value])).rows[0];}
 async function current(id,c=database,lock=false){
  const row=(await c.query('SELECT * FROM asan_app.parents WHERE "_id"=$1'+(lock?' FOR UPDATE':''),[id])).rows[0];
  if(!row||row.deletedAt||row.isActive!==true)throw problem('Parent account is inactive or unavailable.',403);
  return row;
 }
 const loginContext=row=>({email:emailOf(row.email),purpose:'parent_login',subject:row._id,binding:JSON.stringify([emailOf(row.email),Number(row.sessionVersion??0)])});
 const registerContext=value=>({email:value,purpose:'parent_register',subject:value,binding:value});
 const changeContexts=(row,next)=>['parent_email_current','parent_email_new'].map((purpose,i)=>({email:i?next:emailOf(row.email),purpose,subject:row._id,binding:JSON.stringify([emailOf(row.email),next,Number(row.sessionVersion??0)])}));
 async function verifyRequest(req,c=database){const actor=await sessions.verifyAccess(bearer(req),{kind:'parent'},c);const row=await current(String(actor.id??actor._id),c);return {actor,row};}
 const authenticated=async(req,res,next)=>{try{const value=await verifyRequest(req);req.parent=value.row;req.sqlParentActor=value.actor;return next();}catch(error){return sendError(res,error);}};
 function sendError(res,error){
  const duplicate=error?.code==='23505';const status=duplicate?409:Number(error?.status??error?.statusCode)||503;
  const safe=status>=400&&status<500?error.message:'Authentication temporarily unavailable.';
  const retry=error?.retryAfterSeconds??error?.secondsRemaining;
  if(status===429&&Number.isFinite(retry))res.set('Retry-After',String(retry));
  return res.status(status).json({success:false,code:duplicate?'PARENT_AUTH_DUPLICATE':error?.code??'PARENT_AUTH_UNAVAILABLE',message:duplicate?'Email or phone number is already registered.':safe,...(status===429&&Number.isFinite(retry)?{retryAfter:retry}:{})});
 }
 const handler=work=>async(req,res)=>{try{await work(req,res);}catch(error){sendError(res,error);}};
 async function sendLogin(body){
  const address=email(body?.email),row=await byEmail(address);
  if(!row)throw problem('No Parent account found with this email. Please register first.',404);
  await current(row._id);
  // Existing static store-review codes are deliberately not enabled by the SQL
  // migration. This explicit hold cannot be bypassed using public input.
  if(row.isPlayReviewAccount===true)throw problem('Store-review sign-in requires separately reviewed configuration.',503,'PARENT_REVIEW_AUTH_HOLD');
  const result=await otp.issue(loginContext(row));return {success:true,message:'Login OTP sent successfully',expiresIn:result.expiresInSeconds};
 }
 async function verifyLogin(body){
  const address=email(body?.email),code=codeOf(body?.otp),row=await byEmail(address);
  if(!row)throw problem('Parent account not found.',404);
  await current(row._id);
  if(row.isPlayReviewAccount===true)throw problem('Store-review sign-in requires separately reviewed configuration.',503,'PARENT_REVIEW_AUTH_HOLD');
  return otp.consume({...loginContext(row),code},async c=>{
   const locked=await current(row._id,c,true);
   if(emailOf(locked.email)!==address||Number(locked.sessionVersion??0)!==Number(row.sessionVersion??0))throw problem('Account changed. Request another OTP.',409);
   const credentials=await sessions.issueSession({kind:'parent',accountId:locked._id},c);
   return {...credentials,success:true,message:'Login successful',data:safeParent(locked)};
  });
 }
 async function sendRegister(body){
  const address=email(body?.email);
  if(await byEmail(address))throw problem('This email is already registered. Please sign in instead.',409);
  const result=await otp.issue(registerContext(address));return {success:true,message:'Registration OTP sent successfully',expiresIn:result.expiresInSeconds};
 }
 async function verifyRegister(body){
  const address=email(body?.email),code=codeOf(body?.otp),name=text(body?.name,200,'name'),addressText=text(body?.address,2000,'address');
  const phone=phoneOf(body?.phone);if(!phone)throw problem('Enter a valid phone number.');
  const location=coordinates(body?.latitude,body?.longitude);
  return otp.consume({...registerContext(address),code},async c=>{
   // Email lock is distinct from OTP identity lock; normalized phone advisory
   // lock prevents variants racing registration and profile writes in SQL.
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['parent-phone:'+phone.replace(/\D/g,'')]);
   if(await byEmail(address,c))throw problem('This email is already registered. Please sign in instead.',409);
   if((await c.query('SELECT 1 FROM asan_app.parents WHERE phone=ANY($1::text[]) LIMIT 1',[phoneVariants(phone)])).rows.length)throw problem('Phone number is already registered.',409);
   const id=randomBytes(12).toString('hex'),date=new Date(now());
   const row=(await c.query(`INSERT INTO asan_app.parents("_id",name,email,phone,address,"homeLocation","accountSource","isActive","sessionVersion","createdAt","updatedAt") VALUES($1,$2,$3,$4,$5,$6::jsonb,'individual',true,0,$7,$7) RETURNING *`,[id,name,address,phone,addressText,JSON.stringify(location),date])).rows[0];
   const credentials=await sessions.issueSession({kind:'parent',accountId:id},c);
   return {...credentials,success:true,message:'Parent registered successfully',data:safeParent(row)};
  });
 }
 function profileUpdates(body,row){
  if(!body||typeof body!=='object'||Array.isArray(body))throw problem('Invalid profile changes.');
  const updates={};
  if(body.name!==undefined)updates.name=text(body.name,200,'name');
  if(body.address!==undefined)updates.address=text(body.address,2000,'address');
  if(body.email!==undefined&&email(body.email)!==emailOf(row.email))throw problem('Verify your current and new email using the email-change process.',403);
  const lat=body.latitude!==undefined,lng=body.longitude!==undefined;
  if(lat!==lng)throw problem('Latitude and longitude must be provided together.');
  if(lat){if(row.accountSource==='institute')throw problem('Your Institute manages pickup location. Contact your transport coordinator.',403);updates.homeLocation=coordinates(body.latitude,body.longitude);}
  if(!Object.keys(updates).length)throw problem('No valid profile fields were provided.');
  return updates;
 }
 async function updateProfile(req){return tx(async c=>{
  const locked=await current(req.parent._id,c,true);await verifyRequest(req,c);const updates=profileUpdates(req.body,locked),keys=Object.keys(updates),values=keys.map(k=>k==='homeLocation'?JSON.stringify(updates[k]):updates[k]);
  values.push(locked._id);
  const changed=(await c.query(`UPDATE asan_app.parents SET ${keys.map((k,i)=>'"'+k+'"=$'+(i+1)+(k==='homeLocation'?'::jsonb':'')).join(',')},"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=$${values.length} RETURNING *`,values)).rows[0];
  return {success:true,message:'Parent updated successfully',data:safeParent(changed)};
 });}
 function assertSecurityFrom(){if(typeof securityEmailFrom!=='string'||!securityEmailFrom.trim()||securityEmailFrom.length>254)throw problem('Email-change security sender is not configured.',503,'PARENT_EMAIL_CHANGE_HOLD');}
 async function sendEmailChange(req){
  assertSecurityFrom();const {row}=await verifyRequest(req),next=email(req.body?.email);
  if(next===emailOf(row.email))throw problem('Enter a different valid email address.');
  if(await byEmail(next))throw problem('Email is already registered.',409);
  const result=await otp.issuePair(changeContexts(row,next));
  return {success:true,challengeId:result.challengeId,message:'Separate verification codes were sent to your current and new email.'};
 }
 async function verifyEmailChange(req){
  assertSecurityFrom();const {row}=await verifyRequest(req),next=email(req.body?.email);
  if(next===emailOf(row.email))throw problem('Enter a different valid email address.');
  const challenge=typeof req.body?.challengeId==='string'?req.body.challengeId.split('.'):[];
  if(challenge.length!==2||challenge.some(id=>!/^[a-f0-9]{48}$/.test(id)))throw problem('Invalid or expired verification codes.');
  const contexts=changeContexts(row,next).map((context,i)=>({...context,challengeId:challenge[i],code:codeOf(i?req.body?.otp:req.body?.currentOtp)}));
  return otp.consumeMany(contexts,async c=>{
   const locked=await current(row._id,c,true);await verifyRequest(req,c);
   if(locked.email!==row.email||Number(locked.sessionVersion??0)!==Number(row.sessionVersion??0))throw problem('Account changed. Sign in again.',409);
   if(await byEmail(next,c))throw problem('Email is already registered.',409);
   if(req.body?.profileUpdates!=null&&(typeof req.body.profileUpdates!=='object'||Array.isArray(req.body.profileUpdates)))throw problem('Invalid profile changes.');
   const updates=req.body?.profileUpdates&&Object.keys(req.body.profileUpdates).length?profileUpdates(req.body.profileUpdates,locked):{};
   const keys=Object.keys(updates),values=keys.map(k=>k==='homeLocation'?JSON.stringify(updates[k]):updates[k]);values.push(next,locked._id);
   await c.query(`UPDATE asan_app.parents SET ${keys.map((k,i)=>'"'+k+'"=$'+(i+1)+(k==='homeLocation'?'::jsonb':'')).concat(['email=$'+(keys.length+1),'"sessionVersion"=COALESCE("sessionVersion",0)+1','"updatedAt"=CURRENT_TIMESTAMP']).join(',')} WHERE "_id"=$${values.length}`,values);
   await c.query(`UPDATE asan_app.authsessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE kind='parent' AND "accountId"=$1 AND "revokedAt" IS NULL`,[locked._id]);
   // No email provider is called here. The notice and identity update commit
   // together; Task 4 dispatch must still be explicitly enabled by the owner.
   const outboxId='parent-email-change-'+sha(contexts[0].challengeId+':'+contexts[1].challengeId);
   const notice={from:securityEmailFrom,to:[emailOf(locked.email)],subject:'ASAN Rides: your login email changed',text:'Your ASAN Rides login email was changed after verification. Previous sessions have been revoked. If you did not approve this, contact ASAN Rides support immediately.'};
   await c.query(`INSERT INTO asan_app.admin_email_outbox("_id",message,status,"createdAt","availableAt") VALUES($1,$2::jsonb,'pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) ON CONFLICT("_id") DO NOTHING`,[outboxId,JSON.stringify(notice)]);
   return {success:true,signInRequired:true,message:'Email verified and changed. Sign in using your new email.'};
  });
 }
 authRouter.post('/send-login-otp',handler(async(req,res)=>res.json(await sendLogin(req.body))));
 authRouter.post('/verify-login-otp',handler(async(req,res)=>res.json(await verifyLogin(req.body))));
 authRouter.post('/send-register-otp',handler(async(req,res)=>res.json(await sendRegister(req.body))));
 authRouter.post('/verify-register-otp',handler(async(req,res)=>res.status(201).json(await verifyRegister(req.body))));
 emailRouter.post('/send-otp',authenticated,handler(async(req,res)=>res.json(await sendEmailChange(req))));
 emailRouter.post('/verify-otp',authenticated,handler(async(req,res)=>res.json(await verifyEmailChange(req))));
 profileRouter.put('/logout',authenticated,handler(async(req,res)=>{
  if(req.body?.parentId!==undefined&&String(req.body.parentId)!==String(req.parent._id))throw problem('You cannot logout another Parent account.',403);
  const token=req.body?.fcmToken;
  if(token!==undefined&&(typeof token!=='string'||token.length>4096))throw problem('Invalid device token.');
  await tx(async c=>{
   const row=await current(req.parent._id,c,true),{actor}=await verifyRequest(req,c);
   await c.query(`UPDATE asan_app.authsessions SET "revokedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=$1 AND "accountId"=$2 AND kind='parent'`,[actor.sid??actor.sessionId,row._id]);
   if(token?.trim()&&actions)await actions.service.releaseToken(c,row._id,actor.sid??actor.sessionId,token);
   if(token?.trim()&&!actions)await c.query(`UPDATE asan_app.parents SET "fcmTokens"=COALESCE((SELECT jsonb_agg(value) FROM jsonb_array_elements_text(COALESCE("fcmTokens",'[]'::jsonb)) value WHERE value<>$2),'[]'::jsonb),"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=$1`,[row._id,token.trim()]);
  });
  res.json({success:true,message:'Logout successful'});
 }));
 profileRouter.get('/me',authenticated,handler(async(req,res)=>res.json({success:true,data:safeParent(req.parent)})));
 profileRouter.put('/me',authenticated,handler(async(req,res)=>res.json(await updateProfile(req))));
 const own=(req,res,next)=>String(req.params.id)===String(req.parent._id)?next():res.status(403).json({success:false,message:'You cannot access another Parent account.'});
 profileRouter.get('/:id',authenticated,own,handler(async(req,res)=>res.json({success:true,data:safeParent(req.parent)})));
 profileRouter.put('/:id',authenticated,own,handler(async(req,res)=>res.json(await updateProfile(req))));
 return Object.freeze({authRouter,emailRouter,profileRouter,...(actions?{childRouter:actions.childRouter,deviceRouter:actions.deviceRouter,accountActions:actions.service}:{}),service:Object.freeze({sendLogin,verifyLogin,sendRegister,verifyRegister,sendEmailChange,verifyEmailChange,updateProfile,authenticated})});
}
