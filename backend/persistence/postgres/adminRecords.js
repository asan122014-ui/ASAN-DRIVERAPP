import {queueCaptainNotice} from './captainNotices.js';
import {randomBytes} from 'node:crypto';
import Driver from '../../models/Driver.js';
import {saveEntity} from './entities.js';
import {createInstituteDeletion} from './instituteDeletion.js';
import {sendWebsiteEnquiryEmail} from '../../services/websiteEnquiryEmail.js';

const problem=(message,status)=>Object.assign(new Error(message),{status});
export function createAdminRecords(database,{deliverRejection=async row=>sendWebsiteEnquiryEmail({from:process.env.RESEND_FROM_EMAIL||'ASAN Rides <onboarding@resend.dev>',to:[row.email],subject:'Update on your ASANRIDES Driver application',text:`Hello ${row.name},\n\nYour driver application was not approved.\nReason: ${row.rejectionReason}\n\nASAN Rides`},'driver-rejection-'+row._id),rejectionCoordinator}={}){
 if(typeof database?.query!=='function'||typeof database?.connect!=='function')throw new TypeError('A PostgreSQL connection pool is required');
 async function guard(admin,client=database){
  if(!admin?._id)throw problem('Admin sign-in required.',401);
  const row=(await client.query('SELECT "_id",email,role,"isActive","sessionVersion" FROM asan_app.admins WHERE "_id"=$1'+(client===database?'':' FOR SHARE'),[String(admin._id)])).rows[0];
  if(row&&admin.sessionVersion!==undefined&&Number(admin.sessionVersion)!==Number(row.sessionVersion))throw problem('Sign in again.',401);
  if(!row||row.isActive===false||!['superadmin','reviewer'].includes(row.role))throw problem('Admin access is restricted.',403);return row;
 }
 async function dashboard(admin){await guard(admin);const row=(await database.query(`SELECT
 (SELECT count(*)::int FROM asan_app.active_drivers) AS current,
 (SELECT count(*)::int FROM asan_app.active_drivers WHERE status='pending') AS pending,
 (SELECT count(*)::int FROM asan_app.active_drivers WHERE status='approved') AS approved,
 (SELECT count(*)::int FROM asan_app.rejecteddrivers WHERE "emailSent"=true) AS rejected,
 (SELECT count(*)::int FROM asan_app.active_children)+(SELECT count(*)::int FROM asan_app.active_students) AS students,
 (SELECT count(*)::int FROM asan_app.trips) AS trips`)).rows[0];return {totalDrivers:row.current+row.rejected,pendingDrivers:row.pending,approvedDrivers:row.approved,rejectedDrivers:row.rejected,totalStudents:row.students,totalTrips:row.trips};}
 const rejected=row=>({_id:row._id,name:row.name,email:row.email,phone:row.phone??'',driverId:row.originalDriverId??null,originalDriverMongoId:row.originalDriverMongoId,status:'rejected',rejectionReason:row.rejectionReason,rejectedAt:row.rejectedAt,reviewedBy:row.reviewer??row.reviewedBy??null,emailSent:Boolean(row.emailSent),emailSentAt:row.emailSentAt??null,acknowledged:Boolean(row.acknowledged),acknowledgedAt:row.acknowledgedAt??null,active:Boolean(row.active),createdAt:row.createdAt,updatedAt:row.updatedAt,isRejectedSnapshot:true});
 function driver(row){if(!row)return null;const result=new Driver(row).toJSON();if(row.reviewer!==undefined)result.reviewedBy=row.reviewer;delete result.reviewer;return result;}
 async function drivers(admin,{status='',search=''}={}){
  await guard(admin);const isRejected=String(status).trim().toLowerCase()==='rejected';
  const table=isRejected?'rejecteddrivers':'active_drivers',where=isRejected?['d."emailSent"=true']:[],values=[];
  const normalized=String(status).trim().toLowerCase();if(!isRejected&&['pending','approved'].includes(normalized)){values.push(normalized);where.push('d.status=$'+values.length);}
  if(String(search).trim()){
   const fields=isRejected?['name','email','phone','originalDriverId','originalDriverMongoId']:['name','email','phone','driverId','vehicleNumber'];
   values.push(String(search).trim().slice(0,200));where.push('('+fields.map(field=>`strpos(lower(coalesce(d."${field}",'')),lower($${values.length}))>0`).join(' OR ')+')');
  }
  const rows=(await database.query(`SELECT d.*,CASE WHEN a."_id" IS NULL THEN NULL ELSE jsonb_build_object('_id',a."_id",'email',a.email,'role',a.role) END reviewer FROM asan_app.${table} d LEFT JOIN asan_app.admins a ON a."_id"=d."reviewedBy" ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY d.${isRejected?'"rejectedAt"':'"createdAt"'} DESC NULLS LAST,d."_id"`,values)).rows;
  return rows.map(row=>isRejected?rejected({...row,reviewedBy:row.reviewer}):driver(row));
 }
 async function byId(admin,id){
  await guard(admin);if(!/^[a-f0-9]{24}$/i.test(id))throw problem('Invalid Driver ID',400);
  const row=(await database.query(`SELECT d.*,CASE WHEN a."_id" IS NULL THEN NULL ELSE jsonb_build_object('_id',a."_id",'email',a.email,'role',a.role) END reviewer FROM asan_app.active_drivers d LEFT JOIN asan_app.admins a ON a."_id"=d."reviewedBy" WHERE d."_id"=$1`,[id])).rows[0];if(row)return driver(row);
  const old=(await database.query(`SELECT d.*,CASE WHEN a."_id" IS NULL THEN NULL ELSE jsonb_build_object('_id',a."_id",'email',a.email,'role',a.role) END reviewer FROM asan_app.rejecteddrivers d LEFT JOIN asan_app.admins a ON a."_id"=d."reviewedBy" WHERE d."_id"=$1`,[id])).rows[0];if(old)return rejected(old);throw problem('Driver not found',404);
 }
 async function logs(admin){if((await guard(admin)).role!=='superadmin')throw problem('Audit logs require a superadmin.',403);return (await database.query(`SELECT l.*,CASE WHEN a."_id" IS NULL THEN NULL ELSE jsonb_build_object('_id',a."_id",'email',a.email,'role',a.role) END AS "adminId",CASE WHEN d."_id" IS NULL THEN NULL ELSE jsonb_build_object('_id',d."_id",'name',d.name,'driverId',d."driverId",'email',d.email,'status',d.status) END AS "driverId" FROM asan_app.adminlogs l LEFT JOIN asan_app.admins a ON a."_id"=l."adminId" LEFT JOIN asan_app.drivers d ON d."_id"=l."driverId" ORDER BY l."createdAt" DESC NULLS LAST,l."_id"`)).rows;}
 async function analytics(admin){
  const stats=await dashboard(admin);const start=new Date();start.setUTCHours(0,0,0,0);start.setUTCDate(start.getUTCDate()-6);
  const group=async(table,column,filter='')=>(await database.query(`SELECT to_char("${column}" AT TIME ZONE 'UTC','YYYY-MM-DD') AS "_id",count(*)::int AS count FROM asan_app.${table} WHERE "${column}">=$1 ${filter} GROUP BY 1 ORDER BY 1`,[start])).rows;
  return {summary:{total:stats.totalDrivers,approved:stats.approvedDrivers,pending:stats.pendingDrivers,rejected:stats.rejectedDrivers},registrations:await group('active_drivers','createdAt'),approvals:await group('active_drivers','approvedAt',"AND status='approved'"),rejections:await group('rejecteddrivers','rejectedAt','AND "emailSent"=true')};
 }
 async function approve(admin,id){
  if(!/^[a-f0-9]{24}$/i.test(id))throw problem('Invalid Driver ID',400);
  const client=await database.connect();try{
   await client.query('BEGIN');const actor=await guard(admin,client);
   const row=(await client.query('SELECT * FROM asan_app.drivers WHERE "_id"=$1 AND "deletedAt" IS NULL AND "isActive"=true FOR UPDATE',[id])).rows[0];if(!row)throw problem('Driver not found',404);
   if(row.status==='approved'){await client.query('COMMIT');return {success:true,message:'Driver is already approved',data:driver(row)};}
   if(row.status!=='pending')throw problem('Driver is not awaiting approval',409);
   if((await client.query('SELECT 1 FROM asan_app.rejecteddrivers WHERE "originalDriverMongoId"=$1 AND active=true LIMIT 1',[id])).rowCount)throw problem('A driver rejection is already being processed.',409);
   // Approval changes only the review fields. Never upsert a full driver row or
   // overwrite immutable KYC references just to change its review status.
   const at=new Date();
   const updated=(await client.query("UPDATE asan_app.drivers SET status='approved', \"rejectionReason\"=NULL, \"approvedAt\"=$2, \"rejectedAt\"=NULL, \"reviewedBy\"=$3, \"updatedAt\"=$2 WHERE \"_id\"=$1 AND status='pending' AND \"deletedAt\" IS NULL AND \"isActive\"=true RETURNING *",[id,at,actor._id])).rows[0];
   if(!updated)throw problem('The driver review state changed. Retry.',409);
   await client.query('INSERT INTO asan_app.adminlogs ("_id","adminId","driverId",action,message,metadata,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$7)',[randomBytes(12).toString('hex'),actor._id,id,'DRIVER_APPROVED','Driver approved',JSON.stringify({driverId:row.driverId,driverMongoId:id,previousStatus:row.status,newStatus:'approved'}),at]);
   if(/^[A-Z0-9][A-Z0-9-]{2,49}$/.test(updated.driverId??"")) await queueCaptainNotice(client,{driverRef:updated.driverId,key:"CAPTAIN_ACCOUNT_APPROVED",sourceId:id,at});
   await client.query('COMMIT');return {success:true,message:'Driver approved successfully',data:driver(updated)};
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
 async function transaction(work){const client=await database.connect();try{await client.query('BEGIN');const value=await work(client);await client.query('COMMIT');return value;}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}
 async function reject(admin,id,inputReason){
  if(!/^[a-f0-9]{24}$/i.test(id))throw problem('Invalid Driver ID',400);
  const reason=String(inputReason??'').trim();if(reason.length<5||reason.length>500)throw problem('Provide a rejection reason of 5–500 characters.',400);
  const pending=await transaction(async client=>{
   const actor=await guard(admin,client);await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['driver-review:'+id]);
   const row=(await client.query('SELECT * FROM asan_app.active_drivers WHERE "_id"=$1 FOR UPDATE',[id])).rows[0];
   const prior=(await client.query('SELECT * FROM asan_app.rejecteddrivers WHERE "originalDriverMongoId"=$1 AND active=true ORDER BY "rejectedAt" DESC LIMIT 1 FOR UPDATE',[id])).rows[0];
   if(!row){if(prior?.emailSent)return prior;throw problem('Driver not found',404);}
   if(row.status!=='pending')throw problem('Only pending driver applications can be rejected.',409);
   if(prior){if(prior.rejectionReason!==reason)throw problem('A rejection is already pending. Retry with its original reason.',409);return prior;}
   return saveEntity(client,'rejecteddrivers',{name:row.name,email:row.email,phone:row.phone??'',originalDriverMongoId:id,originalDriverId:row.driverId??null,rejectionReason:reason,rejectedAt:new Date(),reviewedBy:actor._id,emailSent:false,active:true,acknowledged:false});
  });
  if(rejectionCoordinator)return rejectionCoordinator(pending,admin);
  if(!pending.emailSent){try{await deliverRejection({...pending,_id:String(pending._id)});}catch{throw problem('The rejection email could not be sent. The driver was not removed. Retry this action.',502);}}
  return transaction(async client=>{
   const actor=await guard(admin,client);await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['driver-review:'+id]);
   const row=(await client.query('SELECT * FROM asan_app.active_drivers WHERE "_id"=$1 FOR UPDATE',[id])).rows[0];
   const prior=(await client.query('SELECT * FROM asan_app.rejecteddrivers WHERE "_id"=$1 FOR UPDATE',[String(pending._id)])).rows[0];
   if(!prior)throw problem('The rejection record needs review.',409);
   if(row){
    if(row.status!=='pending')throw problem('The driver review state changed. Contact ASAN support.',409);
    await client.query('UPDATE asan_app.rejecteddrivers SET "emailSent"=true,"emailSentAt"=coalesce("emailSentAt",CURRENT_TIMESTAMP),"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=$1',[String(pending._id)]);
    await saveEntity(client,'adminlogs',{adminId:actor._id,driverId:id,action:'DRIVER_REJECTED',message:`Driver application rejected`,metadata:{driverMongoId:id,rejectedDriverRecordId:String(pending._id),previousStatus:'pending',newStatus:'rejected'}});
    await createInstituteDeletion({}).anonymize(client,'drivers',row);
   }
   const result=(await client.query('SELECT * FROM asan_app.rejecteddrivers WHERE "_id"=$1',[String(pending._id)])).rows[0];
   return {success:true,message:'Driver rejected successfully. The rejection email was sent and the registration was disabled.',emailSent:true,driverRemoved:true,data:rejected(result)};
  });
 }
 async function sessionAdmin(id){const row=(await database.query('SELECT "_id",email,role,"isActive","sessionVersion" FROM asan_app.admins WHERE "_id"=$1',[String(id)])).rows[0];return row?{...row,sessionVersion:Number(row.sessionVersion??0)}:null;}
 return Object.freeze({dashboard,drivers,byId,logs,analytics,approve,reject,sessionAdmin});
}

export function attachAdminRecords(app,database,options){const repository=createAdminRecords(database,options);app.locals.adminRecords=repository;return repository;}
