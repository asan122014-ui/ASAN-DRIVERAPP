import {createHash,createHmac,randomBytes,randomInt} from 'node:crypto';
import jwt from 'jsonwebtoken';
import {eligibleRegularChildren,childTrackingAccess,instituteBillingMonth} from './trackingRules.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const denied = (code='SESSION_INVALID',status=401) => Object.assign(new Error(code),{code,status});
const allowed = a => a?.active && (a.kind==='parent' || a.driver_status==='approved');
const parsedRefresh = raw => typeof raw==='string' ? /^([a-f0-9]{24})\.([a-f0-9]{64})$/.exec(raw) : null;
const first = async (db,sql,args) => (await db.query(sql,args)).rows[0];
const accountColumns = 'id,kind,active,session_version,driver_id,driver_status,institute_id';

export function createAuthTrackingStore(db,{secret,now=Date.now,otpTtlMs=5*60_000,accessTtlSeconds=7*86400}){
  if(!Buffer.isBuffer(secret) || secret.length<32) throw new Error('An ephemeral test signing key is required');
  const mac = value => createHmac('sha256',secret).update(value).digest('hex');
  const emailInput = value => typeof value==='string' && value.length<=180 && value.trim().toLowerCase().endsWith('@example.test') ? value.trim().toLowerCase() : '';
  const encode = (account,sid,refreshSecret) => ({
    accessToken:jwt.sign({id:account.id,tokenType:account.kind,sv:account.session_version,sid,iat:Math.floor(now()/1000)},secret,{algorithm:'HS256',expiresIn:accessTtlSeconds}),
    refreshToken:sid+'.'+refreshSecret
  });

  async function sendCode(email,deliver){
    const account = await first(db,'SELECT '+accountColumns+' FROM auth_tracking_probe.accounts WHERE email=$1 AND kind=$2',[emailInput(email),'parent']);
    if(allowed(account)){
      const nonce=randomBytes(16).toString('hex');
      const code=String(randomInt(0,1_000_000)).padStart(6,'0');
      await db.query([
        'INSERT INTO auth_tracking_probe.challenges (account_id,nonce,digest,expires_ms) VALUES ($1,$2,$3,$4)',
        'ON CONFLICT (account_id) DO UPDATE SET nonce=excluded.nonce,digest=excluded.digest,expires_ms=excluded.expires_ms,attempts=0,used=false'
      ].join(' '),[account.id,nonce,mac(nonce+':'+code),now()+otpTtlMs]);
      await deliver(emailInput(email),code);
    }
    return {accepted:true};
  }

  async function verifyCode(email,code){
    if(typeof code!=='string' || !/^\d{6}$/.test(code)) throw denied('OTP_INVALID',400);
    const pending=await first(db,[
      'SELECT a.id,a.kind,a.active,a.session_version,c.nonce FROM auth_tracking_probe.accounts a',
      'JOIN auth_tracking_probe.challenges c ON c.account_id=a.id WHERE a.kind=$1 AND a.active AND a.email=$2'
    ].join(' '),['parent',emailInput(email)]);
    if(!pending) throw denied('OTP_INVALID',400);
    const sid=randomBytes(12).toString('hex');
    const opaque=randomBytes(32).toString('hex');
    // The nonce also fences out requests racing with a fresh code. The code and
    // session commit together, and incorrect submissions still consume an attempt.
    const issued=await first(db,[
      'WITH consumed AS (UPDATE auth_tracking_probe.challenges c SET used=c.digest=$3,',
      'attempts=c.attempts+CASE WHEN c.digest=$3 THEN 0 ELSE 1 END',
      'FROM auth_tracking_probe.accounts a WHERE c.account_id=$1 AND c.nonce=$2 AND c.expires_ms>$4',
      'AND NOT c.used AND c.attempts<5 AND a.id=c.account_id AND a.active AND a.session_version=$5',
      'RETURNING c.account_id,c.used)',
      'INSERT INTO auth_tracking_probe.sessions(id,account_id,account_version,current_hash)',
      'SELECT $6,account_id,$5,$7 FROM consumed WHERE used RETURNING id'
    ].join(' '),[pending.id,pending.nonce,mac(pending.nonce+':'+code),now(),pending.session_version,sid,sha(opaque)]);
    if(!issued) throw denied('OTP_INVALID',400);
    return encode(pending,sid,opaque);
  }

  // Only used to seed the fictional driver; not exposed as an endpoint or a
  // substitute for testing the real Captain sign-in and provider.
  async function fixtureDriverSession(id){
    const a=await first(db,'SELECT '+accountColumns+' FROM auth_tracking_probe.accounts WHERE id=$1 AND kind=$2',[id,'driver']);
    if(!allowed(a)) throw denied();
    const sid=randomBytes(12).toString('hex'), opaque=randomBytes(32).toString('hex');
    await db.query('INSERT INTO auth_tracking_probe.sessions(id,account_id,account_version,current_hash) VALUES ($1,$2,$3,$4)',[sid,id,a.session_version,sha(opaque)]);
    return encode(a,sid,opaque);
  }

  async function readSession(sid){
    return first(db,[
      'SELECT a.*,s.account_version,s.current_hash,s.previous_hash,s.previous_until_ms,s.rotation_hash',
      'FROM auth_tracking_probe.sessions s JOIN auth_tracking_probe.accounts a ON a.id=s.account_id',
      'WHERE s.id=$1 AND NOT s.revoked AND a.active AND s.account_version=a.session_version'
    ].join(' '),[sid]);
  }

  async function access(raw,kind){
    let claims;
    try{claims=jwt.verify(raw,secret,{algorithms:['HS256'],clockTimestamp:Math.floor(now()/1000)});}
    catch {throw denied();}
    if(!claims.sid || !['parent','driver'].includes(claims.tokenType) || (kind && kind!==claims.tokenType)) throw denied();
    const a=await readSession(claims.sid);
    if(!allowed(a) || a.id!==claims.id || a.kind!==claims.tokenType || claims.sv!==a.session_version) throw denied('SESSION_REVOKED');
    return {id:a.id,kind:a.kind,driverId:a.driver_id,instituteId:a.institute_id,sid:claims.sid};
  }

  async function refresh(raw,rotationId){
    const parsed=parsedRefresh(raw);
    if(!parsed || typeof rotationId!=='string' || !/^[\w-]{16,128}$/.test(rotationId)) throw denied();
    const [,sid,opaque]=parsed, digest=sha(opaque), op=sha(rotationId), successor=mac('session-renewal:'+opaque), time=now();
    const a=await readSession(sid);
    if(!allowed(a) || a.kind!=='parent') throw denied('SESSION_REVOKED');
    if(a.current_hash===digest){
      const changed=await first(db,[
        'UPDATE auth_tracking_probe.sessions s SET current_hash=$3,previous_hash=$2,rotation_hash=$4,previous_until_ms=$5',
        'FROM auth_tracking_probe.accounts a WHERE s.id=$1 AND s.current_hash=$2 AND NOT s.revoked',
        'AND s.account_id=a.id AND a.active AND a.session_version=s.account_version AND a.kind=$6 RETURNING s.id'
      ].join(' '),[sid,digest,sha(successor),op,time+30_000,'parent']);
      if(changed) return encode(a,sid,successor);
    }
    const reloaded=await readSession(sid);
    if(allowed(reloaded) && reloaded.kind==='parent' && reloaded.previous_hash===digest && reloaded.current_hash===sha(successor)
       && reloaded.rotation_hash===op && Number(reloaded.previous_until_ms)>time) return encode(reloaded,sid,successor);
    throw denied();
  }

  async function revoke(user){
    await db.query('UPDATE auth_tracking_probe.sessions SET revoked=true WHERE id=$1 AND account_id=$2',[user.sid,user.id]);
  }

  async function canTrack(parent,driverId){
    if(parent.kind!=='parent' || typeof driverId!=='string' || !/^QA-[A-Z0-9-]{1,36}$/.test(driverId)) return false;
    const current = new Date(now());
    const kids=(await db.query([
      'SELECT id AS _id,parent_id AS "parentId",driver_id AS "driverId",route_name AS "assignedRouteName",booking_id AS "activeBookingId"',
      'FROM auth_tracking_probe.children WHERE parent_id=$1 AND driver_id=$2 AND institute_id IS NOT DISTINCT FROM $3'
    ].join(' '),[parent.id,driverId,parent.instituteId])).rows;
    if(!kids.length) return false;
    const ids=kids.map(kid=>kid._id), key=[parent.id,driverId,ids];
    const [trips,bills,bookings]=await Promise.all([
      db.query(['SELECT child_id AS child,parent_id AS parent,driver_id AS "driverId",status,start_time AS "startTime",end_time AS "endTime"',
         'FROM auth_tracking_probe.trips WHERE parent_id=$1 AND driver_id=$2 AND child_id=ANY($3::text[])'].join(' '),key),
      db.query(['SELECT child_id AS "childId",parent_id AS "parentId",driver_id AS "driverId",month,status,payment_status AS "paymentStatus"',
         'FROM auth_tracking_probe.invoices WHERE parent_id=$1 AND driver_id=$2 AND child_id=ANY($3::text[]) AND month=$4',
         'AND institute_id IS NOT DISTINCT FROM $5 AND ($5::text IS NULL OR billing_source=$6)'].join(' '),
         [...key,instituteBillingMonth(current),parent.instituteId,'institute_fixed']),
      parent.instituteId ? {rows:[]} : db.query(['SELECT id AS _id,parent_id AS "parentId",driver_id AS "assignedDriverId",status,paid_at AS "paidAt",',
         'coupon_at AS "couponAppliedAt",starts_at AS "serviceStartsAt",ends_at AS "serviceEndsAt",child_id AS "childId"',
         'FROM auth_tracking_probe.bookings WHERE parent_id=$1 AND driver_id=$2 AND child_id=ANY($3::text[])'].join(' '),key)
    ]);
    return parent.instituteId
      ? kids.some(kid=>childTrackingAccess(kid,bills.rows,trips.rows).canTrack)
      : eligibleRegularChildren(kids,bookings.rows,bills.rows,trips.rows,current).length>0;
  }

  async function saveLocation(driver,data){
    if(driver.kind!=='driver') return null;
    const {lat,lng}=data??{};
    if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180) return null;
    const eta=typeof data.eta==='string'?data.eta.trim().slice(0,100)||'--':'--';
    const bounded=(n,min,max=Infinity)=>Number.isFinite(n)&&n>=min&&n<=max?n:null;
    const fix={driverId:driver.driverId,lat,lng,eta,speed:bounded(data.speed,0),heading:bounded(data.heading,0,360),accuracy:bounded(data.accuracy,0),updatedAt:new Date(now()).toISOString()};
    const row=await first(db,[
      'INSERT INTO auth_tracking_probe.locations AS loc (driver_id,lat,lng,eta,speed,heading,accuracy,updated_at)',
      "SELECT a.driver_id,$3,$4,$5,$6,$7,$8,$9 FROM auth_tracking_probe.accounts a WHERE a.id=$1 AND a.driver_id=$2 AND a.active AND a.driver_status='approved'",
      'ON CONFLICT(driver_id) DO UPDATE SET lat=excluded.lat,lng=excluded.lng,eta=excluded.eta,',
      'speed=excluded.speed,heading=excluded.heading,accuracy=excluded.accuracy,updated_at=excluded.updated_at',
      'WHERE excluded.updated_at>=loc.updated_at RETURNING loc.driver_id'
    ].join(' '),[driver.id,fix.driverId,fix.lat,fix.lng,fix.eta,fix.speed,fix.heading,fix.accuracy,fix.updatedAt]);
    return row?fix:null;
  }

  return {sendCode,verifyCode,fixtureDriverSession,access,refresh,revoke,canTrack,saveLocation};
}
