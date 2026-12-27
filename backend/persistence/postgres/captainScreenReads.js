import express from 'express';
import jwt from 'jsonwebtoken';

const oid=x=>typeof x==='string'&&/^[a-f0-9]{24}$/.test(x);
const fail=(status,message)=>Object.assign(new Error(message),{status});
const bearer=req=>/^Bearer ([^\s]{1,8192})$/i.exec(req.get('authorization')??'')?.[1];
const eligible='c."driverId"=$1 AND c."accountSource"=$2 AND c."instituteId" IS NOT DISTINCT FROM $3::text AND c."isActive" AND c."deletedAt" IS NULL';
const notice='n.driver=$1 AND n."recipientType"=\'driver\' AND n.parent IS NULL AND (n.child IS NULL OR EXISTS (SELECT 1 FROM asan_app.children c WHERE c."_id"=n.child AND '+eligible+'))';
const noticeFields='n."_id",n.title,n.message,n.type,n.priority,n.read,n."readAt",n."createdAt",n."notificationKey"';
const profileKeys=['_id','driverId','name','phone','email','address','vehicleType','vehicleNumber','vehicleModel','licenseNumber','accountSource','instituteId','instituteName','createdAt','status','rating'];

export function mountCaptainScreenReads(app,pool,{driverAuth,clock=Date.now,notificationWrites=false}={}){
 if(!pool?.connect||!driverAuth?.authenticate)throw TypeError('Captain screens require authenticated SQL');
 const router=express.Router({strict:true,caseSensitive:true});
 const wrap=(fn,{pending=false}={})=>async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  for(let attempt=0;attempt<3;attempt++){
   let c;
   try{
    const token=bearer(req);if(!token)throw fail(401,'Please sign in again.');
    c=await pool.connect();await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const {row:d}=await driverAuth.authenticate(token,c);
    if(!oid(d?._id)||!d.driverId||!d.isActive||d.deletedAt||!['individual','institute'].includes(d.accountSource)||
     (d.accountSource==='institute'?!oid(d.instituteId):d.instituteId!=null)||
     (!pending&&d.status!=='approved'))throw fail(403,'Captain access is unavailable.');
    if(req.params.driverId!==undefined&&req.params.driverId!==d.driverId)throw fail(403,'You can only view your own Captain account.');
    const params=[d.driverId,d.accountSource,d.instituteId??null];
    const result=await fn(req,c,d,params);await c.query('COMMIT');
    return res.json({success:true,...result});
   }catch(e){
    if(c)await c.query('ROLLBACK').catch(()=>{});
    if(e?.code==='40001'&&attempt<2)continue;
    return res.status([400,401,403,404].includes(e?.status)?e.status:503).json({success:false,message:[400,401,403,404].includes(e?.status)?e.message:'This Captain screen is temporarily unavailable. Please retry.'});
   }finally{c?.release();}
  }
 };
 router.get('/api/children/driver/:driverId',wrap(async(_req,c,_d,args)=>{
  const {rows}=await c.query('SELECT c."_id",c.name,c.grade,c.school,c."pickupLocation",c."dropoffLocation",c."pickupTime",c."eveningPickup",c.status FROM asan_app.children c WHERE '+eligible+' ORDER BY c.name,c."_id" LIMIT 501',args);
  if(rows.length>500)throw Error('Roster requires pagination');
  return {count:rows.length,data:rows};
 }));
 router.get('/api/driver/profile/:driverId',wrap(async(_req,c,d,args)=>{
  let todayTrips=0;
  if(d.status==='approved'){
   const now=+clock();if(!Number.isFinite(now))throw Error('Invalid profile clock');
   const day=Math.floor((now+19800000)/86400000)*86400000-19800000;
   todayTrips=(await c.query('SELECT count(*)::int AS n FROM asan_app.trips t JOIN asan_app.children c ON c."_id"=t.child AND c."parentId"=t.parent WHERE '+eligible+' AND t."driverId"=$1 AND t."createdAt">=$4 AND t."createdAt"<$5',[...args,new Date(day),new Date(day+86400000)])).rows[0].n;
  }
  const coordinates=d.homeLocation?.coordinates??[d.homeLocation?.lng,d.homeLocation?.lat];
  const [lng,lat]=coordinates;
  const safeCoordinate=(value,limit)=>typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=limit?value:null;
  let profilePhoto='';
  try{
   const photo=new URL(d.profilePhoto);
   if(photo.origin==='https://res.cloudinary.com'&&!photo.username&&!photo.password&&!photo.search&&!photo.hash&&
    /^\/[A-Za-z0-9_-]+\/image\/upload\/[A-Za-z0-9_./,-]+$/.test(photo.pathname))profilePhoto=photo.href;
  }catch{}
  return {data:{...Object.fromEntries(profileKeys.map(k=>[k,d[k]??null])),profilePhoto,latitude:safeCoordinate(lat,90),longitude:safeCoordinate(lng,180),todayTrips}};
 },{pending:true}));
 router.get('/api/notifications',wrap(async(req,c,d,args)=>{
  if(req.originalUrl!=='/api/notifications'&&!/^\/api\/notifications\?countOnly=(true|false)$/.test(req.originalUrl))throw fail(400,'Invalid notification request.');
  const values=args;
  const unreadCount=(await c.query('SELECT count(*)::int AS n FROM asan_app.notifications n WHERE '+notice+' AND n.read IS NOT TRUE',values)).rows[0].n;
  const countOnly=req.query.countOnly==='true', data=countOnly?[]:(await c.query('SELECT '+noticeFields+' FROM asan_app.notifications n WHERE '+notice+' ORDER BY n."createdAt" DESC NULLS LAST,n."_id" DESC LIMIT 50',values)).rows;
  return {count:countOnly?unreadCount:data.length,unreadCount,data};
 }));
 if(notificationWrites){
  const mark=wrap(async(req,c,d,args)=>{
   const id=req.params.id, values=args;
   if(id){
    if(!oid(id)||req.originalUrl!=='/api/notifications/'+id+'/read')throw fail(400,'Invalid notification request.');
    const filter=notice+' AND n."_id"=$4';
    const row=(await c.query('UPDATE asan_app.notifications n SET read=true,"readAt"=statement_timestamp() WHERE '+filter+' AND n.read IS NOT TRUE RETURNING '+noticeFields,[...values,id])).rows[0]
      ??(await c.query('SELECT '+noticeFields+' FROM asan_app.notifications n WHERE '+filter+' AND n.read IS TRUE',[...values,id])).rows[0];
    if(!row)throw fail(404,'Notification not found.');
    return {data:row};
   }
   const query=new URL(req.originalUrl,'http://localhost').searchParams;
   if([...query].length!==1||query.get('driverId')!==d.driverId)throw fail(403,'You can only update your own notifications.');
   const updated=await c.query('UPDATE asan_app.notifications n SET read=true,"readAt"=statement_timestamp() WHERE '+notice+' AND n.read IS NOT TRUE',values);
   return {modifiedCount:updated.rowCount};
  });
  router.put('/api/notifications/read-all',(req,res,next)=>{
   const first=new URL(req.originalUrl,'http://localhost').searchParams;
   return first.has('driverId')?mark(req,res):next();
  });
  router.put('/api/notifications/:id/read',(req,res,next)=>{
   // Unverified token metadata chooses the handler only; authentication still verifies live SQL session and signed Driver audience.
   const token=bearer(req);
   return token&&jwt.decode(token)?.tokenType==='driver'?mark(req,res):next();
  });
 }
 app.use(router);
}

