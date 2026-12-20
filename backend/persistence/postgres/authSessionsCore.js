import jwt from 'jsonwebtoken';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

const scopes=Object.freeze({
 parent:'SELECT "_id", "sessionVersion", "isActive", "deletedAt", "accountSource", "instituteId", "instituteName", name, email, phone, address, "homeLocation", "profilePhoto", "driverId", "driverIds", "referralCode" FROM asan_app.parents WHERE "_id"=$1',
 driver:'SELECT "_id", "sessionVersion", "isActive", "deletedAt", "accountSource", "instituteId", "instituteName", name, email, phone, status, "driverId", "vehicleNumber", "vehicleType", "profilePhoto" FROM asan_app.drivers WHERE "_id"=$1',
 admin:'SELECT "_id", "sessionVersion", "isActive", email, role FROM asan_app.admins WHERE "_id"=$1',
 institute:'SELECT u."_id", u."sessionVersion", u."isActive", u."deletedAt", u.name,u.email,u.role,u."instituteName",i."_id" AS "instituteId" FROM asan_app.institute_users u JOIN asan_app.institutes i ON i.name=u."instituteName" AND i.code=u."instituteCode" WHERE u."_id"=$1'
});
const mobile=new Set(['parent','driver']);
const roles=Object.freeze({admin:new Set(['superadmin','reviewer']),institute:new Set(['Institute Admin','Transport Manager','Accounts/Admin Staff','Viewer'])});
const idPattern=/^[a-f0-9]{24}$/;
const secretPattern=/^[a-f0-9]{64}$/;
const parseRefresh=value=>{
 if(typeof value!=='string'||value.length!==89)return null;
 const [id,secret]=value.split('.');
 return idPattern.test(id)&&secretPattern.test(secret)?{id,secret}:null;
};
const digest=value=>createHash('sha256').update(value).digest('hex');
const same=(stored,expected)=>typeof stored==='string'&&secretPattern.test(stored)&&typeof expected==='string'&&secretPattern.test(expected)&&timingSafeEqual(Buffer.from(stored,'hex'),Buffer.from(expected,'hex'));
const invalid=(code='SESSION_INVALID',status=401)=>Object.assign(new Error('Session unavailable. Please sign in again.'),{code,status});
const DAY=86400000;
const dbTenant=row=>row.instituteId||null;
const actorOf=row=>{const {deletedAt,...publicFields}=row;return {...publicFields,id:row._id,sessionVersion:Number(row.sessionVersion??0)};};

