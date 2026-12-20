import {createHash,randomBytes} from 'node:crypto';
const fault=(message,status=400,code='INSTITUTE_REQUEST_INVALID')=>Object.assign(new Error(message),{status,code,publicMessage:true});
const normalize=v=>v.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
const clean=(v,max)=>typeof v==='string'&&v.trim()&&v.trim().length<=max&&!/[\x00-\x1f\x7f]/.test(v)?v.trim():null;
const isId=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const duplicate=()=>fault('A request already exists or this school was already approved.',409,'INSTITUTE_REQUEST_EXISTS');
const emailOf=v=>{const email=clean(v,254);if(!email||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw fault('Enter a valid school email.');return email.toLowerCase();};
const view=r=>({id:r.id,schoolReference:r.school_reference,schoolName:r.school_name,contactName:r.contact_name,email:r.email,campus:r.campus,status:r.state,submittedAt:r.created_at,decidedAt:r.decided_at,notificationStatus:r.notification_status??null});
function input(body){
 const reference=clean(body?.schoolReference,128)?.toLowerCase(),schoolName=clean(body?.schoolName,200),contactName=clean(body?.contactName,100),email=emailOf(body?.email),c=body?.instituteLocation;
 if(!reference||!/^[a-z0-9][a-z0-9:-]{2,127}$/.test(reference)||!schoolName||!contactName||!clean(c?.address,500)||
  !Number.isFinite(c.lat)||!Number.isFinite(c.lng)||Math.abs(c.lat)>90||Math.abs(c.lng)>180)throw fault('Enter the school reference, contact and campus.');
 const campus={lat:c.lat,lng:c.lng,address:clean(c.address,500)};
 const ctx={email,purpose:'institute_request_email',subject:reference,binding:createHash('sha256').update(JSON.stringify([reference,schoolName,contactName,email,campus])).digest('hex')};
 return {reference,schoolName,contactName,email,campus,ctx};
}
export function createInstituteRegistrationReview(pool,{otp,now=()=>new Date()}={}){
 if(!pool?.query||!pool?.connect||!otp?.issue||!otp?.consume)throw TypeError('School request dependencies missing');
 const time=()=>new Date(now());
 async function ensureAdmin(actor,c,lock=false){
  if(!isId(actor?.id)||actor.role!=='superadmin'||!Number.isSafeInteger(Number(actor.sessionVersion)))throw fault('Super Admin access required.',403);
  const row=(await c.query('SELECT role,"isActive","sessionVersion" FROM asan_app.admins WHERE "_id"=$1'+(lock?' FOR SHARE':''),[actor.id])).rows[0];
  if(row?.role!=='superadmin'||row.isActive!==true||Number(row.sessionVersion)!==Number(actor.sessionVersion))throw fault('Super Admin access required.',403);
 }
 async function sendOtp(body){
  const v=input(body);
  const r=await otp.issue(v.ctx);
  return {success:true,challengeId:r.challengeId,expiresIn:r.expiresInSeconds};
 }
 async function submit(body){
  const v=input(body),code=body?.otp,challengeId=body?.challengeId;
  if(typeof code!=='string'||!/^[0-9]{6}$/.test(code)||typeof challengeId!=='string'||!/^[a-f0-9]{48}$/.test(challengeId))throw fault('Enter the email verification code.');
  try{return await otp.consume({...v.ctx,code,challengeId},async c=>{
   const id=randomBytes(12).toString('hex'),date=time();
   await c.query('INSERT INTO asan_app.institute_registration_requests(id,school_reference,school_name,school_name_key,contact_name,email,campus,created_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)',[id,v.reference,v.schoolName,normalize(v.schoolName),v.contactName,v.email,JSON.stringify(v.campus),date]);
   await c.query('INSERT INTO asan_app.institute_registration_mail_outbox(request_id,created_at) VALUES($1,$2)',[id,date]);
   return {success:true,status:'pending',requestId:id};
  });}catch(e){if(e.code==='23505')throw duplicate();throw e;}
 }
 async function list(actor,state='pending'){
  await ensureAdmin(actor,pool);
  if(!['pending','approved','rejected'].includes(state))throw fault('Unknown review status.');
  const r=await pool.query('SELECT q.id,q.school_reference,q.school_name,q.contact_name,q.email,q.campus,q.state,q.created_at,q.decided_at,m.status AS notification_status FROM asan_app.institute_registration_requests q LEFT JOIN asan_app.institute_registration_mail_outbox m ON m.request_id=q.id WHERE q.state=$1 ORDER BY q.created_at,q.id LIMIT 100',[state]);
  return {data:r.rows.map(view)};
 }
 async function decide(actor,id,body){
  const decision=body?.decision,note=clean(body?.note,500);
  if(!isId(id)||!['approved','rejected'].includes(decision)||!note||(decision==='approved'&&body?.contactVerified!==true))throw fault('Record a reason and confirm school contact before approving.');
  const c=await pool.connect();try{
   await c.query('BEGIN');await ensureAdmin(actor,c,true);
   const date=time();
   const r=await c.query("UPDATE asan_app.institute_registration_requests SET state=$2,decided_by=$3,decided_at=$4,decision_note=$5,approved_until=$6 WHERE id=$1 AND state='pending' RETURNING id,school_reference,school_name,contact_name,email,campus,state,created_at,decided_at",[id,decision,actor.id,date,note,decision==='approved'?new Date(+date+7*86400000):null]);
   if(r.rows.length!==1)throw fault('This request has already been decided or was not found.',409);
   await c.query('COMMIT');return {success:true,data:view(r.rows[0])};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});if(e.code==='23505')throw duplicate();throw e;}finally{c.release();}
 }
 async function resolveVerifiedOwner(ref,client){
  if(typeof ref!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9:-]{2,127}$/.test(ref))return null;
  // The exact server-approved row is the only authority; unreviewed input is never trusted.
  const {rows:[r]}=await (client??pool).query("SELECT school_reference,school_name,email,campus FROM asan_app.institute_registration_requests WHERE school_reference=$1 AND state='approved' AND approved_until>$2"+(client?" FOR SHARE":""),[ref.toLowerCase(),time()]);
  return r?{status:'verified',schoolReference:r.school_reference,schoolName:r.school_name,ownerEmail:r.email,campus:r.campus}:null;
 }
 return Object.freeze({sendOtp,submit,list,decide,resolveVerifiedOwner});
}

