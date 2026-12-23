import express from 'express';
import {randomBytes,createHash} from 'node:crypto';
import {createInstituteDeletion} from './instituteDeletion.js';
const fail=(message,status=400,code='PARENT_ACCOUNT_ACTION_INVALID')=>Object.assign(new Error(message),{status,code});
const sha=value=>createHash('sha256').update(value).digest('hex');
const idOf=value=>{if(typeof value!=='string'||!/^[a-f0-9]{24}$/.test(value))throw fail('Invalid account or child ID.');return value;};
const fieldText=(value,max,required=false)=>{if(typeof value!=='string'||value.trim().length>max||required&&!value.trim()||/[\x00-\x1f\x7f]/.test(value))throw fail('Enter valid profile details.');return value.trim();};
const location=value=>{if(!value||typeof value!=='object'||Array.isArray(value))throw fail('Choose valid pickup and drop-off locations.');const n=(v,max)=>{if(!['string','number'].includes(typeof v)||String(v).trim()===''||!Number.isFinite(Number(v))||Math.abs(Number(v))>max)throw fail('Choose valid pickup and drop-off locations.');return Number(v);};return{lat:n(value.lat,90),lng:n(value.lng,180)};};
const childFields=['_id','name','age','school','grade','parentId','driverId','status','location','dropLocationCoords','pickupTime','dropoffTime','eveningPickup','eveningDrop','pickupLocation','dropoffLocation','routeDistance','estimatedDuration','accountSource','instituteId','instituteName','pickupMode','pickupStopName','assignedRouteName','assignedVehicleNumber','monthlyTransportFee','createdAt','updatedAt'];
const safeChild=row=>Object.fromEntries(childFields.filter(key=>row[key]!==undefined).map(key=>[key,['age','routeDistance','estimatedDuration','monthlyTransportFee'].includes(key)&&row[key]!=null?Number(row[key]):row[key]]));
const safeParent=row=>Object.fromEntries(['_id','name','email','phone','address','homeLocation','accountSource','instituteId','instituteName','createdAt','updatedAt'].map(key=>[key,row[key]]));
const bearer=req=>{const token=req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];if(!token)throw fail('Parent authentication is required.',401);return token;};

