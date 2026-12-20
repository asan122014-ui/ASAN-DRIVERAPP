import {createHash,randomBytes} from 'node:crypto';
import bcrypt from 'bcryptjs';

const fail=(message,status=400,code='INSTITUTE_SELF_SIGNUP_INVALID')=>Object.assign(new Error(message),{status,code,publicMessage:true});
const unavailable=()=>fail('School authority could not be verified. Use the official school administrator email.',403,'INSTITUTE_OWNER_NOT_VERIFIED');
const invalid=()=>fail('Check your school details and verification code.');
const duplicate=()=>fail('This school or email is already registered. Sign in instead.',409,'INSTITUTE_ALREADY_REGISTERED');
const clean=(v,n)=>typeof v==='string'&&v.trim().length>0&&v.trim().length<=n&&!/[\x00-\x1f\x7f]/.test(v)?v.trim():null;
const normalizedName=s=>s.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
const refValid=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9:-]{2,127}$/.test(v);
const emailValue=v=>{const s=clean(v,254);return s&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)?s.toLowerCase():null;};
const locationValue=p=>p&&typeof p.lat==='number'&&typeof p.lng==='number'&&Number.isFinite(p.lat)&&Number.isFinite(p.lng)&&Math.abs(p.lat)<=90&&Math.abs(p.lng)<=180?{lat:p.lat,lng:p.lng,address:clean(p.address,500)??''}:null;
const hash=s=>createHash('sha256').update(s).digest('hex');

export function createInstituteSelfSignup(pool,{otp,sessions,resolveVerifiedOwner,now=()=>new Date()}={}){
 if(!pool?.query||!otp?.issue||!otp?.consume||!sessions?.issueAccess||typeof resolveVerifiedOwner!=='function')throw TypeError('Verified school ownership source required');
 // resolveVerifiedOwner is a server-side adapter to an independently verified source.
 // Its input is only a public school reference; requester data must never create authority.
 async function verified(body,client){
  const rawRef=body?.schoolReference,ref=refValid(rawRef)?rawRef.toLowerCase():null,email=emailValue(body?.email),location=locationValue(body?.instituteLocation);
  if(!refValid(ref)||!email||!location||(body?.role!==undefined&&body.role!=='Institute Admin'))throw invalid();
  const row=await resolveVerifiedOwner(ref,client);
  const schoolName=clean(row?.schoolName,200),verifiedEmail=emailValue(row?.ownerEmail);
  const campus=locationValue(row?.campus);
  if(row?.status!=='verified'||!schoolName||!verifiedEmail||email!==verifiedEmail||row.schoolReference!==ref||!campus||
    Math.abs(location.lat-campus.lat)>0.005||Math.abs(location.lng-campus.lng)>0.005)throw unavailable();
  const nameKey=normalizedName(schoolName);
  const ctx={email,purpose:'institute_self_signup',subject:ref,binding:hash(JSON.stringify([ref,schoolName,verifiedEmail,campus,location]))};
  return {ref,email,location:campus,schoolName,nameKey,ctx};
 }
 async function available(c,v){
  const r=await c.query("SELECT EXISTS(SELECT 1 FROM asan_app.institute_self_signup_claims WHERE school_reference=$1 OR school_name_key=$2) OR EXISTS(SELECT 1 FROM asan_app.institutes WHERE lower(regexp_replace(btrim(name),'[[:space:]]+',' ','g'))=$2 OR lower(btrim(\"adminEmail\"))=$3) OR EXISTS(SELECT 1 FROM asan_app.institute_users WHERE lower(btrim(email))=$3) AS claimed",[v.ref,v.nameKey,v.email]);
  if(r.rows[0]?.claimed!==false)throw duplicate();
 }
 async function sendOtp(body){
  const v=await verified(body);await available(pool,v);
  const c=await otp.issue(v.ctx);return {success:true,challengeId:c.challengeId,expiresIn:c.expiresInSeconds};
 }
 async function signup(body){
  const name=clean(body?.name,100),pw=body?.password,code=body?.otp,challengeId=body?.challengeId;
  if(!name||typeof pw!=='string'||pw.length<8||Buffer.byteLength(pw)>72||typeof code!=='string'||!/^[0-9]{6}$/.test(code)||
    typeof challengeId!=='string'||!/^[0-9a-f]{48}$/.test(challengeId))throw invalid();
  const v=await verified(body);await available(pool,v);
  const password=await bcrypt.hash(pw,12);
  try{return await otp.consume({...v.ctx,code,challengeId},async c=>{
   // Unique school reference, normalized school name and owner email are durable.
   // The OTP, school, first admin and new session are committed together.
   const fresh=await verified(body,c);
   if(fresh.ctx.binding!==v.ctx.binding)throw unavailable();
   await available(c,v);
   const id=randomBytes(12).toString('hex'),uid=randomBytes(12).toString('hex'),accessCode='ASAN-'+randomBytes(16).toString('hex').toUpperCase(),date=new Date(now());
   const loc=JSON.stringify(v.location);
   await c.query('INSERT INTO asan_app.institutes("_id",name,code,"adminEmail",location,"createdAt","updatedAt") VALUES($1,$2,$3,$4,$5::jsonb,$6,$6)',[id,v.schoolName,accessCode,v.email,loc,date]);
   await c.query('INSERT INTO asan_app.institute_self_signup_claims(school_reference,school_name_key,owner_email,institute_id,created_at) VALUES($1,$2,$3,$4,$5)',[v.ref,v.nameKey,v.email,id,date]);
   await c.query('INSERT INTO asan_app.institute_users("_id",name,email,password,role,"instituteName","instituteCode","instituteLocation","sessionVersion","isActive","createdAt","updatedAt") VALUES($1,$2,$3,$4,\x27Institute Admin\x27,$5,$6,$7::jsonb,0,true,$8,$8)',[uid,name,v.email,password,v.schoolName,accessCode,loc,date]);
   const session=await sessions.issueAccess({kind:'institute',accountId:uid},c);
   return {token:session.token,user:{id:uid,_id:uid,name,email:v.email,role:'Institute Admin',instituteId:id,instituteName:v.schoolName,instituteCode:accessCode,instituteLocation:v.location,sessionVersion:0}};
  });}catch(e){if(e.code==='23505')throw duplicate();throw e;}
 }
 return Object.freeze({sendOtp,signup});
}
