const oid = value => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);
export const parentNotificationVisibility = "n.parent=$1 AND n.\"recipientType\"='parent' AND (n.child IS NULL OR EXISTS (SELECT 1 FROM asan_app.children c WHERE c.\"_id\"=n.child AND c.\"parentId\"=$1 AND c.\"accountSource\"=$2 AND c.\"instituteId\" IS NOT DISTINCT FROM $3::text AND c.\"deletedAt\" IS NULL))";
// Only allowlisted, correctly shaped references leave the owner-scoped notification API.
const referenceKeys=['bookingId','invoiceId','tripId','requestId'];
export const parentNoticeFields=`n."_id",n.title,n.message,n.type,n.priority,n.read,n."readAt",n."createdAt",n."notificationKey",jsonb_strip_nulls(jsonb_build_object(${referenceKeys.map(key=>`'${key}',CASE WHEN n.meta->>'${key}' ~ '^[a-f0-9]{24}$' THEN n.meta->>'${key}' END`).join(',')})) AS meta`;
const listSQL = 'SELECT '+parentNoticeFields+' FROM asan_app.notifications n WHERE '+parentNotificationVisibility+' ORDER BY n."createdAt" DESC NULLS LAST,n."_id" DESC LIMIT 50';
const countSQL = 'SELECT count(*)::bigint AS unread FROM asan_app.notifications n WHERE '+parentNotificationVisibility+' AND n.read IS NOT TRUE';

export function parseParentNotificationPath(path) {
 if (typeof path !== 'string') return null;
 const match = /^\/api\/notifications\/parent\/([a-f0-9]{24})(?:\?countOnly=(true|false))?$/.exec(path);
 return match ? {parentId:match[1], countOnly:match[2]==='true'} : null;
}

/** Read-only candidate. Attach to a reviewed PostgreSQL Parent lane, never a public or legacy fallback. */
export function createParentNotificationReader(pool, {sessions} = {}) {
 if(typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw new TypeError('Parent notification reads require owned SQL and verified sessions');
 return async (req,res) => {
  res.set('Cache-Control','private, no-store');
  const deny = (status,message) => res.status(status).json({success:false,message});
  if(req.method!=='GET')return deny(405,'This notification action is not supported.');
  const reqScope = parseParentNotificationPath(req.originalUrl);
  if(!reqScope)return deny(400,'Invalid notification request.');
  const token = /^Bearer ([^\s]{1,8192})$/i.exec(req.get('authorization')??'')?.[1];
  if(!token)return deny(401,'Please sign in again.');
  let client;
  try {
   client=await pool.connect();
   await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
   const actor=await sessions.verifyAccess(token,{kind:'parent'},client);
   const actorId=actor?.id??actor?._id, source=actor?.accountSource, tenant=actor?.instituteId??null;
   if(actorId!==reqScope.parentId||!['individual','institute'].includes(source)||
      (source==='institute'?!oid(tenant):tenant!==null)){
    await client.query('ROLLBACK');
    return deny(403,'You can only view your own notifications.');
   }
   const args=[actorId,source,tenant];
   const count=Number((await client.query(countSQL,args)).rows[0]?.unread);
   if(!Number.isSafeInteger(count)||count<0)throw new Error('Invalid notification count');
   const data=reqScope.countOnly?[]:(await client.query(listSQL,args)).rows;
   await client.query('COMMIT');
   return res.json({success:true,unreadCount:count,count:reqScope.countOnly?count:data.length,data});
  } catch(error) {
   if(client)await client.query('ROLLBACK').catch(()=>{});
   if([401,403].includes(error?.status))return deny(error.status,error.status===401?'Please sign in again.':'You can only view your own notifications.');
   return deny(503,'Notifications are temporarily unavailable.');
  } finally { client?.release(); }
 };
}