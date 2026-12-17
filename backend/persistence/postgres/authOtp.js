import {createHmac,randomBytes,randomInt,timingSafeEqual} from 'node:crypto';

// Opt-in SQL authentication primitive. No dotenv, provider SDK, network or timer on import.
const DEFAULTS=Object.freeze({ttlMs:300000,cooldownMs:60000,windowMs:3600000,issueLimit:5,verifyLimit:30,maxAttempts:5,deliveryTimeoutMs:10000});
export class PostgresOtpError extends Error{
 constructor(code,status=400,retryAfterSeconds){super(code==='OTP_DELIVERY_FAILED'?'Verification delivery could not be confirmed.':code==='OTP_RATE_LIMIT'?'Please wait before trying again.':'Invalid or expired verification code.');this.name='PostgresOtpError';this.code=code;this.status=status;this.statusCode=status;if(retryAfterSeconds!==undefined){this.retryAfterSeconds=retryAfterSeconds;this.secondsRemaining=retryAfterSeconds;}}
}
const fail=(code='OTP_INVALID',status=400,retry)=>new PostgresOtpError(code,status,retry);
const normalizedEmail=value=>{if(typeof value!=='string'||value.length>254)throw fail();const email=value.trim().toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw fail();return email;};
const text=(v,max)=>{if(typeof v!=='string'||!v.length||v.length>max)throw fail();return v;};
const same=(a,b)=>{if(typeof a!=='string'||typeof b!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};

export function createPostgresOtp(pool,{secret,deliver,clock=()=>new Date(),policy={}}={}){
 if(!pool||typeof pool.connect!=='function'||typeof pool.query!=='function')throw new TypeError('An owned PostgreSQL pool is required');
 if(!(typeof secret==='string'||Buffer.isBuffer(secret))||Buffer.byteLength(secret)<32)throw new TypeError('An explicit OTP secret of at least 32 bytes is required');
 if(typeof deliver!=='function'||typeof clock!=='function')throw new TypeError('Explicit OTP delivery and clock functions are required');
 const key=Buffer.from(secret),p={...DEFAULTS,...policy};
 for(const name of Object.keys(p)){if(!Object.hasOwn(DEFAULTS,name)||!Number.isSafeInteger(p[name])||p[name]<1||p[name]>DEFAULTS[name])throw new TypeError('Unsupported OTP policy');}
 // Do not allow a smaller window or cooldown to weaken durable request limits.
 if(p.windowMs!==DEFAULTS.windowMs||p.cooldownMs!==DEFAULTS.cooldownMs)throw new TypeError('OTP window and cooldown cannot be reduced');
 const now=()=>{const value=new Date(clock());if(!Number.isFinite(value.getTime()))throw new TypeError('Invalid OTP clock');return value;};
 const mac=(domain,values)=>createHmac('sha256',key).update(JSON.stringify([domain,...values])).digest('hex');
 const input=value=>{if(!value||typeof value!=='object')throw fail();const email=normalizedEmail(value.email),purpose=text(value.purpose,64);if(!/^[a-z][a-z0-9_-]*$/.test(purpose))throw fail();const subject=text(value.subject,512),binding=text(value.binding,4096);return {...value,email,purpose,subject,binding,targetKey:mac('identity',[email,purpose]),contextHash:mac('context',[purpose,subject,binding])};};
 async function transaction(fn){const client=await pool.connect();try{await client.query('BEGIN');const value=await fn(client);await client.query('COMMIT');return value;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 async function lockLimit(client,targetKey,date){
  await client.query('INSERT INTO asan_app.auth_otp_limits(target_key,window_started_at,updated_at) VALUES($1,$2,$2) ON CONFLICT(target_key) DO NOTHING',[targetKey,date]);
  let row=(await client.query('SELECT * FROM asan_app.auth_otp_limits WHERE target_key=$1 FOR UPDATE',[targetKey])).rows[0];
  if(new Date(row.window_started_at).getTime()+p.windowMs<=date.getTime()){
   row=(await client.query('UPDATE asan_app.auth_otp_limits SET window_started_at=$2,issue_count=0,verify_count=0,updated_at=$2 WHERE target_key=$1 RETURNING *',[targetKey,date])).rows[0];
  }
  return row;
 }
 function remaining(row,date){return Math.max(1,Math.ceil((new Date(row.window_started_at).getTime()+p.windowMs-date.getTime())/1000));}
 async function confirmDelivery(data,code,id,date){
  const controller=new AbortController();let timer;
  try{
   const result=await Promise.race([Promise.resolve().then(()=>deliver({to:data.email,email:data.email,code,otp:code,purpose:data.purpose,challengeId:id,expiresAt:new Date(date.getTime()+p.ttlMs).toISOString(),signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(fail('OTP_DELIVERY_FAILED',503));},p.deliveryTimeoutMs);})]);
   if(result?.accepted!==true||typeof result.id!=='string'||!result.id.trim())throw fail('OTP_DELIVERY_FAILED',503);
  }catch{controller.abort();throw fail('OTP_DELIVERY_FAILED',503);}finally{clearTimeout(timer);}
 }
 async function invalidate(id){await pool.query("UPDATE asan_app.auth_otp_challenges SET status='failed',code_hash=NULL,updated_at=$2 WHERE id=$1 AND status IN('pending','ready')",[id,now()]);}
 async function issue(value){
  const data=input(value),date=now(),id=randomBytes(24).toString('hex'),code=String(randomInt(0,1000000)).padStart(6,'0');
  const blocked=await transaction(async client=>{
   const row=await lockLimit(client,data.targetKey,date);
   if(Number(row.issue_count)>=p.issueLimit)return fail('OTP_RATE_LIMIT',429,remaining(row,date));
   const cooldown=row.last_requested_at?new Date(row.last_requested_at).getTime()+p.cooldownMs-date.getTime():0;
   if(cooldown>0)return fail('OTP_RATE_LIMIT',429,Math.ceil(cooldown/1000));
   await client.query('UPDATE asan_app.auth_otp_limits SET issue_count=issue_count+1,last_requested_at=$2,updated_at=$2 WHERE target_key=$1',[data.targetKey,date]);
   await client.query(`INSERT INTO asan_app.auth_otp_challenges(id,target_key,context_hash,code_hash,status,attempts,expires_at,created_at,updated_at) VALUES($1,$2,$3,$4,'pending',0,$5,$6,$6) ON CONFLICT(target_key) DO UPDATE SET id=EXCLUDED.id,context_hash=EXCLUDED.context_hash,code_hash=EXCLUDED.code_hash,status='pending',attempts=0,expires_at=EXCLUDED.expires_at,created_at=EXCLUDED.created_at,updated_at=EXCLUDED.updated_at`,[id,data.targetKey,data.contextHash,mac('code',[id,code]),new Date(date.getTime()+p.ttlMs),date]);
   return null;
  });
  if(blocked)throw blocked;
  try{
   await confirmDelivery(data,code,id,date);
   const accepted=await pool.query("UPDATE asan_app.auth_otp_challenges SET status='ready',updated_at=$2 WHERE id=$1 AND status='pending' AND expires_at>$2 RETURNING id",[id,now()]);
   if(!accepted.rows.length)throw fail('OTP_DELIVERY_FAILED',503);
  }catch(error){await invalidate(id);throw error;}
  return {challengeId:id,expiresInSeconds:Math.floor(p.ttlMs/1000)};
 }
 async function consumeMany(values,onSuccess=async()=>true){
  if(!Array.isArray(values)||values.length<1||values.length>2||typeof onSuccess!=='function')throw fail();
  const items=values.map(input),keys=items.map(d=>d.targetKey);
  if(new Set(keys).size!==keys.length)throw fail();
  const result=await transaction(async client=>{
   const date=now(),limits=new Map(),rows=new Map();let invalid;
   // Stable lock order for a two-inbox account-change operation.
   for(const data of [...items].sort((a,b)=>a.targetKey.localeCompare(b.targetKey))){
    const limit=await lockLimit(client,data.targetKey,date);limits.set(data.targetKey,limit);
    const row=(await client.query('SELECT * FROM asan_app.auth_otp_challenges WHERE target_key=$1 FOR UPDATE',[data.targetKey])).rows[0];rows.set(data.targetKey,row);
   }
   for(const data of items){
    const limit=limits.get(data.targetKey),row=rows.get(data.targetKey);
    if(Number(limit.verify_count)>=p.verifyLimit){invalid??=fail('OTP_RATE_LIMIT',429,remaining(limit,date));continue;}
    await client.query('UPDATE asan_app.auth_otp_limits SET verify_count=verify_count+1,updated_at=$2 WHERE target_key=$1',[data.targetKey,date]);
    const attempts=row?Number(row.attempts):0;
    if(!row||row.status!=='ready'||new Date(row.expires_at)<=date||attempts>=p.maxAttempts){invalid??=fail();continue;}
    const suppliedId=data.challengeId??data.id,code=data.code??data.otp;
    const valid=(suppliedId===undefined||suppliedId===row.id)&&same(row.context_hash,data.contextHash)&&typeof code==='string'&&/^\d{6}$/.test(code)&&same(row.code_hash,mac('code',[row.id,code]));
    if(!valid){const next=attempts+1;await client.query("UPDATE asan_app.auth_otp_challenges SET attempts=$2::integer,status=CASE WHEN $2::integer >= $4::integer THEN 'failed' ELSE status END,code_hash=CASE WHEN $2::integer >= $4::integer THEN NULL ELSE code_hash END,updated_at=$3 WHERE id=$1",[row.id,next,date,p.maxAttempts]);invalid??=fail();}
   }
   if(invalid)return {error:invalid};
   // Callback must be database-only: no provider call while authentication locks are held.
   const value=await onSuccess(client);
   for(const data of items)await client.query("UPDATE asan_app.auth_otp_challenges SET status='used',code_hash=NULL,updated_at=$2 WHERE id=$1",[rows.get(data.targetKey).id,date]);
   return {value};
  });
  if(result.error)throw result.error;
  return result.value;
 }
 async function consume(value,onSuccess){return consumeMany([value],onSuccess);}
 async function issuePair(values){
  if(!Array.isArray(values)||values.length!==2)throw fail();
  const items=values.map(input);if(items[0].targetKey===items[1].targetKey)throw fail();
  const issued=[];
  try{for(const item of items)issued.push(await issue(item));return {challengeId:issued.map(x=>x.challengeId).join('.'),expiresInSeconds:Math.min(...issued.map(x=>x.expiresInSeconds))};}
  catch(error){for(const item of issued)await invalidate(item.challengeId);throw error;}
 }
 return Object.freeze({issue,consume,issuePair,consumeMany,startChallenge:issue,consumeChallenge:consume});
}
