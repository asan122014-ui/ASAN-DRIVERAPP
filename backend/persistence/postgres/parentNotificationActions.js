import {parentNotificationVisibility as visible} from './parentNotificationReads.js';

const oid=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
const fields='n."_id",n.title,n.message,n.type,n.priority,n.read,n."readAt",n."createdAt"';
const base='/api/notifications/';
const oneSQL='UPDATE asan_app.notifications n SET read=true,"readAt"=statement_timestamp() WHERE '+visible+' AND n."_id"=$4 AND n.read IS NOT TRUE RETURNING '+fields;
const alreadySQL='SELECT '+fields+' FROM asan_app.notifications n WHERE '+visible+' AND n."_id"=$4 AND n.read IS TRUE';
const allSQL='UPDATE asan_app.notifications n SET read=true,"readAt"=statement_timestamp() WHERE '+visible+' AND n.read IS NOT TRUE AND ($4::text IS NULL OR n.child=$4)';

export function parseParentNotificationAction(path){
 if(typeof path!=='string'||path.length>240||!path.startsWith(base))return null;
 const single=/^([a-f0-9]{24})\/read$/.exec(path.slice(base.length));
 if(single)return {kind:'one',id:single[1]};
 const match=/^read-all\?([^#]+)$/.exec(path.slice(base.length));
 if(!match)return null;
 // The existing Parent client supplies its ID; retain the legacy optional child filter.
 // Strict field names, no duplicate scope parameters, and no driver route ownership.
 const pairs=match[1].split('&');
 if(pairs.length<1||pairs.length>2)return null;
 const values=new Map();
 for(const pair of pairs){
  const p=/^(parentId|childId)=([a-f0-9]{24})$/.exec(pair);
  if(!p||values.has(p[1]))return null;
  values.set(p[1],p[2]);
 }
 return values.has('parentId')?{kind:'all',parentId:values.get('parentId'),childId:values.get('childId')??null}:null;
}

export function mountParentNotificationActions(app,pool,{sessions}={}){
 if(typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw new TypeError('Parent notification actions require owned SQL and verified sessions');
 app.use('/api/notifications',async(req,res,next)=>{
  if(req.method!=='PUT')return next();
  const action=parseParentNotificationAction(req.originalUrl);
  if(!action)return next();
  res.set('Cache-Control','private, no-store');
  const deny=(status,message)=>res.status(status).json({success:false,message});
  const token=/^Bearer ([^\s]{1,8192})$/i.exec(req.get('authorization')??'')?.[1];
  if(!token)return deny(401,'Please sign in again.');
  for(let attempt=0;attempt<3;attempt++){
   let c;
   try{
    c=await pool.connect();
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const actor=await sessions.verifyAccess(token,{kind:'parent'},c);
    const id=actor?.id??actor?._id,source=actor?.accountSource,tenant=actor?.instituteId??null;
    if(!oid(id)||!['individual','institute'].includes(source)||(source==='institute'?!oid(tenant):tenant!==null)
      ||(action.kind==='all'&&id!==action.parentId)){
     await c.query('ROLLBACK');
     return deny(403,'You can only modify your own notifications.');
    }
    if(action.kind==='all'){
     const updated=await c.query(allSQL,[id,source,tenant,action.childId]);
     if(!Number.isSafeInteger(updated.rowCount)||updated.rowCount<0)throw new Error('Invalid count');
     await c.query('COMMIT');
     return res.json({success:true,message:'All notifications marked as read',modifiedCount:updated.rowCount});
    }
    const args=[id,source,tenant,action.id];
    const changed=(await c.query(oneSQL,args)).rows[0];
    const row=changed??(await c.query(alreadySQL,args)).rows[0];
    if(!row){
     await c.query('ROLLBACK');
     return deny(404,'Notification not found');
    }
    await c.query('COMMIT');
    return res.json({success:true,message:changed?'Notification marked as read':'Notification already read',data:row});
   }catch(error){
    if(c)await c.query('ROLLBACK').catch(()=>{});
    if(error?.code==='40001'&&attempt<2)continue; // fresh snapshot and fresh session check
    if([401,403].includes(error?.status))return deny(error.status,error.status===401?'Please sign in again.':'You can only modify your own notifications.');
    return deny(503,'Notifications are temporarily unavailable.');
   }finally{c?.release();}
  }
 });
}