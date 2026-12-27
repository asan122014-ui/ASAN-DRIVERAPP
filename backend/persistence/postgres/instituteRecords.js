import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {queueCaptainNotice} from './captainNotices.js';
import {randomBytes,randomUUID} from 'node:crypto';
import Record from '../../institute/models/Record.js';
import {canWriteModule} from '../../institute/permissions.js';
import {createInstituteEnrollment} from './instituteEnrollment.js';
import {initialRouteStops,effectivePickupMode} from '../../institute/pickupPolicy.js';
import {tripRows} from '../../institute/appTrips.js';
import {createInstituteDeletion} from './instituteDeletion.js';
import {saveEntity} from './entities.js';
import {canWritePath} from '../../institute/permissions.js';
import {formatInstituteMapData} from './instituteMapFormat.js';
import {instituteBillingMonth} from '../../institute/fixedFees.js';
import {resolveInstituteRecordLink} from './instituteLinks.js';
import {createInstituteDashboard} from './instituteDashboard.js';

const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const modules=new Set(['Live tracking','Trips','Routes','Vehicles','Drivers','Maintenance','Documents','Students','Parents','Attendance','Payments','Fees','Invoices','Receipts','Refunds','Notifications','Complaints','Emergency','Reports','Performance','Settings']);
const editable=new Set(['data','stops','deviated','deviationAlert']);
const publicRow=row=>row?{...row,assignmentRevision:Number(row.assignmentRevision??0)}:null;

