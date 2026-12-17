import {randomUUID} from 'node:crypto';
import jwt from 'jsonwebtoken';

const ID=/^[a-f0-9]{24}$/;
const problem=(code='TRACKING_DENIED',status=403)=>Object.assign(new Error('Tracking is unavailable for this session.'),{code,status});
const owns=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>keys.includes(k));
const NAMESPACE='/asan-tracking-v2';

/** Isolated V2 Socket.IO adapter. No default server, timer, connection, provider,
 * imported credentials, public rooms or recovery backlog. GPS samples are read
 * fresh per authorized recipient, never broadcast from an inbound payload. */
export function createPostgresTrackingSockets(io,pool,{sessions,canSubscribe,submitPoint,pointForParent,clock=Date.now,leaseMs=45000,instanceId=randomUUID(),testOnly=false,productionEnabled=false}={}){
 if((testOnly===true)===(productionEnabled===true)||!io?.of||!pool?.connect||!pool?.query||!sessions?.verifyAccess||[canSubscribe,submitPoint,pointForParent].some(fn=>typeof fn!=='function'))throw TypeError('Explicit authenticated V2 socket services are required');
 if(!Number.isSafeInteger(leaseMs)||leaseMs<5000||leaseMs>60000||typeof instanceId!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(instanceId))throw TypeError('Invalid tracking lease policy');
 if(io.opts?.connectionStateRecovery)throw TypeError('Tracking cannot use Socket.IO buffered connection recovery');
 const namespace=io.of(NAMESPACE),contexts=new Map();let running=false,installed=false;
 if(namespace.listenerCount('connection')||namespace.sockets.size||namespace[Symbol.for('asan.tracking.v2.owner')])throw TypeError('A dedicated empty tracking namespace is required');
 namespace[Symbol.for('asan.tracking.v2.owner')]=instanceId;
 const now=()=>{const t=Number(clock());if(!Number.isSafeInteger(t)||t<=0)throw TypeError('Invalid tracking clock');return t;};
 async function transaction(work){const c=await pool.connect();try{await c.query('BEGIN');const out=await work(c);await c.query('COMMIT');return out;}catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}}
 async function actor(token,kind,c=pool){const a=await sessions.verifyAccess(token,{kind},c);if(kind==='driver'&&(a.status!=='approved'||typeof a.driverId!=='string'||!a.driverId))throw problem();return a;}
 async function lockAccount(c,kind,id){if(!['parent','driver'].includes(kind)||!ID.test(id))throw problem();await c.query('SELECT "_id" FROM asan_app.'+(kind==='parent'?'parents':'drivers')+' WHERE "_id"=$1 FOR UPDATE',[id]);}
 const currentSql=`SELECT 1 FROM asan_app.authsessions s
  JOIN asan_app.parents p ON s.kind='parent' AND p."_id"=s."accountId"
  WHERE $1='parent' AND s."_id"=$2 AND s."accountId"=$3 AND s."revokedAt" IS NULL AND s."expiresAt">$4
    AND s."accountVersion"=p."sessionVersion" AND p."isActive"=true AND p."deletedAt" IS NULL
    AND s."instituteId" IS NOT DISTINCT FROM p."instituteId"
  UNION ALL SELECT 1 FROM asan_app.authsessions s JOIN asan_app.drivers d ON s.kind='driver' AND d."_id"=s."accountId"
  WHERE $1='driver' AND s."_id"=$2 AND s."accountId"=$3 AND s."revokedAt" IS NULL AND s."expiresAt">$4
    AND s."accountVersion"=d."sessionVersion" AND d."isActive"=true AND d."deletedAt" IS NULL AND d.status='approved'
    AND s."instituteId" IS NOT DISTINCT FROM d."instituteId" AND d."driverId"=$5`;
 async function rowCurrent(c,row,t){return !row.revoked_at&&+new Date(row.lease_until)>t&&+new Date(row.access_expires_at)>t&&(await c.query(currentSql,[row.actor_kind,row.session_id,row.account_id,new Date(t),row.driver_id])).rows.length===1;}
 async function validDriverCount(c,driverAccount,t){
  return Number((await c.query(`SELECT count(*)::int AS n FROM asan_app.tracking_connections c
   JOIN asan_app.authsessions s ON s."_id"=c.session_id AND s.kind='driver' AND s."accountId"=c.account_id
   JOIN asan_app.drivers d ON d."_id"=c.account_id AND d."driverId"=c.driver_id
   WHERE c.account_id=$1 AND c.actor_kind='driver' AND c.revoked_at IS NULL AND c.lease_until>$2 AND c.access_expires_at>$2
    AND s."revokedAt" IS NULL AND s."expiresAt">$2 AND s."accountVersion"=d."sessionVersion"
    AND s."instituteId" IS NOT DISTINCT FROM d."instituteId" AND d."isActive"=true AND d."deletedAt" IS NULL AND d.status='approved'
    AND ((d."accountSource"='individual' AND d."instituteId" IS NULL) OR (d."accountSource"='institute' AND EXISTS(SELECT 1 FROM asan_app.institutes i WHERE i."_id"=d."instituteId")))`,[driverAccount,new Date(t)])).rows[0].n);
 }
 async function closeConnection(expected,{expiredOnly=false}={}){
  return transaction(async c=>{
   await lockAccount(c,expected.actor_kind,expected.account_id);
   const row=(await c.query('SELECT * FROM asan_app.tracking_connections WHERE connection_id=$1 FOR UPDATE',[expected.connection_id])).rows[0];
   if(!row||row.account_id!==expected.account_id||row.session_id!==expected.session_id||row.instance_id!==expected.instance_id)return false;
   const t=now();if(expiredOnly&&await rowCurrent(c,row,t))return false;
   await c.query('DELETE FROM asan_app.tracking_connections WHERE connection_id=$1',[row.connection_id]);
   if(row.actor_kind==='driver'&&await validDriverCount(c,row.account_id,t)===0)await c.query('UPDATE asan_app.drivers SET "isOnline"=false,"currentStatus"=\'offline\',"updatedAt"=$2 WHERE "_id"=$1',[row.account_id,new Date(t)]);
   return true;
  });
 }
 async function register(ctx){
  return transaction(async c=>{
   await lockAccount(c,ctx.kind,ctx.accountId);
   const a=await actor(ctx.token,ctx.kind,c),t=now();if(a.id!==ctx.accountId||a.sid!==ctx.sessionId||t>=ctx.expiresAt)throw problem('SESSION_REVOKED',401);
   const existing=(await c.query('SELECT count(*)::int n FROM asan_app.tracking_connections WHERE account_id=$1 AND actor_kind=$2 AND revoked_at IS NULL AND lease_until>$3',[a.id,ctx.kind,new Date(t)])).rows[0].n;
   if(existing>=5)throw problem('TRACKING_CONNECTION_LIMIT',429);
   const until=new Date(Math.min(t+leaseMs,ctx.expiresAt));
   await c.query('INSERT INTO asan_app.tracking_connections(connection_id,instance_id,actor_kind,account_id,session_id,driver_id,lease_until,access_expires_at,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)',[ctx.connectionId,instanceId,ctx.kind,a.id,a.sid,ctx.kind==='driver'?a.driverId:null,until,new Date(ctx.expiresAt),new Date(t)]);
      if(ctx.kind==='driver')await c.query(`UPDATE asan_app.drivers d SET "isOnline"=true,"currentStatus"=
    CASE WHEN EXISTS(SELECT 1 FROM asan_app.tracking_runs r WHERE r.driver_account_id=d."_id" AND r.driver_id=d."driverId"
      AND r.institute_id IS NOT DISTINCT FROM d."instituteId" AND r.ended_at IS NULL AND r.started_at<=$2 AND r.started_at>$2::timestamptz-INTERVAL '3 hours') THEN 'on_trip'
     WHEN d."currentStatus"='offline' THEN 'idle' ELSE d."currentStatus" END,"updatedAt"=$2 WHERE d."_id"=$1`,[a.id,new Date(t)]);
   return a;
  });
 }
 async function validate(ctx){
  if(!running||!ctx.socket.connected||now()>=ctx.expiresAt)throw problem('SESSION_REVOKED',401);
  const a=await actor(ctx.token,ctx.kind);
  if(a.id!==ctx.accountId||a.sid!==ctx.sessionId)throw problem('SESSION_REVOKED',401);
  const row=(await pool.query('SELECT * FROM asan_app.tracking_connections WHERE connection_id=$1 AND instance_id=$2 AND account_id=$3 AND session_id=$4 AND revoked_at IS NULL AND lease_until>$5 AND access_expires_at>$5',[ctx.connectionId,instanceId,ctx.accountId,ctx.sessionId,new Date(now())])).rows[0];
  if(!row)throw problem('TRACKING_LEASE_EXPIRED',401);return a;
 }
 const respond=(ctx,ack,result)=>{if(typeof ack==='function')ack(result);else if(ctx.socket.connected)ctx.socket.emit('tracking:error',result);};
 function operation(ctx,handler){return (data,ack)=>{
  const t=now();if(t-ctx.windowStarted>=10000){ctx.windowStarted=t;ctx.windowCount=0;}
  if(ctx.pending>=16||++ctx.windowCount>60){respond(ctx,ack,{success:false,code:'TRACKING_RATE_LIMITED'});return;}
  ctx.pending++;
  ctx.chain=ctx.chain.then(async()=>{await ctx.ready;const a=await validate(ctx);return handler(data,a);}).then(data=>respond(ctx,ack,{success:true,...data})).catch(error=>{
   respond(ctx,ack,{success:false,code:['TRACKING_V2_REQUIRED','TRACKING_SUBSCRIPTION_INVALID','TRACKING_RATE_LIMITED','TRACKING_CONNECTION_LIMIT'].includes(error.code)?error.code:error.status===401?'SESSION_REVOKED':'TRACKING_DENIED'});
   if(error.status===401)ctx.socket.disconnect(true);
  }).finally(()=>{ctx.pending--;});
 };}
 async function heartbeat(ctx){return transaction(async c=>{
  await lockAccount(c,ctx.kind,ctx.accountId);await actor(ctx.token,ctx.kind,c);const t=now();
  const result=await c.query('UPDATE asan_app.tracking_connections SET lease_until=$2,updated_at=$3 WHERE connection_id=$1 AND instance_id=$4 AND account_id=$5 AND session_id=$6 AND revoked_at IS NULL AND lease_until>$3 AND access_expires_at>$3 RETURNING connection_id',[ctx.connectionId,new Date(Math.min(t+leaseMs,ctx.expiresAt)),new Date(t),instanceId,ctx.accountId,ctx.sessionId]);
  if(!result.rows.length)throw problem('TRACKING_LEASE_EXPIRED',401);return {leaseUntil:Math.min(t+leaseMs,ctx.expiresAt)};
 });}
 function onConnection(socket){
  const auth=socket.data.asanTracking;const ctx={socket,token:auth.token,kind:auth.kind,accountId:auth.actor.id,sessionId:auth.actor.sid,expiresAt:auth.expiresAt,connectionId:instanceId+':'+socket.id,subscriptions:new Map(),pending:0,windowStarted:now(),windowCount:0,chain:Promise.resolve(),ready:null,cleanup:null};
  contexts.set(socket.id,ctx);
  const expected={connection_id:ctx.connectionId,instance_id:instanceId,actor_kind:ctx.kind,account_id:ctx.accountId,session_id:ctx.sessionId};
  socket.on('disconnect',()=>{ctx.subscriptions.clear();ctx.cleanup=(async()=>{try{await ctx.ready;await closeConnection(expected);}catch{}finally{contexts.delete(socket.id);}})();});
  ctx.ready=register(ctx);ctx.ready.catch(()=>socket.disconnect(true));
  socket.on('tracking:heartbeat',operation(ctx,async data=>{if(!owns(data,['version'])||data.version!==2)throw problem('TRACKING_V2_REQUIRED',400);return heartbeat(ctx);}));
  socket.on('tracking:subscribe',operation(ctx,async(data,a)=>{
   if(ctx.kind!=='parent'||!owns(data,['version','childId','runId'])||data.version!==2||!ID.test(data.childId??'')||!ID.test(data.runId??''))throw problem('TRACKING_SUBSCRIPTION_INVALID',400);
   if(ctx.subscriptions.size>=20&&!ctx.subscriptions.has(data.childId+':'+data.runId))throw problem('TRACKING_RATE_LIMITED',429);
   const scope=await canSubscribe({token:ctx.token,childId:data.childId,runId:data.runId});
   if(scope.childId!==data.childId||scope.runId!==data.runId||scope.parentId!==a.id||typeof scope.driverId!=='string')throw problem();
   if(!running||!socket.connected)throw problem();ctx.subscriptions.set(data.childId+':'+data.runId,{childId:data.childId,runId:data.runId,driverId:scope.driverId});return {childId:data.childId,runId:data.runId};
  }));
  socket.on('tracking:unsubscribe',operation(ctx,async data=>{if(!owns(data,['version','childId','runId'])||data.version!==2)throw problem('TRACKING_SUBSCRIPTION_INVALID',400);ctx.subscriptions.delete(data.childId+':'+data.runId);return {};}));
  socket.on('tracking:location:v2',operation(ctx,async(data,a)=>{
   if(ctx.kind!=='driver'||!owns(data,['version','runId','observedAtMs','lat','lng','accuracy','speed','heading'])||data.version!==2)throw problem('TRACKING_V2_REQUIRED',400);
   const receipt=await submitPoint({token:ctx.token,connectionId:ctx.connectionId,runId:data.runId,observedAtMs:data.observedAtMs,lat:data.lat,lng:data.lng,accuracy:data.accuracy,speed:data.speed,heading:data.heading});
   if(receipt.driverId!==a.driverId||receipt.runId!==data.runId)throw problem();await publishReceipt(receipt);return {runId:receipt.runId,observedAtMs:receipt.observedAtMs};
  }));
  const ownParent=operation(ctx,async(data,a)=>{const requested=typeof data==='string'?data:data?.parentId;if(ctx.kind!=='parent'||requested&&requested!==a.id)throw problem();return {joined:true};});
  socket.on('join_parent_room',ownParent);socket.on('join_parent',ownParent);
  const legacy=operation(ctx,async()=>{throw problem('TRACKING_V2_REQUIRED',400);});socket.on('send_location',legacy);socket.on('join_driver_room',legacy);
 }
 function installGate(){
  if(!installed){
   if(namespace.listenerCount('connection')||namespace.sockets.size)throw TypeError('Tracking namespace already in use');
   namespace.use(async(socket,next)=>{try{
    if(!running||socket.recovered||contexts.size>=1000)throw problem();const a=socket.handshake.auth;
    if(!owns(a,['version','kind','token'])||a.version!==2||!['parent','driver'].includes(a.kind)||typeof a.token!=='string'||a.token.length>8192)throw problem('TRACKING_V2_REQUIRED',400);
    const verified=await actor(a.token,a.kind),decoded=jwt.decode(a.token); // decode only after strict SQL verification
    if(!Number.isSafeInteger(decoded?.exp)||decoded.exp*1000<=now())throw problem('SESSION_REVOKED',401);
    socket.data.asanTracking={kind:a.kind,token:a.token,actor:verified,expiresAt:decoded.exp*1000};next();
   }catch{const error=new Error('Tracking authentication required');error.data={code:'TRACKING_AUTH_REQUIRED'};next(error);}});
   installed=true;
  }
 }
 function start(){
  if(running)return;
  if(io.opts?.connectionStateRecovery)throw TypeError('Tracking cannot use buffered connection recovery');
  if(namespace.listenerCount('connection')||namespace.sockets.size)throw TypeError('Tracking namespace already in use');
  installGate();namespace.on('connection',onConnection);running=true;
 }
 async function stop(){
  running=false;namespace.off('connection',onConnection);const active=[...contexts.values()];for(const c of active)c.socket.disconnect(true);
  await Promise.allSettled(active.map(async c=>{await c.ready;await c.cleanup;}));
 }
 async function sweepExpired({batchSize=100}={}){
  if(!Number.isInteger(batchSize)||batchSize<1||batchSize>1000)throw TypeError('Invalid connection cleanup batch');
  const time=new Date(now());const rows=(await pool.query(`SELECT c.* FROM asan_app.tracking_connections c LEFT JOIN asan_app.authsessions s ON s."_id"=c.session_id AND s.kind=c.actor_kind AND s."accountId"=c.account_id
   WHERE c.revoked_at IS NOT NULL OR c.lease_until<=$1 OR c.access_expires_at<=$1 OR s."_id" IS NULL OR s."revokedAt" IS NOT NULL OR s."expiresAt" IS NULL OR s."expiresAt"<=$1
    OR NOT EXISTS(SELECT 1 FROM asan_app.parents p WHERE c.actor_kind='parent' AND p."_id"=c.account_id AND p."isActive"=true AND p."deletedAt" IS NULL AND p."sessionVersion"=s."accountVersion" AND p."instituteId" IS NOT DISTINCT FROM s."instituteId")
       AND NOT EXISTS(SELECT 1 FROM asan_app.drivers d WHERE c.actor_kind='driver' AND d."_id"=c.account_id AND d."driverId"=c.driver_id AND d."isActive"=true AND d."deletedAt" IS NULL AND d.status='approved' AND d."sessionVersion"=s."accountVersion" AND d."instituteId" IS NOT DISTINCT FROM s."instituteId")
   ORDER BY c.lease_until,c.connection_id LIMIT $2`,[time,batchSize])).rows;
  let removed=0;for(const row of rows)if(await closeConnection(row,{expiredOnly:true}))removed++;return {examined:rows.length,removed};
 }
 async function publishReceipt(receipt){
  if(!running)throw problem('TRACKING_STOPPED',503);
  if(!owns(receipt,['runId','driverId','observedAtMs'])||!ID.test(receipt.runId??'')||typeof receipt.driverId!=='string'||!Number.isSafeInteger(receipt.observedAtMs))throw TypeError('An exact postcommit tracking receipt is required');
  let emitted=0,dropped=0;
  for(const ctx of [...contexts.values()]){
   if(ctx.kind!=='parent')continue;
   for(const [key,sub] of [...ctx.subscriptions]){
    if(sub.runId!==receipt.runId||sub.driverId!==receipt.driverId)continue;
    try{
     await ctx.ready;await validate(ctx);
     const p=await pointForParent({token:ctx.token,childId:sub.childId,runId:sub.runId,observedAtMs:receipt.observedAtMs});
     if(p.runId!==sub.runId||p.driverId!==sub.driverId||p.observedAtMs!==receipt.observedAtMs||!Number.isFinite(p.lat)||!Number.isFinite(p.lng)||Math.abs(p.lat)>90||Math.abs(p.lng)>180)throw problem();
     const payload={version:2,childId:sub.childId,runId:p.runId,driverId:p.driverId,observedAtMs:p.observedAtMs,lat:p.lat,lng:p.lng};
     for(const k of ['accuracy','speed','heading'])if(p[k]!==undefined&&p[k]!==null&&Number.isFinite(p[k]))payload[k]=p[k];
     if(!running||!ctx.socket.connected||!ctx.subscriptions.has(key))throw problem();
     // Volatile packets cannot become an adapter-owned reconnect backlog.
     ctx.socket.volatile.emit('tracking:location:v2',payload);emitted++;
    }catch(error){if(error.code!=='TRACKING_POINT_NOT_CURRENT')ctx.subscriptions.delete(key);dropped++;if(error.status===401)ctx.socket.disconnect(true);}
   }
  }
  return {emitted,dropped}; // emission attempts, not device-delivery confirmation
 }
 // The gate is installed while stopped so a namespace cannot accept dormant unauthenticated clients.
 installGate();
 return Object.freeze({namespace:NAMESPACE,start,stop,sweepExpired,publishReceipt});
}
