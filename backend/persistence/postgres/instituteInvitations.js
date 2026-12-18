import {createHash,randomBytes} from 'node:crypto';
import bcrypt from 'bcryptjs';
const staffRoles=new Set(['Transport Manager','Accounts/Admin Staff','Viewer']);
const fault=(message,status=400,code='INSTITUTE_INVITATION_INVALID')=>Object.assign(new Error(message),{status,code,publicMessage:true});
const hash=value=>createHash('sha256').update(value).digest('hex');
const emailOf=value=>{if(typeof value!=='string'||value.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))throw fault('Enter a valid email address.');return value.trim().toLowerCase();};
const text=(value,max,label)=>{if(typeof value!=='string'||!value.trim()||value.trim().length>max||/[\x00-\x1f\x7f]/.test(value))throw fault('Enter a valid '+label+'.');return value.trim();};
const tokenHash=value=>{if(typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value))throw fault('This invitation is unavailable.',404);return hash(value);};
const publicInvite=row=>({id:row.id,email:row.email,role:row.role,instituteId:row.institute_id,instituteName:row.institute_name,status:row.status,expiresAt:row.expires_at});

export function createPostgresInstituteInvitations(pool,{sessions,otp,deliver,origin,now=Date.now,deliveryTimeoutMs=10000,allowTenantStaffInvitations=true}={}){
 if(!pool?.connect||!sessions?.issueAccess||!otp?.issue||!otp?.consume||typeof deliver!=='function')throw TypeError('Explicit SQL invitation dependencies required');
 const url=new URL(origin);if(url.protocol!=='https:'||url.origin!==origin||url.username||url.password)throw TypeError('Explicit HTTPS invitation origin required');
 if(typeof allowTenantStaffInvitations!=='boolean')throw TypeError('Explicit tenant staff invitation mode must be boolean');
 const requireIssuerLane=kind=>{if(kind==='institute'&&!allowTenantStaffInvitations)throw fault('Tenant staff invitations are unavailable.',503,'INSTITUTE_STAFF_INVITATION_HELD');};
 if(!Number.isInteger(deliveryTimeoutMs)||deliveryTimeoutMs<1||deliveryTimeoutMs>10000)throw TypeError('Invalid delivery timeout');
 const date=()=>{const value=Number(now());if(!Number.isFinite(value))throw TypeError('Invalid invitation clock');return new Date(value);};
 async function tx(work){const client=await pool.connect();try{await client.query('BEGIN');const result=await work(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK').catch(()=>{});if(error.code==='23505')throw fault('An account or active invitation already exists.',409);throw error;}finally{client.release();}}
 async function audit(client,row,status){await client.query('INSERT INTO asan_app.admin_activity_events("_id",collection,entity,operation,"recordId",details,"changedFields","occurredAt") VALUES($1,\'institute_invitations\',\'Institute invitation\',\'update\',$2,$3::jsonb,\'["status"]\'::jsonb,$4)',[randomBytes(16).toString('hex'),row.id,JSON.stringify({role:row.role,instituteName:row.institute_name,status}),date()]);}
 async function issuer(client,kind,id,version,instituteId){
  requireIssuerLane(kind);
  if(kind==='admin'){
   const row=(await client.query('SELECT * FROM asan_app.admins WHERE "_id"=$1 FOR SHARE',[id])).rows[0];
   if(!row||row.isActive!==true||row.role!=='superadmin'||Number(row.sessionVersion)!==Number(version))throw fault('Superadmin authorization is required.',403);
   return row;
  }
  const row=(await client.query('SELECT u.*,i."_id" AS tenant FROM asan_app.institute_users u JOIN asan_app.institutes i ON i.name=u."instituteName" AND i.code=u."instituteCode" WHERE u."_id"=$1 FOR SHARE OF u,i',[id])).rows[0];
  if(!row||row.deletedAt||row.isActive!==true||row.role!=='Institute Admin'||row.tenant!==instituteId||Number(row.sessionVersion)!==Number(version))throw fault('Current institute administrator authorization is required.',403);
  return row;
 }
 async function expire(client=pool){await client.query("UPDATE asan_app.institute_invitations SET status='expired',updated_at=$1 WHERE id IN (SELECT id FROM asan_app.institute_invitations WHERE status IN ('pending','ready') AND expires_at<=$1 AND ($2::boolean OR issuer_kind='admin') LIMIT 100 FOR UPDATE SKIP LOCKED)",[date(),allowTenantStaffInvitations]);}
 async function create(kind,actor,body){
  requireIssuerLane(kind);
  const email=emailOf(body?.email),role=kind==='admin'?'Institute Admin':body?.role;
  if(kind==='institute'&&!staffRoles.has(role))throw fault('Choose a permitted staff role.',403);
  const id=randomBytes(12).toString('hex'),token=randomBytes(32).toString('hex');
  const row=await tx(async client=>{
   const current=await issuer(client,kind,String(actor?.id??actor?._id??''),actor?.sessionVersion,actor?.instituteId);
   await expire(client);
   if((await client.query('SELECT 1 FROM asan_app.institute_users WHERE lower(btrim(email))=$1',[email])).rows.length)throw fault('An account already exists for this email.',409);
   const name=kind==='admin'?text(body?.instituteName,200,'institute name'):current.instituteName;
   let location=kind==='admin'?body?.instituteLocation:null;
   if(kind==='admin'){
    if((await client.query('SELECT 1 FROM asan_app.institutes WHERE lower(btrim(name))=lower(btrim($1))',[name])).rows.length)throw fault('This institute already has an account.',409);
    const coordinate=(value,max)=>typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=max;
    if(!location||!coordinate(location.lat,90)||!coordinate(location.lng,180))throw fault('Confirm a valid campus location.');
    location={lat:location.lat,lng:location.lng,address:typeof location.address==='string'?location.address.trim().slice(0,500):''};
   }
   const created=(await client.query("INSERT INTO asan_app.institute_invitations(id,token_hash,email,role,institute_id,institute_name,location,issuer_kind,issuer_id,issuer_version,status,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,'pending',$11) RETURNING *",[id,hash(token),email,role,kind==='admin'?null:current.tenant,name,location?JSON.stringify(location):null,kind,current._id,Number(current.sessionVersion),new Date(+date()+48*3600000)])).rows[0];
   await audit(client,created,'pending');return created;
  });
  const controller=new AbortController();let timer;
  try{
   const receipt=await Promise.race([Promise.resolve().then(()=>deliver({email,role,instituteName:row.institute_name,invitationUrl:origin+'/#invite='+token,idempotencyKey:'institute-invite/'+id,signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(fault('Invitation delivery was not confirmed.',503));},deliveryTimeoutMs);})]);
   if(receipt?.accepted!==true||typeof receipt.id!=='string'||!receipt.id.trim())throw fault('Invitation delivery was not confirmed.',503);
   return await tx(async client=>{
    await issuer(client,row.issuer_kind,row.issuer_id,row.issuer_version,row.institute_id);
    const ready=(await client.query("UPDATE asan_app.institute_invitations SET status='ready',provider_id=$2,updated_at=$3 WHERE id=$1 AND status='pending' AND expires_at>$3 RETURNING *",[id,receipt.id,date()])).rows[0];if(!ready)throw fault('Invitation is no longer active.',409);
    await audit(client,ready,'ready');return{success:true,invitation:publicInvite(ready)};
   });
  }catch(error){await pool.query("UPDATE asan_app.institute_invitations SET status='failed',updated_at=$2 WHERE id=$1 AND status='pending'",[id,date()]);throw error;}finally{clearTimeout(timer);controller.abort();}
 }
 async function lookup(token,client=pool,{lock=false,email}={}){
  const row=(await client.query("SELECT * FROM asan_app.institute_invitations WHERE token_hash=$1 AND status='ready' AND expires_at>$2"+(lock?' FOR UPDATE':''),[tokenHash(token),date()])).rows[0];
  if(!row||email!==undefined&&row.email!==email)throw fault('This invitation is unavailable.',404);
  await issuer(client,row.issuer_kind,row.issuer_id,row.issuer_version,row.institute_id);
  return row;
 }
 const binding=row=>({email:row.email,purpose:'institute_invite_signup',subject:row.id,binding:hash(JSON.stringify([row.token_hash,row.role,row.institute_id,row.institute_name,Number(row.issuer_version)]))});
 async function inspect(body){const row=await lookup(body?.invitationToken);return{valid:true,role:row.role,instituteName:row.institute_name,expiresAt:row.expires_at};}
 async function sendOtp(body){const email=emailOf(body?.email),row=await lookup(body?.invitationToken,pool,{email});const result=await otp.issue(binding(row));return{success:true,challengeId:result.challengeId,expiresIn:result.expiresInSeconds};}
 async function signup(body){
  const email=emailOf(body?.email),name=text(body?.name,100,'full name'),password=body?.password;
  if(typeof password!=='string'||password.length<8||Buffer.byteLength(password)>72)throw fault('Use a password of at least 8 characters and at most 72 UTF-8 bytes.');
  const row=await lookup(body?.invitationToken,pool,{email});
  if(body?.role!==undefined&&body.role!==row.role||body?.instituteName!==undefined&&body.instituteName!==row.institute_name)throw fault('Use the institute and role assigned by the invitation.',403);
  const passwordHash=await bcrypt.hash(password,12);
  return otp.consume({...binding(row),code:body?.otp,challengeId:body?.challengeId},async client=>{
   const current=await lookup(body.invitationToken,client,{lock:true,email});
   const id=randomBytes(12).toString('hex');let tenant;
   if(current.role==='Institute Admin'){
    tenant=(await client.query('INSERT INTO asan_app.institutes("_id",name,code,"adminEmail",location,"createdAt","updatedAt") VALUES($1,$2,$3,$4,$5::jsonb,$6,$6) RETURNING *',[randomBytes(12).toString('hex'),current.institute_name,'ASAN-'+randomBytes(16).toString('hex').toUpperCase(),email,JSON.stringify(current.location),date()])).rows[0];
   }else{
    tenant=(await client.query('SELECT * FROM asan_app.institutes WHERE "_id"=$1 FOR SHARE',[current.institute_id])).rows[0];if(!tenant||tenant.name!==current.institute_name)throw fault('Institute membership is unavailable.',403);
   }
   await client.query('INSERT INTO asan_app.institute_users("_id",name,email,password,role,"instituteName","instituteCode","instituteLocation","sessionVersion","isActive","createdAt","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,0,true,$9,$9)',[id,name,email,passwordHash,current.role,tenant.name,tenant.code,JSON.stringify(tenant.location),date()]);
   const session=await sessions.issueAccess({kind:'institute',accountId:id},client);
   await client.query("UPDATE asan_app.institute_invitations SET status='used',used_by=$2,updated_at=$3 WHERE id=$1",[current.id,id,date()]);
   await audit(client,current,'used');
   return{token:session.token,user:{id,_id:id,name,email,role:current.role,instituteId:tenant._id,instituteName:tenant.name,instituteCode:current.role==='Institute Admin'?tenant.code:'',instituteLocation:tenant.location,sessionVersion:0}};
  });
 }
 async function manage(kind,actor,{id,revoke=false}={}){requireIssuerLane(kind);return tx(async client=>{
  const current=await issuer(client,kind,String(actor?.id??actor?._id??''),actor?.sessionVersion,actor?.instituteId);
  const args=kind==='admin'?[]:[current.tenant],scope=kind==='admin'?"issuer_kind='admin'":"issuer_kind='institute' AND institute_id=$1";
  if(revoke){if(typeof id!=='string'||!/^[a-f0-9]{24}$/.test(id))throw fault('Invitation not found.',404);const row=(await client.query("UPDATE asan_app.institute_invitations SET status='revoked',updated_at=CURRENT_TIMESTAMP WHERE "+scope+' AND id=$'+(args.length+1)+" AND status IN ('pending','ready') RETURNING *",[...args,id])).rows[0];if(!row)throw fault('Invitation not found.',404);await audit(client,row,'revoked');return{success:true};}
  const rows=(await client.query('SELECT * FROM asan_app.institute_invitations WHERE '+scope+' ORDER BY created_at DESC LIMIT 100',args)).rows;
  return{invitations:rows.map(publicInvite)};
 });}
 return Object.freeze({createOwner:(actor,body)=>create('admin',actor,body),inviteStaff:(actor,body)=>create('institute',actor,body),inspect,sendOtp,signup,listOwner:actor=>manage('admin',actor),listStaff:actor=>manage('institute',actor),revokeOwner:(actor,id)=>manage('admin',actor,{id,revoke:true}),revokeStaff:(actor,id)=>manage('institute',actor,{id,revoke:true}),expire});
}