export function createPostgresAuthSessions(pool,{secret,clock=Date.now,mobileAccessSeconds=900,staffAccessSeconds=1800,absoluteMs=30*DAY,idleMs=7*DAY,installInstituteDocumentSessionConfig}={}){
 if(installInstituteDocumentSessionConfig!==undefined&&typeof installInstituteDocumentSessionConfig!=='function')throw new TypeError('Invalid Institute document session composition callback');
 if(typeof pool?.connect!=='function'||typeof pool?.query!=='function')throw new TypeError('A PostgreSQL connection pool is required');
 if(!(typeof secret==='string'||Buffer.isBuffer(secret))||Buffer.byteLength(secret)<32)throw new TypeError('An explicit SQL authentication key is required');
 for(const [value,max] of [[mobileAccessSeconds,900],[staffAccessSeconds,1800],[absoluteMs,30*DAY],[idleMs,7*DAY]])if(!Number.isSafeInteger(value)||value<1||value>max)throw new TypeError('Invalid SQL session lifetime');
 const signingKey=Buffer.from(secret);
 const now=()=>{const time=Number(clock());if(!Number.isFinite(time))throw TypeError('Invalid session clock');return time;};
 const mac=(domain,parts)=>createHmac('sha256',signingKey).update(JSON.stringify([domain,...parts])).digest('hex');
 async function transaction(task){
  const client=await pool.connect();
  try { await client.query('BEGIN');const result=await task(client);await client.query('COMMIT');return result; }
  catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  finally{client.release();}
 }
 async function account(c,kind,id,lock=false){
  if(!Object.hasOwn(scopes,kind)||typeof id!=='string'||!idPattern.test(id))throw invalid();
  const row=(await c.query(scopes[kind]+(lock?' FOR SHARE':''),[id])).rows[0];
  if(!row||row.deletedAt||row.isActive!==true)throw invalid('SESSION_ACCOUNT_UNAVAILABLE',403);
  if(row.sessionVersion==null||!Number.isSafeInteger(Number(row.sessionVersion))||Number(row.sessionVersion)<0)throw invalid();
  if(roles[kind]&&!roles[kind].has(row.role))throw invalid('SESSION_ACCOUNT_UNAVAILABLE',403);
  if(kind==='driver'&&!['pending','approved'].includes(row.status))throw invalid('SESSION_ACCOUNT_UNAVAILABLE',403);
  if(mobile.has(kind)){
   if(row.accountSource==='institute'){
    if(!dbTenant(row)||(await c.query('SELECT 1 FROM asan_app.institutes WHERE "_id"=$1'+(lock?' FOR SHARE':''),[dbTenant(row)])).rows.length!==1)throw invalid('SESSION_ACCOUNT_UNAVAILABLE',403);
   }else if(row.accountSource!=='individual'||dbTenant(row))throw invalid('SESSION_ACCOUNT_UNAVAILABLE',403);
  }
  if((kind==='institute'||dbTenant(row))&&!idPattern.test(String(dbTenant(row))))throw invalid();
  return row;
 }
 function claims(token,kind){
  if(!Object.hasOwn(scopes,kind)||typeof token!=='string'||!token.length||token.length>8192)throw invalid();
  let decoded;
  try { decoded=jwt.verify(token,signingKey,{algorithms:['HS256'],issuer:'asan-sql-auth-v1',audience:'asan-sql:'+kind,clockTimestamp:Math.floor(now()/1000)}); }
  catch { throw invalid(); }
  if(typeof decoded!=='object'||decoded.tokenType!==kind||!idPattern.test(decoded.id??'')||!idPattern.test(decoded.sid??'')||!Number.isSafeInteger(decoded.sv)||!Number.isSafeInteger(decoded.exp))throw invalid();
  return decoded;
 }
 function assertCurrent(session,row,t){
  if(!session||session.revokedAt||!session.expiresAt||!(+new Date(session.expiresAt)>t)||!session.lastRenewedAt||!(+new Date(session.lastRenewedAt)+idleMs>t))throw invalid('SESSION_REVOKED');
  if(session.accountVersion==null||!Number.isSafeInteger(Number(session.accountVersion))||Number(session.accountVersion)!==Number(row.sessionVersion)||(session.instituteId||null)!==dbTenant(row))throw invalid('SESSION_REVOKED');
 }
 function credential(kind,session,row,raw,t){
  const iat=Math.floor(t/1000),seconds=mobile.has(kind)?mobileAccessSeconds:staffAccessSeconds;
  const exp=Math.min(iat+seconds,Math.floor(+new Date(session.expiresAt)/1000),Math.floor((+new Date(session.lastRenewedAt)+idleMs)/1000));
  if(exp<=iat)throw invalid('SESSION_REVOKED');
  const token=jwt.sign({id:row._id,sid:session._id,sv:Number(row.sessionVersion??0),tokenType:kind,instituteId:dbTenant(row),role:row.role??null,iat,exp},signingKey,{algorithm:'HS256',issuer:'asan-sql-auth-v1',audience:'asan-sql:'+kind});
  return {success:true,token,accessToken:token,sessionId:session._id,expiresIn:exp-iat,data:actorOf(row),...(raw?{refreshToken:session._id+'.'+raw}:{})};
 }
 async function issue(kind,id,c,refresh){
  if(!c)return transaction(client=>issue(kind,id,client,refresh));
  const row=await account(c,kind,id,true),t=now(),date=new Date(t),raw=randomBytes(32).toString('hex'),sid=randomBytes(12).toString('hex');
  const session=(await c.query(`INSERT INTO asan_app.authsessions ("_id",kind,"accountId","accountVersion","currentHash","lastRenewedAt","createdAt","updatedAt","expiresAt","instituteId")
   VALUES ($1,$2,$3,$4,$5,$6,$6,$6,$7,$8) RETURNING *`,
   [sid,kind,id,Number(row.sessionVersion??0),digest(raw),date,new Date(t+(refresh?absoluteMs:Math.min(staffAccessSeconds*1000,absoluteMs))),dbTenant(row)])).rows[0];
  return credential(kind,session,row,refresh?raw:null,t);
 }
 async function issueSession({kind,accountId},c){
  if(!mobile.has(kind))throw invalid();
  return issue(kind,accountId,c,true);
 }
 async function issueAccess({kind,accountId},c){
  if(!Object.hasOwn(roles,kind))throw invalid();
  return issue(kind,accountId,c,false);
 }
 async function verifyAccess(token,{kind},c=pool){
  const d=claims(token,kind),row=await account(c,kind,d.id,c!==pool),t=now();
  const session=(await c.query('SELECT "revokedAt","expiresAt","lastRenewedAt","accountVersion","instituteId" FROM asan_app.authsessions WHERE "_id"=$1 AND "accountId"=$2 AND kind=$3'+(c!==pool?' FOR SHARE':''),[d.sid,d.id,kind])).rows[0];
  assertCurrent(session,row,t);
  if(d.sv!==Number(row.sessionVersion??0)||(d.instituteId||null)!==dbTenant(row)||(d.role??null)!==(row.role??null))throw invalid('SESSION_REVOKED');
  return {...actorOf(row),sid:d.sid,sessionId:d.sid};
 }
 async function refreshSession({kind,refreshToken,rotationId}){
  if(!mobile.has(kind))throw invalid();
  const parsed=parseRefresh(refreshToken);if(!parsed)throw invalid();
  if(rotationId!==undefined&&(typeof rotationId!=='string'||!/^[a-zA-Z0-9_-]{16,128}$/.test(rotationId)))throw invalid();
  const operation=rotationId?mac('rotation-operation',[kind,parsed.id,rotationId]):null;
  return transaction(async c=>{
   const first=(await c.query('SELECT "accountId" FROM asan_app.authsessions WHERE "_id"=$1 AND kind=$2',[parsed.id,kind])).rows[0];
   if(!first)throw invalid('SESSION_REVOKED');
   const row=await account(c,kind,first.accountId,true);
   const session=(await c.query('SELECT * FROM asan_app.authsessions WHERE "_id"=$1 AND kind=$2 AND "accountId"=$3 FOR UPDATE',[parsed.id,kind,row._id])).rows[0],t=now();
   assertCurrent(session,row,t);
   const supplied=digest(parsed.secret),next=mac('refresh-successor',[kind,parsed.id,parsed.secret]),nextHash=digest(next);
   if(same(session.currentHash,supplied)){
    const changed=(await c.query(`UPDATE asan_app.authsessions SET "currentHash"=$2,"previousHash"=$3,"rotationHash"=$4,"previousUntil"=$5,"lastRenewedAt"=$6,"updatedAt"=$6 WHERE "_id"=$1 RETURNING *`,
     [parsed.id,nextHash,supplied,operation,new Date(t+30000),new Date(t)])).rows[0];
    return credential(kind,changed,row,next,t);
   }
   if(same(session.previousHash,supplied)&&same(session.currentHash,nextHash)&&+new Date(session.previousUntil)>t&&
      (operation===null?session.rotationHash===null:same(session.rotationHash,operation)))return credential(kind,session,row,next,t);
   throw invalid();
  });
 }
 async function revokeSession({kind,refreshToken,accessToken}){
  if(!mobile.has(kind))throw invalid();
  const parsed=parseRefresh(refreshToken);
  if(parsed){
   const supplied=digest(parsed.secret),time=new Date(now());
   await transaction(async c=>{
    const first=(await c.query('SELECT \"accountId\" FROM asan_app.authsessions WHERE \"_id\"=$1 AND kind=$2',[parsed.id,kind])).rows[0];
    if(!first)return;
    await c.query('SELECT \"_id\" FROM asan_app.'+(kind==='parent'?'parents':'drivers')+' WHERE \"_id\"=$1 FOR UPDATE',[first.accountId]);
    await c.query(`UPDATE asan_app.authsessions SET "revokedAt"=$4,"updatedAt"=$4 WHERE "_id"=$1 AND kind=$2 AND "revokedAt" IS NULL AND "expiresAt">$4
    AND ("currentHash"=$3 OR ("previousHash"=$3 AND "previousUntil">$4))`,[parsed.id,kind,supplied,time]);
   });
  } else if(accessToken) {
   await transaction(async c=>{
    const d=claims(accessToken,kind);
    await c.query('SELECT "_id" FROM asan_app.'+(kind==='parent'?'parents':'drivers')+' WHERE "_id"=$1 FOR UPDATE',[d.id]);
    const row=await account(c,kind,d.id,true);
    const session=(await c.query('SELECT * FROM asan_app.authsessions WHERE "_id"=$1 AND "accountId"=$2 AND kind=$3 FOR UPDATE',[d.sid,d.id,kind])).rows[0];
    assertCurrent(session,row,now());
    if(d.sv!==Number(row.sessionVersion??0)||(d.instituteId||null)!==dbTenant(row))throw invalid();
    await c.query('UPDATE asan_app.authsessions SET "revokedAt"=$2,"updatedAt"=$2 WHERE "_id"=$1',[d.sid,new Date(now())]);
   });
  }
  return {success:true};
 }
 // Explicit capability handoff to trusted document composition only. The regular
 // session object, app locals, and HTTP handlers do not acquire this verifier.
 if(installInstituteDocumentSessionConfig){
  function verifyInstituteClaims(token){
   const d=claims(token,'institute');
   if(![d.id,d.sid,d.instituteId].every(v=>typeof v==='string'&&idPattern.test(v))||d.sv<0||d.exp<1||!['Institute Admin','Transport Manager'].includes(d.role))throw invalid();
   // Signature/issuer/audience/clock are verified above. The document SQL
   // transaction separately re-checks the exact current, unrevoked session.
   return Object.freeze({id:d.id,sid:d.sid,sv:d.sv,exp:d.exp,tokenType:d.tokenType,instituteId:d.instituteId,role:d.role});
  }
  installInstituteDocumentSessionConfig(Object.freeze({verifyInstituteClaims,idleMs}));
 }
 return Object.freeze({issueSession,issueAccess,verifyAccess,refreshSession,revokeSession});
}
