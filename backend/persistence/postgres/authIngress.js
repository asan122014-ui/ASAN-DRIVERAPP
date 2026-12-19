import {createHmac} from 'node:crypto';

const pathSets=Object.freeze({
 '/api/parent-auth': new Set(['/send-login-otp','/verify-login-otp','/send-register-otp','/verify-register-otp','/session/refresh']),
 '/api/driver-auth': new Set(['/send-login-otp','/verify-login-otp','/send-register-otp','/verify-register-otp','/session/refresh']),
 '/api/admin-auth': new Set(['/login']),
 '/api/institute': new Set(['/auth/sign-in','/auth/forgot-password','/auth/reset-password','/auth/signup','/auth/send-signup-otp','/auth/invitations/inspect','/auth/school-requests/send-otp','/auth/school-requests'])
});
const windowMs=15*60*1000;

/** Durable coarse backstop across app processes; services separately budget by account/purpose. */
export function createPostgresAuthIngress(pool,{secret,clock=Date.now,networkLimit=120,globalLimit=2400}={}){
 if(typeof pool?.query!=='function')throw new TypeError('A PostgreSQL connection pool is required');
 if(!((typeof secret==='string'||Buffer.isBuffer(secret))&&Buffer.byteLength(secret)>=32))throw new TypeError('Auth ingress requires at least 32 key bytes');
 for(const limit of [networkLimit,globalLimit])if(!Number.isSafeInteger(limit)||limit<1)throw new TypeError('Invalid authentication ingress limit');
 const key=Buffer.from(secret);
 const fingerprint=value=>createHmac('sha256',key).update(value).digest('hex');
 async function charge(id,expiry,limit){
  const row=await pool.query(`INSERT INTO asan_app.loginbudgets ("_id",count,"expiresAt") VALUES ($1,1,$2)
   ON CONFLICT ("_id") DO UPDATE SET count=COALESCE(asan_app.loginbudgets.count,0)+1
   WHERE COALESCE(asan_app.loginbudgets.count,0)<$3 RETURNING "_id"`,[id,expiry,limit]);
  return row.rows.length===1;
 }
 return scope=>(async (req,res,next)=>{
  const paths=pathSets[scope];
  if(req.method!=='POST'||!paths?.has(req.path.toLowerCase().replace(/\/+$/,'')))return next();
  try {
   const now=Number(clock()),slot=Math.floor(now/windowMs),ends=(slot+1)*windowMs;
   if(!Number.isFinite(now))throw new TypeError('Invalid clock');
   // When deployed behind a proxy, configure Express for only known hops. Never
   // consume a raw client-supplied forwarding header at this layer.
   const ip=String(req.ip||req.socket?.remoteAddress||'unknown').slice(0,128);
   const expiry=new Date(ends+windowMs);
   const allowClient=await charge(fingerprint(JSON.stringify(['auth-entry',scope,slot,ip])),expiry,networkLimit);
   if(allowClient&&await charge(fingerprint(JSON.stringify(['auth-entry-global',scope,slot])),expiry,globalLimit))return next();
   res.set('Retry-After',String(Math.max(1,Math.ceil((ends-now)/1000))));
   return res.status(429).json({success:false,code:'AUTH_RATE_LIMITED',message:'Too many requests. Please try again later.'});
  } catch {
   return res.status(503).json({success:false,message:'Authentication temporarily unavailable.'});
  }
 });
}