export async function assertCaptainScreenAcl(pool,{notificationWrites=false}={}){
 const columns={
  children:['_id','driverId','accountSource','instituteId','isActive','deletedAt','name','grade','school','pickupLocation','dropoffLocation','pickupTime','eveningPickup','status','parentId'],
  trips:['child','parent','driverId','createdAt'],
  notifications:['driver','parent','child','recipientType','_id','title','message','type','priority','read','readAt','createdAt','notificationKey'],
 };
 const fields=Object.entries(columns).flatMap(([table,names])=>names.map(column=>({table,column,privilege:'SELECT'})));
 if(notificationWrites)for(const column of ['read','readAt'])fields.push({table:'notifications',column,privilege:'UPDATE'});
 const {rows}=await pool.query(
  'SELECT COALESCE(bool_and(has_column_privilege(current_user,format(\'asan_app.%I\',wanted."table"),wanted."column",wanted.privilege)),false) AS ready FROM jsonb_to_recordset($1::jsonb) AS wanted("table" text,"column" text,privilege text)',
  [JSON.stringify(fields)]
 );
 if(rows[0]?.ready!==true)throw Object.assign(new Error('SQL_CAPTAIN_SCREEN_ACL_REQUIRED'),{code:'SQL_CAPTAIN_SCREEN_ACL_REQUIRED'});
}