export function createInstituteRecords(database){
 if(typeof database?.query!=='function'||typeof database?.connect!=='function')throw new TypeError('A PostgreSQL connection pool is required');
 async function transaction(work){const client=await database.connect();try{await client.query('BEGIN');const result=await work(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK');if(error.code==='23505')throw fail('A conflicting account or route already exists. Refresh and try again.',409);throw error;}finally{client.release();}}
 async function scope(user,client=database,{lock=client!==database}={}){
  // caller identity must already be authenticated. Membership and role come
  // from the database again, never from request body or untrusted role claims.
  if(!user?.id&&!user?._id)throw fail('Institute sign-in required.',401);
  const staff=(await client.query(`SELECT u."_id",u.role,u."instituteName",u."sessionVersion" FROM asan_app.institute_users u WHERE u."_id"=$1 AND COALESCE((to_jsonb(u)->>'isActive')::boolean,true) AND to_jsonb(u)->>'deletedAt' IS NULL`+(lock?' FOR SHARE OF u':''),[String(user.id??user._id)])).rows[0];
  if(!staff||!staff.instituteName)throw fail('Institute access unavailable.',403);
  if(user.sessionVersion!==undefined&&Number(user.sessionVersion)!==Number(staff.sessionVersion))throw fail('Sign in again.',401);
  const institute=(await client.query('SELECT * FROM asan_app.institutes WHERE name=$1 AND ($2::text IS NULL OR "_id"=$2)' +(lock?' FOR SHARE':''),[staff.instituteName,user.instituteId??null])).rows[0];
  if(!institute)throw fail('Institute not found.',403);
  return {staff,institute};
 }
 function moduleGuard(module){if(!modules.has(module))throw fail('Unknown module.',404);}
 async function list(user,module){
  moduleGuard(module);const {institute}=await scope(user);
  if(module==='Trips'){
   const children=(await database.query(`SELECT "_id",name,"assignedRouteName","assignedVehicleNumber" FROM asan_app.active_children WHERE "instituteId"=$1 AND "accountSource"='institute'`,[institute._id])).rows;
   const drivers=(await database.query(`SELECT name,"driverId","vehicleNumber" FROM asan_app.active_drivers WHERE "instituteId"=$1 AND "accountSource"='institute'`,[institute._id])).rows;
   const trips=(await database.query(`SELECT * FROM asan_app.trips WHERE "instituteId"=$1 OR ("instituteId" IS NULL AND child=ANY($2::text[]) AND "driverId"=ANY($3::text[])) ORDER BY "startTime" DESC`,[institute._id,children.map(child=>child._id),drivers.map(driver=>driver.driverId)])).rows;
   return tripRows(trips,children,drivers);
  }
  const rows=(await database.query('SELECT * FROM asan_app.institute_records WHERE "instituteName"=$1 AND module=$2 ORDER BY "createdAt" DESC NULLS LAST,"_id" DESC',[institute.name,module])).rows.map(publicRow);
  const kind={Drivers:['drivers','Driver'],Parents:['parents','Parent'],Students:['children','Child']}[module];
  if(kind){
   const accounts=(await database.query(`SELECT * FROM asan_app.active_${kind[0]} WHERE "instituteId"=$1 AND "accountSource"='institute'`,[institute._id])).rows;
   const byId=new Map(accounts.map(account=>[String(account._id),account]));
   const phone=value=>String(value??'').replace(/\D/g,'').replace(/^91(?=\d{10}$)/,'');
   const contact=account=>String(account.email??'').trim().toLowerCase()+':'+phone(account.phone);
   const byContact=new Map(accounts.map(account=>[contact(account),account]));
   const parents=module==='Students'?(await database.query(`SELECT "_id",name,email,phone FROM asan_app.active_parents WHERE "instituteId"=$1 AND "accountSource"='institute'`,[institute._id])).rows:[];
   const legacy=module==='Students'?(await database.query(`SELECT * FROM asan_app.active_students WHERE "instituteId"=$1 AND "accountSource"='institute'`,[institute._id])).rows:[];
   const parentCards=module==='Students'&&rows.some(row=>!row.coreLink)?await list(user,'Parents'):[];
   const linkedParents=new Set(parentCards.filter(row=>row.coreLink?.model==='Parent').map(row=>String(row.coreLink.id)));
   const bills=['Students','Parents'].includes(module)?(await database.query(`SELECT "parentId","childId",status,"paymentStatus" FROM asan_app.invoices WHERE "instituteId"=$1 AND "billingSource"='institute_fixed' AND month=$2`,[institute._id,instituteBillingMonth()])).rows:[];
   for(const row of rows){
    let account=row.coreLink?.model===kind[1]?byId.get(String(row.coreLink.id)):module==='Students'&&row.coreLink?.model==='Student'?legacy.find(account=>String(account._id)===String(row.coreLink.id)):null;
    if(!row.coreLink&&['Drivers','Parents'].includes(module)){
     const email=String(row.data.Email??'').trim().toLowerCase(),number=phone(row.data[module==='Drivers'?'Phone number':'Phone']);
     if(email&&/^\d{10}$/.test(number))account=byContact.get(email+':'+number);
    }
    if(!row.coreLink&&module==='Students'){
     const number=phone(row.data['Parent phone']);
     const parent=parents.find(parent=>linkedParents.has(String(parent._id))&&phone(parent.phone)===number&&/^\d{10}$/.test(number));
     if(parent){const name=String(row.data['Student name']??'').trim().toLowerCase();const matches=accounts.filter(child=>String(child.parentId)===String(parent._id)&&String(child.name).trim().toLowerCase()===name&&String(child.school).trim().toLowerCase()===institute.name.trim().toLowerCase());if(matches.length===1)account=matches[0];else if(!matches.length){const previous=legacy.filter(child=>String(child.parentId)===String(parent._id)&&String(child.name).trim().toLowerCase()===name&&String(child.schoolName).trim().toLowerCase()===institute.name.trim().toLowerCase());if(previous.length===1){account=previous[0];row.coreLink={model:'Student',id:account._id};}}}
    }
    if(account&&!row.coreLink)row.coreLink={model:kind[1],id:account._id};
    if(!account){if(row.coreLink){row.coreLink=null;row.data=Object.fromEntries(Object.entries(row.data??{}).filter(([key])=>['Driver name','Parent name','Student name','Email','Phone','Phone number'].includes(key)));}row.linkStatus='Not linked';row.data['ASAN app link']='Not linked';continue;}
    row.linkStatus='Linked to ASAN app';row.data['ASAN app link']='Linked';
    if(module==='Drivers')Object.assign(row.data,{'Driver name':account.name,Address:account.address,'Phone number':account.phone,Email:account.email,'ASAN ID':account.driverId,'App approval status':account.status});
    if(module==='Parents'){const current=bills.filter(bill=>bill.parentId===account._id&&bill.status!=='Cancelled');Object.assign(row.data,{'Parent name':account.name,Phone:account.phone,Email:account.email,'Payment status':!current.length?'Not billed':current.every(bill=>bill.status==='Paid'&&bill.paymentStatus==='Success')?'Paid':'Pending'});}
    if(module==='Students'){
     const parent=parents.find(parent=>String(parent._id)===String(account.parentId)),bill=bills.find(bill=>bill.childId===account._id);
     Object.assign(row.data,{'Student name':account.name,Class:account.grade??account.className,'Pickup mode':account.pickupMode,'Pickup stop':account.pickupStopName,'Pickup stop ID':account.pickupStopId,'Pickup point':account.pickupLocation,'Pickup point coordinates':account.location,'Monthly fee':account.monthlyTransportFee==null?null:Number(account.monthlyTransportFee),'Transport fee':account.monthlyTransportFee==null?'':`₹${Number(account.monthlyTransportFee).toLocaleString('en-IN')} / month`,'Assigned route':account.assignedRouteName,'Assigned vehicle':account.assignedVehicleNumber,'App ride status':account.status,'Payment status':bill?.status??'Not billed',...(parent?{'Parent name':parent.name,'Parent phone':parent.phone,'Parent email':parent.email}:{})});
    }
   }
  }
  if(module==='Routes'){
   const students=(await database.query(`SELECT name,"assignedRouteId","pickupStopId" FROM asan_app.active_children WHERE "instituteId"=$1 AND "accountSource"='institute' AND "pickupMode"='route_stops'`,[institute._id])).rows;
   for(const route of rows)route.stops=(route.stops??[]).map(stop=>({...stop,students:students.filter(child=>child.assignedRouteId===route.id&&child.pickupStopId===stop.id).map(child=>child.name)}));
  }
  return rows;
 }
 async function assertMutable(row,client,institute){
  if(row.coreLink?.model&&row.coreLink?.id){
   const table={Parent:'parents',Child:'children',Driver:'drivers',Student:'students'}[row.coreLink.model];
   if(table&&(await client.query(`SELECT 1 FROM asan_app.${table} WHERE "_id"=$1 AND "accountSource"='institute' AND "instituteId"=$2`,[String(row.coreLink.id),institute._id])).rowCount)throw fail('Update linked accounts through App enrollment.',409);
  }
  if(row.module==='Routes'&&(await client.query(`SELECT 1 FROM asan_app.active_children WHERE "instituteId"=$1 AND "accountSource"='institute' AND ("assignedRouteId"=$2 OR "assignedRouteName"=$3) LIMIT 1`,[institute._id,row.id,row.data?.['Route name']??''])).rowCount)throw fail('Reassign students before changing this route.',409);
 }
 async function save(user,module,input,{id,expectedUpdatedAt}={}){
  moduleGuard(module);
  if(!input||typeof input!=='object'||Array.isArray(input)||!input.data||typeof input.data!=='object'||Array.isArray(input.data))throw fail('Valid data is required.');
  if(Object.keys(input).some(key=>!editable.has(key)))throw fail('Unsupported record field.');
  return transaction(async client=>{
   const {staff,institute}=await scope(user,client);if(!canWriteModule(staff.role,module))throw fail('This role cannot change this module.',403);
   // Serializes module edits, including route names which live inside JSONB.
   await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[institute._id+':'+module]);
   const previous=id?(await client.query('SELECT * FROM asan_app.institute_records WHERE id=$1 AND module=$2 AND "instituteName"=$3 FOR UPDATE',[id,module,institute.name])).rows[0]:null;
   if(id&&!previous)throw fail('Record not found.',404);
   if(previous){
    if(expectedUpdatedAt!==undefined&&+new Date(expectedUpdatedAt)!==+new Date(previous.updatedAt))throw fail('This record changed. Refresh and try again.',409);
    await assertMutable({...previous,coreLink:previous.coreLink??await resolveInstituteRecordLink(client,institute,module,previous.data)},client,institute);
   }
   // Route creation/driver resolution and enrollment have additional policy.
   // Never let generic cards replace those transactional workflows.
   let routeDriverId;
   if(module==='Routes'){
    const data={...input.data};if(!String(data['Route name']??'').trim())throw fail('Route name is required.');
    const conflict=await client.query(`SELECT 1 FROM asan_app.institute_records WHERE module='Routes' AND "instituteName"=$1 AND data->>'Route name'=$2 AND id<>$3 LIMIT 1`,[institute.name,data['Route name'],previous?.id??'']);
    if(conflict.rowCount)throw fail('Use a unique route name within this Institute.',409);
    if(data['Assigned driver ID']||data['Assigned driver']){
     const byId=Boolean(data['Assigned driver ID']);
     const drivers=(await client.query(`SELECT * FROM asan_app.active_drivers WHERE "instituteId"=$1 AND "accountSource"='institute' AND status='approved' AND ${byId?'"driverId"':'name'}=$2`,[institute._id,byId?data['Assigned driver ID']:data['Assigned driver']])).rows;
     if(drivers.length!==1)throw fail('Select one approved enrolled Institute driver.');
     const driver=drivers[0];routeDriverId=driver.driverId;data['Assigned driver ID']=driver.driverId;data['Assigned driver']=driver.name;
    }
    if(effectivePickupMode(institute,{data})==='door_to_door')Object.assign(data,{Destination:institute.location?.address||institute.name,'Destination coordinates':{lat:institute.location?.lat,lng:institute.location?.lng},'Starting point':'','Starting point coordinates':null});
    input={...input,data,stops:initialRouteStops(institute,data,input.stops??previous?.stops)};
   }
   const coreLink=await resolveInstituteRecordLink(client,institute,module,input.data);
   const doc=new Record({...previous,...input,coreLink,_id:previous?._id??randomBytes(12).toString('hex'),id:previous?.id??randomUUID(),module,instituteName:institute.name,created:previous?.created??new Date().toLocaleDateString('en-IN'),createdAt:previous?.createdAt??new Date(),updatedAt:new Date(Math.max(Date.now(),previous?+new Date(previous.updatedAt)+1:0))});await doc.validate();
   const row=doc.toObject({transform:false});
   const values=[row._id.toString(),row.id,module,institute.name,JSON.stringify(row.data),row.created,row.createdAt,row.updatedAt,row.stops?JSON.stringify(row.stops):null,row.deviated??null,row.deviationAlert??null,module==='Routes'?routeDriverId??null:row.routeDriverId??null,coreLink?JSON.stringify(coreLink):null];
   const result=await client.query(`INSERT INTO asan_app.institute_records ("_id",id,module,"instituteName",data,created,"createdAt","updatedAt",stops,deviated,"deviationAlert","routeDriverId","coreLink") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT ("_id") DO UPDATE SET data=EXCLUDED.data,"updatedAt"=EXCLUDED."updatedAt",stops=EXCLUDED.stops,deviated=EXCLUDED.deviated,"deviationAlert"=EXCLUDED."deviationAlert","routeDriverId"=EXCLUDED."routeDriverId","coreLink"=EXCLUDED."coreLink" RETURNING *`,values);
   const persisted=result.rows[0];
   if(module==='Routes'&&routeDriverId){
    const assigned=!previous||previous.routeDriverId!==routeDriverId;
    const changed=previous&&(!isDeepStrictEqual(previous.data,persisted.data)||!isDeepStrictEqual(previous.stops,persisted.stops));
    if(assigned||changed){
     const eventId=createHash('sha256').update(JSON.stringify([persisted._id,+new Date(persisted.updatedAt)])).digest('hex').slice(0,24);
     await queueCaptainNotice(client,{driverRef:routeDriverId,key:assigned?'CAPTAIN_ROUTE_ASSIGNED':'CAPTAIN_ROUTE_UPDATED',sourceId:eventId,at:persisted.updatedAt,detail:`Route: ${persisted.data['Route name']}. Open My Trips to view your assigned schedule.`});
    }
   }
   return publicRow(persisted);
  });
 }
 async function adminGuard(admin){if(!admin?._id)throw fail('Admin sign-in required.',401);const row=(await database.query('SELECT role,"isActive","sessionVersion" FROM asan_app.admins WHERE "_id"=$1',[String(admin._id)])).rows[0];if(!row||row.isActive===false||!['superadmin','reviewer'].includes(row.role))throw fail('Admin access is restricted.',403);if(admin.sessionVersion!==undefined&&Number(admin.sessionVersion)!==Number(row.sessionVersion))throw fail('Sign in again.',401);}
 async function adminInstitutes(admin){
  await adminGuard(admin);
  return (await database.query(`SELECT i."_id",i.name,i."driverPrefix",i."managedEnrollmentEnabled",i."createdAt",
  (SELECT count(*)::int FROM asan_app.active_drivers d WHERE d."instituteId"=i."_id" AND d."accountSource"='institute') drivers,
  (SELECT count(*)::int FROM asan_app.active_parents p WHERE p."instituteId"=i."_id" AND p."accountSource"='institute') parents,
  (SELECT count(*)::int FROM asan_app.active_children c WHERE c."instituteId"=i."_id" AND c."accountSource"='institute') children
  FROM asan_app.institutes i ORDER BY i.name,i."_id"`)).rows;
 }
 const memberColumns={drivers:'"_id",name,email,phone,"driverId",status,"instituteReference","vehicleNumber","vehicleType","createdAt"',parents:'"_id",name,email,phone,"driverId","instituteReference","createdAt"',children:'"_id",name,"driverId",status,"instituteReference",school,grade,"parentId","assignedRouteName","monthlyTransportFee","createdAt"'};
 async function adminMembers(instituteId,kind,page=1,admin){
  await adminGuard(admin);
  if(!memberColumns[kind]||!/^[a-f0-9]{24}$/i.test(instituteId)||!Number.isInteger(page)||page<1||page>10000)throw fail('Not found.',404);
  const filter=` FROM asan_app.active_${kind} WHERE "instituteId"=$1 AND "accountSource"='institute'`;
  const data=(await database.query('SELECT '+memberColumns[kind]+filter+' ORDER BY name,"_id" LIMIT 25 OFFSET $2',[instituteId,(page-1)*25])).rows;
  for(const row of data)if(row.monthlyTransportFee!=null)row.monthlyTransportFee=Number(row.monthlyTransportFee);
  const total=Number((await database.query('SELECT count(*) AS total'+filter,[instituteId])).rows[0].total);
  return {data,total,page,pages:Math.ceil(total/25)};
 }
 async function sessionUser(id){return (await database.query('SELECT "_id",name,email,role,"instituteName","instituteCode","instituteLocation","sessionVersion" FROM asan_app.institute_users WHERE "_id"=$1',[String(id)])).rows[0]??null;}
 async function invoices(user){const {institute}=await scope(user);return (await database.query(`SELECT "totalAmount",status,"paymentStatus","paidAt","dueDate" FROM asan_app.invoices WHERE "instituteId"=$1 AND "billingSource"='institute_fixed'`,[institute._id])).rows;}
 async function snapshot(user){const {institute}=await scope(user);return (await database.query('SELECT * FROM asan_app.institute_records WHERE "instituteName"=$1',[institute.name])).rows;}
 async function writeSnapshot(user,store,before,path){
  if(!(before instanceof Map))throw fail('A scoped snapshot is required.');
  return transaction(async client=>{
   const {staff,institute}=await scope(user,client);if(!canWritePath(staff.role,path))throw fail('Your role cannot perform this action.',403);
   for(const [module,rows] of Object.entries(store.records))for(const row of rows){
    const original=before.get(row.id);if(original===JSON.stringify(row))continue;
    if(!['Live tracking','Emergency','Notifications'].includes(module))throw fail('Use the dedicated module workflow.',409);
    if(module==='Notifications'&&path!=='/payments/remind')throw fail('Use the notification workflow.',409);
    let saved;
    if(original){
     saved=(await client.query('SELECT * FROM asan_app.institute_records WHERE id=$1 AND module=$2 AND "instituteName"=$3 FOR UPDATE',[row.id,module,institute.name])).rows[0];
     if(!saved||+new Date(saved.updatedAt)!==+new Date(JSON.parse(original).updatedAt))throw fail('This record changed. Refresh and try again.',409);
    }
    await saveEntity(client,'institute_records',{...saved,id:saved?.id??row.id??randomUUID(),module,instituteName:institute.name,created:saved?.created??row.created??new Date().toLocaleDateString('en-IN'),data:row.data,stops:row.stops,deviated:row.deviated,deviationAlert:row.deviationAlert});
   }
  });
 }
 async function adminDriverDocuments(instituteId,driverId,admin){
  await adminGuard(admin);
  if(![instituteId,driverId].every(id=>/^[a-f0-9]{24}$/i.test(id)))throw fail('Driver not found.',404);
  const driver=(await database.query(`SELECT name,address,"vehicleNumber","vehicleType","licenseNumber","licenseFront","licenseBack","rcFront","rcBack",insurance,"idFront","idBack" FROM asan_app.active_drivers WHERE "_id"=$1 AND "instituteId"=$2 AND "accountSource"='institute'`,[driverId,instituteId])).rows[0];if(!driver)throw fail('Driver not found.',404);
  const ids=['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack'].map(field=>String(driver[field]??'').split('/').at(-1)).filter(id=>/^[a-f0-9]{24}$/i.test(id));
  const assets=(await database.query('SELECT * FROM asan_app.instituteenrollmentassets WHERE "instituteId"=$1 AND "_id"=ANY($2::text[]) AND "deletedAt" IS NULL',[instituteId,ids])).rows;
  return {driver,assets};
 }
 async function mapData(user){
  const {institute}=await scope(user);
  const drivers=(await database.query(`SELECT "_id",name,"driverId","vehicleNumber","lastLocation","currentStatus","studentsAssigned" FROM asan_app.active_drivers WHERE "instituteId"=$1 AND "accountSource"='institute' AND status='approved'`,[institute._id])).rows;
  const children=(await database.query(`SELECT "_id",name,location,"dropLocationCoords","pickupLocation","dropoffLocation","driverId" FROM asan_app.active_children WHERE "instituteId"=$1 AND "accountSource"='institute'`,[institute._id])).rows;
  const routes=(await database.query(`SELECT id,data,stops FROM asan_app.institute_records WHERE "instituteName"=$1 AND module='Routes'`,[institute.name])).rows;
  return formatInstituteMapData(institute,drivers,children,routes);
 }
 async function revokeSessions(user){await scope(user);await database.query('UPDATE asan_app.institute_users SET "sessionVersion"=coalesce("sessionVersion",0)+1 WHERE "_id"=$1',[String(user.id??user._id)]);}
 return Object.freeze({list,save,scope,dashboard:createInstituteDashboard(database,scope),adminInstitutes,adminMembers,sessionUser,invoices,snapshot,writeSnapshot,adminDriverDocuments,mapData,revokeSessions,...createInstituteEnrollment(database,{scope,transaction}),deleteRecord:createInstituteDeletion({scope,transaction}).deleteRecord});
}

export function attachInstituteRecords(app,database){const repository=createInstituteRecords(database);app.locals.instituteRecords=repository;return repository;}
