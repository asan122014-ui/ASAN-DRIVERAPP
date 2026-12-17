import {canWriteModule} from '../../institute/permissions.js';
import {enrollmentError} from '../../institute/enrollmentPolicy.js';
import {resolveInstituteRecordLink} from './instituteLinks.js';

const q=s=>'"'+s.replaceAll('"','""')+'"';
export function createInstituteDeletion({scope,transaction}){
 async function anonymize(client,table,row){
  const columns=(await client.query('SELECT column_name,is_nullable,data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2',['asan_app',table])).rows;
  const keep=new Set(['_id','accountSource','instituteId','instituteName','createdAt','parentId','driverId','registrationFeePaid','securityDeposit','depositBalance']);
  const values=[],set=[];
  for(const col of columns){
   const name=col.column_name;if(keep.has(name))continue;
   let value=null;
   if(name==='deletedAt'||name==='updatedAt')value=new Date();
   else if(name==='isActive')value=false;
   else if(name==='name')value='Deleted account';
   else if(name==='email')value='deleted-'+row._id+'@deleted.invalid';
   else if(name==='phone')value=null;
   else if(name==='status')value=table==='drivers'?'rejected':table==='children'?'absent':null;
   else if(name==='sessionVersion')value=Number(row.sessionVersion??0)+1;
   else if(name==='instituteReference'||name==='vehicleNumber'||name==='licenseNumber')value='DELETED-'+row._id;
   else if(name==='fcmTokens'||name==='driverIds')value='[]';
   else if(col.is_nullable==='NO')value=col.data_type==='text'?'deleted':col.data_type==='boolean'?false:0;
   values.push(value);set.push(q(name)+'=$'+values.length);
  }
  values.push(row._id);await client.query(`UPDATE asan_app.${table} SET ${set.join(',')} WHERE "_id"=$${values.length}`,values);
  const noticeFilter=table==='parents'?'parent=$1':table==='drivers'?'driver=$1':'child=$1';
  const noticeValue=table==='drivers'?row.driverId:row._id;
  const noticeIds=(await client.query('SELECT "_id" FROM asan_app.notifications WHERE '+noticeFilter,[noticeValue])).rows.map(item=>item._id);
  if(noticeIds.length)await client.query(`DELETE FROM asan_app.pushdeliveries WHERE data->>'notificationId'=ANY($1::text[])`,[noticeIds]);
  await client.query('DELETE FROM asan_app.notifications WHERE '+noticeFilter,[noticeValue]);
  await client.query(`UPDATE asan_app.admin_activity_events SET details=details-ARRAY['name','email','phone','address','parentName','parentPhone','childName']::text[] WHERE "recordId"=$1 AND collection=$2`,[row._id,table]);
  await client.query(`UPDATE asan_app.admin_email_outbox SET status='cancelled',message='{}'::jsonb WHERE status IN ('pending','failed') AND "_id" IN (SELECT 'activity-'||"_id" FROM asan_app.admin_activity_events WHERE "recordId"=$1 AND collection=$2)`,[row._id,table]);
  if(table==='parents'||table==='drivers'){
   await client.query('UPDATE asan_app.authsessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE "accountId"=$1 AND kind=$2',[row._id,table==='drivers'?'driver':'parent']);
   if(row.email)await client.query('DELETE FROM asan_app.otps WHERE email=$1',[row.email]);
   if(row.fcmTokens?.length)await client.query(`UPDATE asan_app.pushdeliveries SET tokens=(SELECT coalesce(jsonb_agg(value),'[]'::jsonb) FROM jsonb_array_elements_text(tokens) value WHERE NOT (value=ANY($1::text[]))) WHERE tokens ?| $1::text[]`,[row.fcmTokens]);
   if(table==='drivers')await client.query(`UPDATE asan_app.adminlogs SET metadata=coalesce(metadata,'{}'::jsonb)-ARRAY['name','email','phone']::text[],message='Account activity (identity anonymized)' WHERE "driverId"=$1`,[row._id]);
  }
 }
 async function deleteRecord(user,module,id,confirmed=false){
  return transaction(async client=>{
   const {staff,institute}=await scope(user,client);
   if(!canWriteModule(staff.role,module))throw enrollmentError('This role cannot delete this record.',403);
   await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[institute._id+':enrollment']);
   const record=(await client.query('SELECT * FROM asan_app.institute_records WHERE id=$1 AND module=$2 AND "instituteName"=$3 FOR UPDATE',[id,module,institute.name])).rows[0];if(!record)throw enrollmentError('Record not found.',404);
   record.coreLink??=await resolveInstituteRecordLink(client,institute,module,record.data);
   const kind=record.coreLink?.model,table={Driver:'drivers',Parent:'parents',Child:'children'}[kind];
   if(!table){
    if(record.coreLink)throw enrollmentError('This account link needs ASAN Admin review.',409);
    if(module==='Routes'&&(await client.query(`SELECT 1 FROM asan_app.active_children WHERE "instituteId"=$1 AND ("assignedRouteId"=$2 OR "assignedRouteName"=$3) LIMIT 1`,[institute._id,id,record.data?.['Route name']??''])).rowCount)throw enrollmentError('Reassign students before deleting the route.',409);
    await client.query('DELETE FROM asan_app.institute_records WHERE "_id"=$1',[record._id]);return {deletedAccount:false,removedStudents:0};
   }
   if({Driver:'Drivers',Parent:'Parents',Child:'Students'}[kind]!==module)throw enrollmentError('The linked account does not match this directory.',409);
   if(staff.role!=='Institute Admin')throw enrollmentError('Only the Institute Admin can delete linked accounts.',403);
   if(!confirmed)throw enrollmentError('Confirm anonymization and disabling of the linked account.',409);
   const account=(await client.query(`SELECT * FROM asan_app.${table} WHERE "_id"=$1 AND "instituteId"=$2 AND "accountSource"='institute' AND "deletedAt" IS NULL FOR UPDATE`,[String(record.coreLink.id),institute._id])).rows[0];if(!account)throw enrollmentError('The linked account is not managed by this Institute.',409);
   const children=kind==='Child'?[account]:(await client.query(`SELECT * FROM asan_app.active_children WHERE ${kind==='Parent'?'"parentId"':'"driverId"'}=$1 FOR UPDATE`,[kind==='Parent'?account._id:account.driverId])).rows;
   if(children.some(child=>child.instituteId!==institute._id||child.accountSource!=='institute'))throw enrollmentError('This account has assignments outside this Institute.',409);
   const ids=children.map(child=>child._id);
   const tripFilter=`(child=ANY($1::text[]) OR students ?| $1::text[] OR parent=$2 OR "driverId"=$3)`;
   const tripArgs=[ids,kind==='Parent'?account._id:null,kind==='Driver'?account.driverId:null];
   if((await client.query(`SELECT 1 FROM asan_app.trips WHERE status='in_transit' AND ${tripFilter} LIMIT 1`,tripArgs)).rowCount)throw enrollmentError('Finish the current ride before deleting the account.',409);
   const bills=(await client.query(`SELECT * FROM asan_app.invoices WHERE "instituteId"=$1 AND "billingSource"='institute_fixed' AND "childId"=ANY($2::text[]) AND status NOT IN ('Paid','Cancelled') AND "paymentStatus" IS DISTINCT FROM 'Success' FOR UPDATE`,[institute._id,ids])).rows;
   // SQL account deletion never reconciles through legacy or real gateway
   // adapters. Keep every in-flight, provider-bound or uncertain invoice for review.
   if(bills.some(bill=>bill.status==='Processing'||bill.razorpayOrderId||bill.razorpayPaymentId||bill.razorpayOrderLockToken||bill.razorpayOrderLockExpiresAt))
    throw enrollmentError('A payment checkout needs reconciliation. No account was deleted.',409);
   if(bills.length&&(await client.query("SELECT to_regclass('asan_app.invoice_checkout_intents') AS relation")).rows[0].relation){
    const intents=await client.query('SELECT 1 FROM asan_app.invoice_checkout_intents WHERE invoice_id=ANY($1::text[]) LIMIT 1',[bills.map(bill=>bill._id)]);
    if(intents.rows.length)throw enrollmentError('A payment checkout needs reconciliation. No account was deleted.',409);
   }
   await client.query(`UPDATE asan_app.invoices SET status='Cancelled',"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=ANY($1::text[])`,[bills.map(bill=>bill._id)]);
   await client.query(`UPDATE asan_app.trips SET status='cancelled' WHERE status='waiting' AND ${tripFilter}`,tripArgs);
   if(kind==='Driver'){
    const assets=['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack'].map(field=>String(account[field]??'').split('/').at(-1)).filter(id=>/^[a-f0-9]{24}$/i.test(id));
    await client.query('UPDATE asan_app.instituteenrollmentassets SET "deletedAt"=CURRENT_TIMESTAMP,"cleanupPending"=true,"originalName"=NULL WHERE "instituteId"=$1 AND "_id"=ANY($2::text[])',[institute._id,assets]);
    await client.query(`UPDATE asan_app.institute_records SET "routeDriverId"=NULL,data=data||' {"Assigned driver":"","Assigned driver ID":""}'::jsonb,"assignmentRevision"=coalesce("assignmentRevision",0)+1,"updatedAt"=CURRENT_TIMESTAMP WHERE module='Routes' AND "instituteName"=$1 AND ("routeDriverId"=$2 OR data->>'Assigned driver ID'=$2)`,[institute.name,account.driverId]);
    await client.query(`UPDATE asan_app.children SET "driverId"='',"pickupMode"='unassigned',"pickupStopId"='',"pickupStopName"='',"assignedRouteId"='',"assignedRouteName"='',"assignedVehicleNumber"='',"monthlyTransportFee"=NULL WHERE "_id"=ANY($1::text[])`,[ids]);
    await client.query(`UPDATE asan_app.institute_records SET data=data||'{"Driver assigned":"","ASAN ID":"","Assigned route":"","Assigned vehicle":"","Monthly fee":null,"Payment status":"Not billed"}'::jsonb WHERE module='Students' AND "instituteName"=$1 AND "coreLink"->>'id'=ANY($2::text[])`,[institute.name,ids]);
   }else{
    for(const child of children)await anonymize(client,'children',child);
    await client.query(`DELETE FROM asan_app.institute_records WHERE module='Students' AND "instituteName"=$1 AND "coreLink"->>'id'=ANY($2::text[])`,[institute.name,ids]);
    await client.query(`UPDATE asan_app.trips SET "childName"='Deleted student',route=NULL,
     "morningDrop"=CASE WHEN "morningDrop"->>'publicId' IS NOT NULL THEN jsonb_build_object('publicId',"morningDrop"->>'publicId','expiresAt',CURRENT_TIMESTAMP,'uploadStatus','uploaded') ELSE NULL END,
     "afternoonPickup"=CASE WHEN "afternoonPickup"->>'publicId' IS NOT NULL THEN jsonb_build_object('publicId',"afternoonPickup"->>'publicId','expiresAt',CURRENT_TIMESTAMP,'uploadStatus','uploaded') ELSE NULL END
     WHERE child=ANY($1::text[])`,[ids]);
   }
   if(kind!=='Child')await anonymize(client,table,account);
   for(const parentId of new Set(children.map(child=>child.parentId))){
    const active=(await client.query(`SELECT name,"driverId" FROM asan_app.active_children WHERE "parentId"=$1 AND "instituteId"=$2 ORDER BY "_id"`,[parentId,institute._id])).rows;
    const drivers=[...new Set(active.map(child=>child.driverId).filter(Boolean))];
    await client.query(`UPDATE asan_app.active_parents SET "driverIds"=$1::jsonb,"driverId"=$2 WHERE "_id"=$3 AND "instituteId"=$4`,[JSON.stringify(drivers),drivers[0]??null,parentId,institute._id]);
    await client.query(`UPDATE asan_app.institute_records SET data=jsonb_set(data,'{Student}',$1::jsonb) WHERE module='Parents' AND "instituteName"=$2 AND "coreLink"->>'id'=$3`,[JSON.stringify(active.map(child=>child.name).join(', ')),institute.name,parentId]);
   }
   for(const driverId of new Set(children.map(child=>child.driverId).filter(Boolean)))await client.query(`UPDATE asan_app.active_drivers SET "studentsAssigned"=(SELECT count(*) FROM asan_app.active_children WHERE "driverId"=$1 AND "instituteId"=$2) WHERE "driverId"=$1 AND "instituteId"=$2`,[driverId,institute._id]);
   if(kind==='Driver')await client.query(`UPDATE asan_app.trips SET "instituteDriverName"='Deleted driver',"instituteVehicleNumber"='' WHERE "driverId"=$1`,[account.driverId]);
   await client.query('DELETE FROM asan_app.institute_records WHERE "_id"=$1',[record._id]);
   return {deletedAccount:true,anonymized:true,removedStudents:kind==='Driver'?0:ids.length};
  });
 }
 return {deleteRecord,anonymize};
}