export function createParentAccountActions(pool,{sessions,otp,estimateRoute,now=()=>new Date()}={}){
 if(!pool?.connect||!sessions?.verifyAccess||!otp?.issue||!otp?.consume)throw TypeError('Explicit SQL parent services required');
 const date=()=>new Date(now()),anonymize=createInstituteDeletion({}).anonymize;
 async function tx(work){const c=await pool.connect();try{await c.query('BEGIN');const result=await work(c);await c.query('COMMIT');return result;}catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}}
 async function parentTx(token,work){
  const initialActor=await sessions.verifyAccess(token,{kind:'parent'});
  return tx(c=>work({query:c.query.bind(c),initialActor}));
 }
 async function parentScope(token,c,write=false,initial=c.initialActor){
  if(!initial)throw TypeError('Preverified parent scope required');
  const row=(await c.query('SELECT * FROM asan_app.parents WHERE "_id"=$1'+(write?' FOR UPDATE':' FOR SHARE'),[initial.id])).rows[0];
  const actor=await sessions.verifyAccess(token,{kind:'parent'},c);
  if(!row||row.deletedAt||row.isActive!==true||actor.id!==row._id)throw fail('This account is unavailable.',403);
  return{row,actor};
 }
 const individual=row=>{if(row.accountSource!=='individual'||row.instituteId)throw fail('Your institute manages these transport records. Contact your coordinator.',403,'PARENT_INSTITUTE_MANAGED');};
 const owner=(requested,row)=>{if(requested!==undefined&&String(requested)!==row._id)throw fail('You cannot access another account.',403);};
 async function child(c,parent,id,lock=false){const row=(await c.query('SELECT * FROM asan_app.children WHERE "_id"=$1 AND "parentId"=$2 AND "deletedAt" IS NULL AND "isActive"=true'+(lock?' FOR UPDATE':''),[idOf(id),parent._id])).rows[0];if(!row)throw fail('Child not found.',404);if((row.instituteId??null)!==(parent.instituteId??null)||row.accountSource!==parent.accountSource)throw fail('Child membership needs review.',403);return row;}
 async function devices(token,body){return parentTx(token,async c=>{
  const {row,actor}=await parentScope(token,c,true);owner(body?.parentId,row);
  const deviceToken=typeof body?.fcmToken==='string'?body.fcmToken.trim():'';if(!deviceToken||deviceToken.length>4096||/\s/.test(deviceToken))throw fail('Enter a valid device token.');
  const hash=sha(deviceToken);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['push-token:'+hash]);
  const conflict=await c.query('SELECT 1 FROM asan_app.parents WHERE "_id"<>$1 AND "deletedAt" IS NULL AND "fcmTokens" ? $2 UNION ALL SELECT 1 FROM asan_app.drivers WHERE "deletedAt" IS NULL AND "fcmTokens" ? $2 LIMIT 1',[row._id,deviceToken]);if(conflict.rows.length)throw fail('This device token is already registered to another account. Sign out there first.',409);
  const existing=Array.isArray(row.fcmTokens)?row.fcmTokens:[];if(existing.length>=20&&!existing.includes(deviceToken))throw fail('Too many registered devices. Sign out of an old device first.',409);
  await c.query('INSERT INTO asan_app.parent_device_registrations(session_id,parent_id,token_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[actor.sid,row._id,hash]);
  await c.query('UPDATE asan_app.parents SET "fcmTokens"=$2::jsonb,"updatedAt"=$3 WHERE "_id"=$1',[row._id,JSON.stringify([...new Set([...existing,deviceToken])]),date()]);return{success:true,message:'FCM token saved successfully'};
 });}
 async function releaseToken(c,parentId,sessionId,deviceToken){
  const token=typeof deviceToken==='string'?deviceToken.trim():'';if(!token)return;
  await c.query('DELETE FROM asan_app.parent_device_registrations WHERE session_id=$1 AND parent_id=$2 AND token_hash=$3',[sessionId,parentId,sha(token)]);
  await c.query('UPDATE asan_app.parents SET "fcmTokens"=coalesce((SELECT jsonb_agg(value) FROM jsonb_array_elements_text(coalesce("fcmTokens",\'[]\'::jsonb)) value WHERE value<>$2),\'[]\'::jsonb) WHERE "_id"=$1 AND NOT EXISTS(SELECT 1 FROM asan_app.parent_device_registrations WHERE parent_id=$1 AND token_hash=$3)',[parentId,token,sha(token)]);
 }
 async function family(token,{parentId,childId}={}){return parentTx(token,async c=>{const{row}=await parentScope(token,c);owner(parentId,row);if(childId)return{success:true,data:safeChild(await child(c,row,childId))};const rows=(await c.query('SELECT * FROM asan_app.children WHERE "parentId"=$1 AND "deletedAt" IS NULL AND "isActive"=true ORDER BY "_id" LIMIT 101',[row._id])).rows;if(rows.length>100)throw fail('This family needs paginated review.',409);if(rows.some(item=>item.accountSource!==row.accountSource||(item.instituteId??null)!==(row.instituteId??null)))throw fail('Family membership needs review.',403);return{success:true,data:rows.map(safeChild)};});}
 const metadata=['name','age','school','grade','pickupTime','dropoffTime','eveningPickup','eveningDrop','pickupLocation','dropoffLocation'];
 function details(body,existing={}){
  if(!body||typeof body!=='object'||Array.isArray(body))throw fail('Invalid child details.');
  const values={};for(const key of metadata){const value=body[key]??existing[key]??(key==='age'?null:'');if(key==='age'){if(value===null||value===''){values.age=null;continue;}if(!['number','string'].includes(typeof value)||!Number.isInteger(Number(value))||Number(value)<1||Number(value)>25)throw fail('Age must be between 1 and 25.');values.age=Number(value);}else values[key]=fieldText(value,key==='name'?200:key.includes('Location')?1000:200,key==='name');}
  values.location=location(body.location??existing.location);values.dropLocationCoords=location(body.dropLocationCoords??existing.dropLocationCoords);return values;
 }
 async function route(values){
  if(typeof estimateRoute!=='function')throw fail('Route verification is not configured.',503,'PARENT_ROUTE_ESTIMATION_HOLD');
  const controller=new AbortController();let timer;
  try{const result=await Promise.race([Promise.resolve().then(()=>estimateRoute({pickup:values.location,drop:values.dropLocationCoords,signal:controller.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(fail('Route verification timed out.',503));},8000);})]);
   if(!result||!Number.isFinite(result.routeDistance)||result.routeDistance<0||result.routeDistance>1000||!Number.isFinite(result.estimatedDuration)||result.estimatedDuration<0||result.estimatedDuration>1440)throw fail('Route verification failed.',503);
   return{routeDistance:result.routeDistance,estimatedDuration:result.estimatedDuration};
  }finally{clearTimeout(timer);controller.abort();}
 }
 async function clearService(c,parent,ids,{closure=false}={}){
  const args=[parent._id,ids];
  if((await c.query("SELECT 1 FROM asan_app.trips WHERE parent=$1 AND ($3::boolean OR child=ANY($2::text[]) OR students ?| $2::text[]) AND status='in_transit' LIMIT 1",[...args,closure])).rows.length)throw fail('Finish the current ride first.',409,'PARENT_ACTIVE_RIDE');
  const bookWhere=closure?'"parentId"=$1':'"parentId"=$1 AND ("childId"=ANY($2::text[]) OR "childIds" ?| $2::text[])';
  const bookings=(await c.query('SELECT * FROM asan_app.bookings WHERE '+bookWhere+' FOR UPDATE',closure?[parent._id]:args)).rows;
  if(bookings.some(item=>!['cancelled','expired'].includes(item.status)&&!(item.status==='active'&&item.serviceEndsAt&&+new Date(item.serviceEndsAt)<=+date())))throw fail('End or resolve the current booking before changing these records.',409,'PARENT_ACTIVE_SERVICE');
  if(closure&&(await c.query("SELECT 1 FROM asan_app.driverrequests WHERE \"parentId\"=$1 AND status IN ('Pending','Assigned') LIMIT 1",[parent._id])).rows.length)throw fail('Resolve the open ride request first.',409);
  const invoices=(await c.query('SELECT * FROM asan_app.invoices WHERE "parentId"=$1'+(closure?'':' AND "childId"=ANY($2::text[])')+' FOR UPDATE',closure?[parent._id]:args)).rows;
  if(invoices.some(item=>!['Paid','Cancelled'].includes(item.status)&&item.paymentStatus!=='Success'))throw fail('Resolve pending invoices before closing these records.',409,'PARENT_FINANCE_REVIEW');
  if((await c.query("SELECT 1 FROM asan_app.booking_checkout_intents WHERE parent_id=$1 AND state<>'captured' LIMIT 1",[parent._id])).rows.length||(await c.query("SELECT 1 FROM asan_app.invoice_checkout_intents WHERE parent_id=$1 AND state<>'captured' LIMIT 1",[parent._id])).rows.length)throw fail('A checkout requires reconciliation.',409,'PARENT_FINANCE_REVIEW');
  if((await c.query("SELECT 1 FROM asan_app.bookingpayments WHERE \"parentId\"=$1 AND status IN ('CREATING','CREATED','ACTIVE','PENDING','REFUNDING','REFUND_FAILED') LIMIT 1",[parent._id])).rows.length)throw fail('A payment requires reconciliation.',409,'PARENT_FINANCE_REVIEW');
  if((await c.query("SELECT 1 FROM asan_app.childlocationchangerequests WHERE \"parentId\"=$1 AND status IN ('pending','approved','awaiting_payment') LIMIT 1",[parent._id])).rows.length)throw fail('Resolve the open location change first.',409);
  if(closure&&(await c.query('SELECT 1 FROM asan_app.securitydeposits WHERE "parentId"=$1 AND "availableBalance">0 LIMIT 1',[parent._id])).rows.length)throw fail('Resolve the remaining security deposit first.',409,'PARENT_FINANCE_REVIEW');
 }
 async function saveChild(token,body,id){
  const initial=await parentTx(token,async c=>{const{row}=await parentScope(token,c);individual(row);owner(body?.parentId,row);return id?child(c,row,id):null;});
  const values=details(body,initial??{}),routeChanged=!initial||JSON.stringify(initial.location)!==JSON.stringify(values.location)||JSON.stringify(initial.dropLocationCoords)!==JSON.stringify(values.dropLocationCoords);
  const estimated=routeChanged?await route(values):{};
  return parentTx(token,async c=>{const{row}=await parentScope(token,c,true);individual(row);owner(body?.parentId,row);
   let current;if(id){current=await child(c,row,id,true);if(JSON.stringify(current)!==JSON.stringify(initial))throw fail('This child profile changed. Refresh and retry.',409);if([...metadata.filter(key=>!['name','age','grade'].includes(key)),'location','dropLocationCoords'].some(key=>JSON.stringify(current[key])!==JSON.stringify(values[key])))await clearService(c,row,[id]);}
   const data={...values,...estimated,updatedAt:date()};
   if(!id){if((await c.query('SELECT count(*)::int n FROM asan_app.active_children WHERE "parentId"=$1',[row._id])).rows[0].n>=100)throw fail('Family profile limit reached. Contact support.',409);data._id=randomBytes(12).toString('hex');data.parentId=row._id;data.driverId='';data.accountSource='individual';data.status='waiting';data.isActive=true;data.createdAt=date();}
   const keys=Object.keys(data),args=keys.map(key=>['location','dropLocationCoords'].includes(key)?JSON.stringify(data[key]):data[key]);
   const result=id?await c.query('UPDATE asan_app.children SET '+keys.map((key,index)=>'"'+key+'"=$'+(index+1)).join(',')+' WHERE "_id"=$'+(args.length+1)+' RETURNING *',[...args,id]):await c.query('INSERT INTO asan_app.children('+keys.map(key=>'"'+key+'"').join(',')+') VALUES('+keys.map((_,index)=>'$'+(index+1)).join(',')+') RETURNING *',args);
   return{success:true,message:id?'Child updated successfully':'Child added successfully',data:safeChild(result.rows[0])};
  });
 }
 async function scrubChildren(c,parent,children){
  for(const item of children){if(Number(item.depositBalance)>0)throw fail('Resolve the remaining child deposit first.',409,'PARENT_FINANCE_REVIEW');await anonymize(c,'children',item);}
  const ids=children.map(item=>item._id);
  await c.query("UPDATE asan_app.trips SET status='cancelled' WHERE parent=$1 AND (child=ANY($2::text[]) OR students ?| $2::text[]) AND status='waiting'",[parent._id,ids]);
  await c.query('UPDATE asan_app.trips SET "childName"=\'Deleted student\',route=NULL,"morningDrop"=CASE WHEN "morningDrop"->>\'publicId\' IS NOT NULL THEN jsonb_build_object(\'publicId\',"morningDrop"->>\'publicId\',\'expiresAt\',CURRENT_TIMESTAMP,\'uploadStatus\',\'uploaded\') ELSE NULL END,"afternoonPickup"=CASE WHEN "afternoonPickup"->>\'publicId\' IS NOT NULL THEN jsonb_build_object(\'publicId\',"afternoonPickup"->>\'publicId\',\'expiresAt\',CURRENT_TIMESTAMP,\'uploadStatus\',\'uploaded\') ELSE NULL END WHERE parent=$1 AND child=ANY($2::text[])',[parent._id,ids]);
  await c.query('UPDATE asan_app.childlocationchangerequests SET "parentName"=\'Deleted account\',"parentPhone"=\'\',"childName"=\'Deleted student\',reason=\'Account closed\',"proposedAddress"=\'\',"proposedCoordinates"=NULL,"proposedSchoolAddress"=\'\',"proposedSchoolCoordinates"=NULL,"nextQuote"=NULL WHERE "parentId"=$1 AND "childId"=ANY($2::text[])',[parent._id,ids]);
 }
 async function deleteChild(token,id){return parentTx(token,async c=>{
  const{row,actor}=await parentScope(token,c,true);individual(row);idOf(id);
  const result=await c.query('SELECT asan_app.remove_parent_child_profile($1,$2,$3) AS result',[row._id,actor.sid,id]);
  const code=result.rows[0]?.result;
  const errors={INVALID:['Invalid child ID.',400,'PARENT_ACCOUNT_ACTION_INVALID'],SESSION_INVALID:['Your session is no longer valid.',401,'SESSION_REVOKED'],INSTITUTE_MANAGED:['Your institute manages these transport records. Contact your coordinator.',403,'PARENT_INSTITUTE_MANAGED'],NOT_FOUND:['Child not found.',404,'PARENT_ACCOUNT_ACTION_INVALID'],ACTIVE_RIDE:['Finish the current ride first.',409,'PARENT_ACTIVE_RIDE'],ACTIVE_SERVICE:['End or resolve the current booking before changing these records.',409,'PARENT_ACTIVE_SERVICE'],OPEN_REQUEST:['Resolve the open ride request first.',409,'PARENT_OPEN_REQUEST'],FINANCE_REVIEW:['Resolve any outstanding payment or deposit first.',409,'PARENT_FINANCE_REVIEW'],LOCATION_REVIEW:['Resolve the open location change first.',409,'PARENT_LOCATION_REVIEW']};
  if(code==='REMOVED')return{success:true,message:'Child profile removed; trip and payment history retained.'};
  if(Object.hasOwn(errors,code))throw fail(...errors[code]);
  throw fail('This account action is temporarily unavailable.',503,'PARENT_CHILD_DELETE_HOLD');
 });}
 const deletionContext=(row,sid)=>({email:row.email.trim().toLowerCase(),purpose:'parent_close_account',subject:row._id,binding:JSON.stringify([row._id,row.email,Number(row.sessionVersion),sid])});
 async function sendDeleteOtp(token){const context=await parentTx(token,async c=>{const{row,actor}=await parentScope(token,c);individual(row);return deletionContext(row,actor.sid);});const result=await otp.issue(context);return{success:true,challengeId:result.challengeId,expiresIn:result.expiresInSeconds};}
 async function closeAccount(token,body){
  const initialActor=await sessions.verifyAccess(token,{kind:'parent'});
  const context=await parentTx(token,async c=>{const{row,actor}=await parentScope(token,c);individual(row);owner(body?.parentId,row);return deletionContext(row,actor.sid);});
  if(body?.confirm!==true)throw fail('Confirm account closure and verify your email.',400);
  return otp.consume({...context,code:body?.otp,challengeId:body?.challengeId},async c=>{const{row}=await parentScope(token,c,true,initialActor);individual(row);const children=(await c.query('SELECT * FROM asan_app.active_children WHERE "parentId"=$1 ORDER BY "_id" LIMIT 101 FOR UPDATE',[row._id])).rows;
   if(children.length>100)throw fail('Family records require support review.',409);
   if(children.some(item=>item.accountSource!=='individual'||item.instituteId))throw fail('Institute-managed records need coordinator review.',409);
   await clearService(c,row,children.map(item=>item._id),{closure:true});await scrubChildren(c,row,children);await anonymize(c,'parents',row);
   await c.query('UPDATE asan_app.trips SET route=NULL WHERE parent=$1',[row._id]);return{success:true,signInRequired:true,message:'Account closed. Necessary trip and payment history is retained under a disabled account reference.'};
  });
 }
 async function revokeAll(token){return parentTx(token,async c=>{const{row}=await parentScope(token,c,true);await c.query('UPDATE asan_app.parents SET "sessionVersion"="sessionVersion"+1,"fcmTokens"=\'[]\'::jsonb WHERE "_id"=$1',[row._id]);await c.query('UPDATE asan_app.authsessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE kind=\'parent\' AND "accountId"=$1 AND "revokedAt" IS NULL',[row._id]);return{success:true,signInRequired:true};});}
 async function download(token,parentId,query={}){return parentTx(token,async c=>{
  const{row}=await parentScope(token,c);owner(parentId,row);const limit=query.limit===undefined?100:Number(query.limit);if(!Number.isInteger(limit)||limit<1||limit>200)throw fail('Invalid export page size.');
  const tables=[['children','"parentId"','"_id",name,age,school,grade,"parentId","accountSource","instituteId","deletedAt"'],['trips','parent','"_id",child,"tripType",status,"createdAt","pickupTime","dropTime"'],['invoices','"parentId"','"_id","childId",month,status,"paymentStatus","totalAmount","paidAt"'],['notifications','parent','"_id",title,message,"createdAt"']];
  const data={parent:safeParent(row),downloadedAt:date().toISOString()},pagination={};
  for(const[name,ownerField,columns]of tables){const after=query['after_'+name]??'';if(typeof after!=='string'||after.length>128)throw fail('Invalid export cursor.');const result=(await c.query('SELECT '+columns+' FROM asan_app.'+name+' WHERE '+ownerField+'=$1 AND "_id">$2 ORDER BY "_id" LIMIT $3',[row._id,after,limit+1])).rows;const page=result.slice(0,limit);data[name]=page;pagination[name]={hasMore:result.length>limit,nextCursor:result.length>limit?page.at(-1)._id:null};}
  return{success:true,data,pagination};
 });}
 const run=work=>async(req,res)=>{res.set('Cache-Control','private, no-store');try{const result=await work(req);return res.status(req.method==='POST'&&req.path==='/add'?201:200).json(result);}catch(error){const status=error.status??error.statusCode??503;return res.status(status).json({success:false,code:error.code??'PARENT_ACCOUNT_ACTION_UNAVAILABLE',message:status>=500?'This account action is temporarily unavailable.':error.message});}};
 const profileRouter=express.Router(),childRouter=express.Router(),deviceRouter=express.Router();
 profileRouter.get('/download-data/:parentId',run(req=>download(bearer(req),req.params.parentId,req.query)));
 profileRouter.post('/send-delete-otp',run(req=>sendDeleteOtp(bearer(req))));
 profileRouter.post('/revoke-all-sessions',run(req=>revokeAll(bearer(req))));
 profileRouter.delete('/me',run(req=>closeAccount(bearer(req),req.body)));
 profileRouter.delete('/:id',run(req=>{idOf(req.params.id);return closeAccount(bearer(req),{...req.body,parentId:req.params.id});}));
 deviceRouter.post('/save-token',run(req=>devices(bearer(req),req.body)));
 childRouter.get('/parent/:parentId',run(req=>family(bearer(req),{parentId:req.params.parentId})));
 childRouter.get('/single/:id',run(req=>family(bearer(req),{childId:req.params.id})));
 childRouter.post('/add',run(req=>saveChild(bearer(req),req.body)));
 childRouter.put('/:id',run(req=>saveChild(bearer(req),req.body,req.params.id)));
 childRouter.delete('/:id',run(req=>deleteChild(bearer(req),req.params.id)));
 return Object.freeze({profileRouter,childRouter,deviceRouter,service:{devices,releaseToken,family,saveChild,deleteChild,sendDeleteOtp,closeAccount,revokeAll,download}});
}