// Deliberately not started by the shipping runtime. Outbox entries do not send any
// mail until a separately configured internal recipient and reviewed worker are enabled.
export function parseInstituteReviewRecipients(value){
 if(typeof value!=='string'||value.length>520)throw TypeError('Two internal inboxes must be configured');
 const entries=value.split(',').map(emailOf);
 if(entries.length!==2||new Set(entries).size!==2)throw TypeError('Two distinct internal inboxes must be configured');
 return Object.freeze(entries);
}
export function createInstituteRequestMailer(pool,{notificationEmails,deliver}={}){
 if(!pool?.query||typeof deliver!=='function')throw TypeError('Internal mail configuration required');
 const to=parseInstituteReviewRecipients(notificationEmails);
 return async ()=>{
  const {rows:[r]}=await pool.query("UPDATE asan_app.institute_registration_mail_outbox SET status='sending',claimed_at=CURRENT_TIMESTAMP WHERE request_id=(SELECT request_id FROM asan_app.institute_registration_mail_outbox WHERE status='queued' ORDER BY created_at,request_id LIMIT 1 FOR UPDATE SKIP LOCKED) AND status='queued' RETURNING request_id");
  if(!r)return 'idle';
  const id=r.request_id;let result,timer;const abort=new AbortController();
  try{
   result=await Promise.race([Promise.resolve().then(()=>deliver({to,subject:'School registration request needs review',text:'A school submitted a verified email request. Review it in https://admin.asanrides.com/ under School Requests. Reference: '+id,idempotencyKey:'school-request/'+id,signal:abort.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{abort.abort();reject(Error('mail receipt missing'));},8000);})]);
   if(result?.accepted!==true||!clean(result.id,200))throw Error('mail receipt missing');
   await pool.query("UPDATE asan_app.institute_registration_mail_outbox SET status='sent',provider_id=$2 WHERE request_id=$1 AND status='sending'",[id,result.id]);
   return 'sent';
  }catch{
   await pool.query("UPDATE asan_app.institute_registration_mail_outbox SET status='uncertain' WHERE request_id=$1 AND status='sending'",[id]);
   return 'uncertain'; // no automatic duplicate mail when the outcome is ambiguous
  }finally{clearTimeout(timer);abort.abort();}
 };
}
