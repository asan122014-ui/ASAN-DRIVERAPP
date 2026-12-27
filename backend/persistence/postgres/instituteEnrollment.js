import {captainPushPreview} from '../../runtime/postgres/captainPushMessages.js';
import {createHash,randomUUID} from 'node:crypto';
import {normalizeBatch,enrollmentError,documentFields,coordinates} from '../../institute/enrollmentPolicy.js';
import {effectivePickupMode,selectedStop,normalizeStops,stopTime,pickupModes} from '../../institute/pickupPolicy.js';
import {fixedMonthlyAmount,instituteBillingMonth} from '../../institute/fixedFees.js';
import {saveEntity} from './entities.js';

const text=value=>String(value??'');
const normalized=value=>text(value).normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
const member=(row,institute)=>row.accountSource==='institute'&&text(row.instituteId)===text(institute._id);
const membership=institute=>({accountSource:'institute',instituteId:institute._id,instituteName:institute.name});
export function createInstituteEnrollment(database,{scope,transaction}){
 async function enabled(user,client=database){
  const {staff,institute}=await scope(user,client);
  if(staff.role!=='Institute Admin')throw enrollmentError('Only the Institute Admin can enroll app users.',403);
  if(!institute.managedEnrollmentEnabled||!institute.driverPrefix)throw enrollmentError('ASAN Admin must enable Institute enrollment and assign an Institute driver prefix first.',403);
  coordinates(institute.location,'Institute location');return institute;
 }
 async function activeTrip(client,childId){
  return (await client.query(`SELECT 1 FROM asan_app.trips WHERE status='in_transit' AND (child=$1 OR students @> $2::jsonb) LIMIT 1`,[text(childId),JSON.stringify([text(childId)])])).rowCount>0;
 }
 async function operational(client,module,account,data,institute){
  const old=(await client.query(`SELECT * FROM asan_app.institute_records WHERE module=$1 AND "instituteName"=$2 AND "coreLink"->>'id'=$3 FOR UPDATE`,[module,institute.name,text(account._id)])).rows;
  if(old.length>1)throw enrollmentError('Duplicate linked cards require review.',409);
  let row=old[0];
  if(!row&&['Drivers','Parents'].includes(module)){
   const legacy=(await client.query(`SELECT * FROM asan_app.institute_records WHERE module=$1 AND "instituteName"=$2 AND "coreLink" IS NULL AND data->>'Email'=$3 FOR UPDATE`,[module,institute.name,account.email])).rows;
   if(legacy.length===1)row=legacy[0];
  }
  return saveEntity(client,'institute_records',{...row,id:row?.id??randomUUID(),module,instituteName:institute.name,created:row?.created??new Date().toISOString().slice(0,10),data:{...row?.data,...data},coreLink:{model:{Drivers:'Driver',Parents:'Parent',Students:'Child'}[module],id:text(account._id)}});
 }
 async function notice(client,account,kind,title,message,child,notificationKey='INSTITUTE_ASSIGNMENT'){
  const notification=await saveEntity(client,'notifications',{...(kind==='driver'?{driver:account.driverId}:{parent:account._id}),recipientType:kind,child,title,message,type:'general',notificationKey,meta:{instituteId:text(account.instituteId)}});
  const tokens=[...new Set((account.fcmTokens??[]).filter(Boolean))];
  if(tokens.length)await saveEntity(client,'pushdeliveries',{recipientType:kind,tokens,notification:kind==='driver'?{title:captainPushPreview(notificationKey).title,body:captainPushPreview(notificationKey).body}:{title,body:message},data:{type:'general',notificationId:text(notification._id),notificationKey}});
 }
 async function feeInvoice(client,child){
  if(!child.driverId||!child.assignedRouteName||child.monthlyTransportFee==null)return null;
  const amount=fixedMonthlyAmount(child.monthlyTransportFee),month=instituteBillingMonth();
  const old=(await client.query('SELECT * FROM asan_app.invoices WHERE "childId"=$1 AND month=$2 FOR UPDATE',[text(child._id),month])).rows[0];
  if(old){if(old.billingSource!=='institute_fixed')throw enrollmentError('A different invoice exists for this month.',409);return old;}
  const [year,n]=month.split('-').map(Number);
  return saveEntity(client,'invoices',{billingSource:'institute_fixed',instituteId:child.instituteId,instituteName:child.instituteName,routeName:child.assignedRouteName,parentId:child.parentId,childId:child._id,driverId:child.driverId,invoiceNumber:`ASAN-INS-${month.replace('-','')}-${text(child._id).toUpperCase()}`,month,generatedAt:new Date(),dueDate:new Date(Date.UTC(year,n,0,18,29,59)),ratePerKm:0,baseAmount:amount,totalAmount:amount,platformCommission:0,status:'Pending',paymentStatus:'Pending',remarks:`Fixed monthly Institute transport fee — ${child.assignedRouteName}`});
 }
 async function enrollChild(client,row,institute){
  const parent=(await client.query(`SELECT * FROM asan_app.active_parents WHERE email=$1 AND "instituteId"=$2 AND "accountSource"='institute' FOR UPDATE`,[row.parentEmail,institute._id])).rows[0];
  if(!parent||parent.isActive===false)throw enrollmentError('Parent must have an active account in this Institute.');
  const point=parent.homeLocation?.coordinates;const pickup=coordinates(point?.length===2?{lng:point[0],lat:point[1]}:null,'Parent home location');
  let driver=row.driverEmail?(await client.query(`SELECT * FROM asan_app.active_drivers WHERE email=$1 AND "instituteId"=$2 AND "accountSource"='institute' AND status='approved'`,[row.driverEmail,institute._id])).rows[0]:null;
  if(row.driverEmail&&!driver)throw enrollmentError('The selected driver is not active in this Institute.');
  const siblings=(await client.query(`SELECT * FROM asan_app.active_children WHERE "parentId"=$1 AND "instituteId"=$2 AND "accountSource"='institute' FOR UPDATE`,[parent._id,institute._id])).rows;
  let previous;
  if(row.reference)previous=(await client.query('SELECT * FROM asan_app.active_children WHERE "instituteId"=$1 AND "instituteReference"=$2 FOR UPDATE',[institute._id,row.reference])).rows[0];
  else{const matches=siblings.filter(item=>normalized(item.name)===normalized(row.name));if(matches.length>1)throw enrollmentError('Multiple students match this name.',409);previous=matches[0];row.reference=previous?.instituteReference??'STU-'+createHash('sha256').update(`${institute._id}:${parent._id}:${normalized(row.name)}`).digest('hex').slice(0,20).toUpperCase();}
  if(previous&&(!member(previous,institute)||text(previous.parentId)!==text(parent._id)))throw enrollmentError('This student belongs to another family.',409);
  if(previous&&await activeTrip(client,previous._id))throw enrollmentError('A ride is in progress. Update the assignment after it ends.',409);
  const routeName=row.assignedRoute||previous?.assignedRouteName;
  if(previous?.assignedRouteName&&!row.driverEmail&&!row.assignedRoute&&previous.driverId)driver=(await client.query(`SELECT * FROM asan_app.active_drivers WHERE "driverId"=$1 AND "instituteId"=$2 AND "accountSource"='institute' AND status='approved'`,[previous.driverId,institute._id])).rows[0];
  const route=routeName?(await client.query(`SELECT * FROM asan_app.institute_records WHERE module='Routes' AND "instituteName"=$1 AND data->>'Route name'=$2 FOR UPDATE`,[institute.name,routeName])).rows[0]:null;
  if(routeName&&!route)throw enrollmentError('Choose a current route from this Institute.');
  if(route&&driver&&(route.data['Assigned driver ID']?route.data['Assigned driver ID']!==driver.driverId:route.data['Assigned driver']!==driver.name))throw enrollmentError('Use the driver assigned to this route.');
  const mode=row.assignedRoute?effectivePickupMode(institute,route):previous?.pickupMode??effectivePickupMode(institute,route);
  let stop=null,pickupAddress=parent.address,pickupPoint=pickup,pickupTime=row.pickupTime;
  if(mode==='route_stops'&&route){stop=selectedStop(route,row.assignedRoute?row.pickupStopId:previous?.pickupStopId);pickupAddress=`${stop.name} — ${stop.address}`;pickupPoint=stop.coordinates;pickupTime=stop.expectedTime;}
  else if(['route_stops','unassigned'].includes(mode)){if(driver)throw enrollmentError('Assign a route and pickup stop before assigning a driver.');pickupAddress='Pickup point not assigned';pickupPoint={lat:null,lng:null};}
  if(row.monthlyFee!==undefined&&(!route||!driver))throw enrollmentError('Assign a route and its driver before setting the monthly fee.');
  const oldDriver=previous?.driverId;
  const child=await saveEntity(client,'children',{...previous,...membership(institute),instituteReference:row.reference,parentId:parent._id,name:row.name,school:institute.name,grade:row.grade,pickupLocation:pickupAddress,location:pickupPoint,dropoffLocation:institute.location.address,dropLocationCoords:{lat:institute.location.lat,lng:institute.location.lng},pickupTime,eveningPickup:row.dropoffTime,driverId:driver?.driverId??'',assignedRouteName:routeName??'',assignedRouteId:route?.id??'',pickupMode:!route&&mode!=='door_to_door'?'unassigned':mode,pickupStopId:stop?.id??'',pickupStopName:stop?.name??'',assignedVehicleNumber:row.assignedVehicle||previous?.assignedVehicleNumber||'',...(row.monthlyFee!==undefined?{monthlyTransportFee:fixedMonthlyAmount(row.monthlyFee)}:{})});
  if(route)await client.query('UPDATE asan_app.institute_records SET "assignmentRevision"=coalesce("assignmentRevision",0)+1,"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=$1',[route._id]);
  const invoice=await feeInvoice(client,child);
  for(const driverId of new Set([oldDriver,driver?.driverId].filter(Boolean)))await client.query(`UPDATE asan_app.active_drivers SET "studentsAssigned"=(SELECT count(*) FROM asan_app.active_children WHERE "driverId"=$1),"updatedAt"=CURRENT_TIMESTAMP WHERE "driverId"=$1 AND "instituteId"=$2`,[driverId,institute._id]);
  const current=(await client.query(`SELECT name,"driverId" FROM asan_app.active_children WHERE "parentId"=$1 AND "instituteId"=$2 AND "accountSource"='institute' ORDER BY "_id"`,[parent._id,institute._id])).rows;
  const ids=[...new Set(current.map(item=>item.driverId).filter(Boolean))];await saveEntity(client,'parents',{...parent,driverIds:ids,driverId:ids[0]??null});
  await client.query(`UPDATE asan_app.institute_records SET data=jsonb_set(data,'{Student}',$1::jsonb),"updatedAt"=CURRENT_TIMESTAMP WHERE module='Parents' AND "instituteName"=$2 AND "coreLink"->>'id'=$3`,[JSON.stringify(current.map(item=>item.name).join(', ')),institute.name,parent._id]);
  await operational(client,'Students',child,{'Student name':child.name,Class:child.grade,'Student ID':row.reference,'Admission number':row.reference,'Parent name':parent.name,'Parent phone':parent.phone,'Parent email':parent.email,'Pickup point':pickupAddress,'Pickup point coordinates':pickupPoint,'Drop point':institute.location.address,'Driver assigned':driver?.name??'','ASAN ID':driver?.driverId??'','Assigned route':routeName??'','Assigned vehicle':child.assignedVehicleNumber,'Monthly fee':child.monthlyTransportFee,'Pickup mode':child.pickupMode,'Pickup stop':child.pickupStopName,'Pickup stop ID':child.pickupStopId,'Pickup time':pickupTime,'Dropoff time':row.dropoffTime,'Transportation status':'Active'},institute);
  const changed=!previous||previous.driverId!==child.driverId||previous.pickupStopId!==child.pickupStopId||previous.pickupMode!==child.pickupMode||(previous.monthlyTransportFee??null)!==(child.monthlyTransportFee??null)||previous.assignedRouteName!==child.assignedRouteName||previous.pickupTime!==child.pickupTime||previous.eveningPickup!==child.eveningPickup;
  await client.query(`UPDATE asan_app.institute_records SET data=data||$1::jsonb WHERE module='Students' AND "instituteName"=$2 AND "coreLink"->>'id'=$3`,[JSON.stringify({'School return time':row.dropoffTime,'Transport fee':child.monthlyTransportFee==null?'':`₹${Number(child.monthlyTransportFee).toLocaleString('en-IN')} / month`,'Payment status':invoice?.status??'Not billed'}),institute.name,text(child._id)]);
  if(changed){
   const event=child.assignedRouteName&&!previous?.assignedRouteName?'ROUTE_CREATED':oldDriver&&child.driverId&&oldDriver!==child.driverId?'DRIVER_CHANGED':!oldDriver&&child.driverId?'DRIVER_ASSIGNED':previous?.assignedRouteName!==child.assignedRouteName||previous?.pickupTime!==child.pickupTime||previous?.eveningPickup!==child.eveningPickup||previous?.pickupStopId!==child.pickupStopId?'ROUTE_UPDATED':'INSTITUTE_ASSIGNMENT';
   const title={ROUTE_CREATED:'Route Created',DRIVER_CHANGED:'Driver Changed',DRIVER_ASSIGNED:'Driver Assigned',ROUTE_UPDATED:'Route Updated',INSTITUTE_ASSIGNMENT:'Transport Assignment Updated'}[event];
   const message=`${institute.name} updated ${child.name}'s transport assignment.${child.assignedRouteName?' Route: '+child.assignedRouteName+'.':''}${driver?' Driver: '+driver.name+' ('+driver.driverId+').':''}${child.pickupTime?' Pickup from home: '+child.pickupTime+'.':''}${child.eveningPickup?' School pickup: '+child.eveningPickup+'.':''}`;
   await notice(client,{...parent,instituteId:institute._id},'parent',title,message,child._id,event);
   if(driver&&oldDriver!==child.driverId){
    await notice(client,driver,'driver','Customer Added',`A new customer has been added to your route. Route: ${child.assignedRouteName||'Assigned route'}. Open My Trips for pickup details.`,child._id,'CAPTAIN_CUSTOMER_ADDED');
   }else if(driver&&previous&&(previous.pickupTime!==child.pickupTime||previous.eveningPickup!==child.eveningPickup)){
    await notice(client,driver,'driver','Duty Schedule Updated',`Your route timings have changed. Pickup: ${child.pickupTime||'View in app'}; return: ${child.eveningPickup||'View in app'}. Review My Trips.`,child._id,'CAPTAIN_DUTY_SCHEDULE_UPDATED');
   }else if(driver&&previous&&(previous.assignedRouteName!==child.assignedRouteName||previous.pickupStopId!==child.pickupStopId||previous.pickupMode!==child.pickupMode)){
    await notice(client,driver,'driver','Route Updated',`Your assigned route has changed. Route: ${child.assignedRouteName||'Assigned route'}. Review My Trips.`,child._id,'CAPTAIN_ROUTE_UPDATED');
   }
   if(oldDriver&&oldDriver!==driver?.driverId){const old=(await client.query('SELECT * FROM asan_app.active_drivers WHERE "driverId"=$1 AND "instituteId"=$2 AND "accountSource"=\'institute\' AND status=\'approved\'',[oldDriver,institute._id])).rows[0];if(old)await notice(client,old,'driver','Customer Removed','A customer is no longer assigned to your route. Review your updated schedule.',null,'CAPTAIN_CUSTOMER_REMOVED');}
  }
  return {kind:'child',name:child.name,id:text(child._id),driverId:driver?.driverId??'',invoiceId:invoice?text(invoice._id):undefined};
 }
 async function enrollAccount(client,row,institute,verifyDocuments){
  const table=row.kind==='driver'?'drivers':'parents';
  const existing=(await client.query(`SELECT * FROM asan_app.active_${table} WHERE email=$1 OR phone=$2 ORDER BY "_id" FOR UPDATE`,[row.email,row.phone])).rows;
  if(existing.length>1||existing[0]&&(!member(existing[0],institute)||existing[0].email!==row.email||existing[0].phone!==row.phone))throw enrollmentError('This contact is already registered to another account.',409);
  const previous=existing[0];let data={...previous,...membership(institute),name:row.name,email:row.email,phone:row.phone,address:row.address};
  if(row.kind==='parent'){
   if(previous?.isActive===false)throw enrollmentError('This account is disabled. Ask ASAN Admin to review it.',409);
   data.homeLocation={type:'Point',coordinates:[row.home.lng,row.home.lat]};
  }else{
   if(previous&&previous.status!=='approved')throw enrollmentError('This driver is suspended or under review.',409);
   if(typeof verifyDocuments!=='function')throw enrollmentError('Private driver document verification is temporarily unavailable.',503);
   if(await verifyDocuments({client,tenantId:text(institute._id),documents:row.documents})!==true)
    throw enrollmentError('A document is missing or belongs to another Institute.');
   for(const field of documentFields)data[field]='/api/institute/enrollment/documents/'+row.documents[field];
   Object.assign(data,{vehicleNumber:row.vehicleNumber,vehicleType:row.vehicleType.toLowerCase(),licenseNumber:row.licenseNumber});
   if(!previous){const next=(await client.query('UPDATE asan_app.institutes SET "driverSequence"=coalesce("driverSequence",0)+1 WHERE "_id"=$1 RETURNING "driverSequence"',[institute._id])).rows[0];data.driverId=`${institute.driverPrefix}-DRV-${String(next.driverSequence).padStart(4,'0')}`;data.status='approved';data.approvedAt=new Date();}
  }
  const account=await saveEntity(client,table,data);
  if(row.kind==='parent'){
   const children=(await client.query(`SELECT * FROM asan_app.active_children WHERE "parentId"=$1 AND "instituteId"=$2 AND "accountSource"='institute' AND "pickupMode" NOT IN ('route_stops','unassigned') FOR UPDATE`,[text(account._id),institute._id])).rows;
   for(const child of children){if(child.pickupLocation===row.address&&child.location?.lat===row.home.lat&&child.location?.lng===row.home.lng)continue;if(await activeTrip(client,child._id))throw enrollmentError('A student has a ride in progress.',409);await saveEntity(client,'children',{...child,pickupLocation:row.address,location:row.home});await client.query(`UPDATE asan_app.institute_records SET data=data||$1::jsonb,"updatedAt"=CURRENT_TIMESTAMP WHERE module='Students' AND "instituteName"=$2 AND "coreLink"->>'id'=$3`,[JSON.stringify({'Pickup point':row.address,'Pickup point coordinates':row.home}),institute.name,child._id]);}
  }
  await operational(client,row.kind==='driver'?'Drivers':'Parents',account,row.kind==='driver'?{'Driver name':row.name,Address:row.address,'Phone number':row.phone,Email:row.email,'ASAN ID':account.driverId,Status:'Active','App approval status':account.status,'Driving license':row.licenseNumber}:{'Parent name':row.name,Phone:row.phone,Email:row.email,'Pickup point':row.address,'Pickup point coordinates':row.home},institute);
  if(!previous)await notice(client,account,row.kind,'Welcome to Institute transport',`${institute.name} registered your transport account. Sign in with your registered email and verification code.`);
  return {kind:row.kind,name:account.name,id:text(account._id),driverId:account.driverId};
 }
 async function enrollBatch(user,input,{preview=false,verifyDocuments}={}){
  const rows=normalizeBatch(input);
  try{return await transaction(async client=>{
   const institute=await enabled(user,client);await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[text(institute._id)+':enrollment']);
   const result=[];for(const row of [...rows].sort((a,b)=>Number(a.kind==='child')-Number(b.kind==='child')))result.push(await (row.kind==='child'?enrollChild(client,row,institute):enrollAccount(client,row,institute,verifyDocuments)));
   if(preview)throw Object.assign(new Error('Preview rollback'),{previewResult:result});return result;
  });}catch(error){if(error.previewResult)return error.previewResult;if(error.code==='23505')throw enrollmentError('A duplicate account or reference was found. Refresh and preview again.',409);throw error;}
 }
 async function saveAsset(user,input){return transaction(async client=>{const institute=await enabled(user,client);return saveEntity(client,'instituteenrollmentassets',{...input,instituteId:institute._id,uploadedBy:text(user.id??user._id)});});}
 async function asset(user,assetId){
  const {staff,institute}=await scope(user);if(!['Institute Admin','Transport Manager'].includes(staff.role))throw enrollmentError('Document access is restricted.',403);
  if(!/^[a-f0-9]{24}$/i.test(assetId))throw enrollmentError('Document not found.',404);
  const result=(await database.query('SELECT * FROM asan_app.instituteenrollmentassets WHERE "_id"=$1 AND "instituteId"=$2 AND "deletedAt" IS NULL',[assetId,institute._id])).rows[0];
  if(!result)throw enrollmentError('Document not found.',404);return result;
 }
 async function routeFamilies(user,routeId){
  const {institute}=await scope(user);
  const route=(await database.query(`SELECT * FROM asan_app.institute_records WHERE id=$1 AND module='Routes' AND "instituteName"=$2`,[routeId,institute.name])).rows[0];
  if(!route)throw enrollmentError('Route not found.',404);
  const drivers=(await database.query(`SELECT * FROM asan_app.active_drivers WHERE "instituteId"=$1 AND "accountSource"='institute' AND status='approved' AND "driverId"=$2`,[institute._id,route.routeDriverId??route.data?.['Assigned driver ID']??''])).rows;
  if(drivers.length!==1)throw enrollmentError('Assign one enrolled driver to this route first.');
  const driver=drivers[0];
  const parents=(await database.query(`SELECT "_id",name,email,"driverId","driverIds" FROM asan_app.active_parents WHERE "instituteId"=$1 AND "accountSource"='institute' AND "isActive" IS DISTINCT FROM false ORDER BY name,"_id"`,[institute._id])).rows;
  const children=(await database.query(`SELECT c.*,r.id AS "studentRecordId" FROM asan_app.active_children c JOIN asan_app.institute_records r ON r."coreLink"->>'id'=c."_id" AND r."coreLink"->>'model'='Child' AND r.module='Students' AND r."instituteName"=$2 WHERE c."instituteId"=$1 AND c."accountSource"='institute' ORDER BY c.name,c."_id"`,[institute._id,institute.name])).rows;
  return {driverId:driver.driverId,families:parents.map(parent=>{const siblings=children.filter(child=>text(child.parentId)===text(parent._id));const suggested=parent.driverId===driver.driverId||(parent.driverIds??[]).includes(driver.driverId)||siblings.some(child=>child.driverId===driver.driverId);return {id:parent._id,name:parent.name,email:parent.email,suggested,children:siblings.map(child=>({studentId:child.studentRecordId,name:child.name,assignedRoute:child.assignedRouteName??'',monthlyFee:child.monthlyTransportFee==null?'':Number(child.monthlyTransportFee),pickupStopId:child.assignedRouteId===route.id?child.pickupStopId??'':'',selected:suggested||child.assignedRouteId===route.id||child.assignedRouteName===route.data['Route name']}))};})};
 }
 async function assignRouteFamilies(user,routeId,items){
  const institute=await enabled(user);
  if(!Array.isArray(items)||!items.length||items.length>100||items.some(item=>!item||typeof item.studentId!=='string')||new Set(items.map(item=>item.studentId)).size!==items.length)throw enrollmentError('Select between 1 and 100 unique students.');
  const route=(await database.query(`SELECT * FROM asan_app.institute_records WHERE id=$1 AND module='Routes' AND "instituteName"=$2`,[routeId,institute.name])).rows[0];if(!route)throw enrollmentError('Route not found.',404);
  const driver=(await database.query(`SELECT email FROM asan_app.active_drivers WHERE "driverId"=$1 AND "instituteId"=$2 AND "accountSource"='institute' AND status='approved'`,[route.routeDriverId??route.data?.['Assigned driver ID']??'',institute._id])).rows[0];if(!driver)throw enrollmentError('Assign an enrolled driver first.');
  const children=(await database.query(`SELECT c.*,r.id AS "studentRecordId",p.email AS "parentEmail" FROM asan_app.active_children c JOIN asan_app.institute_records r ON r."coreLink"->>'id'=c."_id" AND r."coreLink"->>'model'='Child' AND r.module='Students' AND r."instituteName"=$2 JOIN asan_app.active_parents p ON p."_id"=c."parentId" AND p."instituteId"=c."instituteId" AND p."accountSource"='institute' WHERE c."instituteId"=$1 AND c."accountSource"='institute' AND r.id=ANY($3::text[])`,[institute._id,institute.name,items.map(item=>item.studentId)])).rows;
  const rows=items.map(item=>{const child=children.find(child=>child.studentRecordId===item.studentId);if(!child)throw enrollmentError('A selected student does not belong to this Institute.');return {kind:'child',reference:child.instituteReference,name:child.name,grade:child.grade,parentEmail:child.parentEmail,driverEmail:driver.email,assignedRoute:route.data['Route name'],assignedVehicle:route.data['Assigned vehicle']??'',monthlyFee:fixedMonthlyAmount(item.monthlyFee),pickupStopId:item.pickupStopId??'',pickupTime:child.pickupTime,dropoffTime:child.eveningPickup};});
  await enrollBatch(user,rows);return {count:rows.length};
 }
 async function saveRouteStops(user,routeId,input,pickupMode){
  const stops=normalizeStops(input);if(pickupMode!==undefined)effectivePickupMode({},{data:{'Pickup mode':pickupMode}});
  return transaction(async client=>{
   const {staff,institute}=await scope(user,client);if(!['Institute Admin','Transport Manager'].includes(staff.role))throw enrollmentError('Only transport staff can manage route stops.',403);
   await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[text(institute._id)+':enrollment']);
   const route=(await client.query(`SELECT * FROM asan_app.institute_records WHERE id=$1 AND module='Routes' AND "instituteName"=$2 FOR UPDATE`,[routeId,institute.name])).rows[0];if(!route)throw enrollmentError('Route not found.',404);
   const children=(await client.query(`SELECT * FROM asan_app.active_children WHERE "instituteId"=$1 AND "accountSource"='institute' AND "assignedRouteId"=$2 AND "pickupMode"='route_stops' FOR UPDATE`,[institute._id,routeId])).rows;
   for(const child of children){
    const stop=stops.find(stop=>stop.id===child.pickupStopId);if(!stop)throw enrollmentError('Reassign students before removing an assigned pickup point.',409);
    const address=`${stop.name} — ${stop.address}`;if(child.location?.lat===stop.coordinates.lat&&child.location?.lng===stop.coordinates.lng&&child.pickupStopName===stop.name&&child.pickupTime===stop.expectedTime&&child.pickupLocation===address)continue;
    if(await activeTrip(client,child._id))throw enrollmentError('A ride is in progress. Change pickup points after it ends.',409);
    await saveEntity(client,'children',{...child,location:stop.coordinates,pickupLocation:address,pickupStopName:stop.name,pickupTime:stop.expectedTime});
    await client.query(`UPDATE asan_app.institute_records SET data=data||$1::jsonb,"updatedAt"=CURRENT_TIMESTAMP WHERE module='Students' AND "instituteName"=$2 AND "coreLink"->>'id'=$3`,[JSON.stringify({'Pickup point':address,'Pickup point coordinates':stop.coordinates,'Pickup stop':stop.name,'Pickup time':stop.expectedTime}),institute.name,child._id]);
    const parent=(await client.query('SELECT * FROM asan_app.active_parents WHERE "_id"=$1 AND "instituteId"=$2',[child.parentId,institute._id])).rows[0];
    const driver=(await client.query('SELECT * FROM asan_app.active_drivers WHERE "driverId"=$1 AND "instituteId"=$2',[child.driverId,institute._id])).rows[0];
    const message=`${child.name}'s pickup point is ${address}, at ${stop.expectedTime}. Open the app for the updated map location.`;
    if(parent)await notice(client,parent,'parent','Pickup point updated',message,child._id);if(driver)await notice(client,driver,'driver','Route Updated','An assigned pickup point has changed. Open My Trips for the updated route and schedule.',child._id,'CAPTAIN_ROUTE_UPDATED');
   }
   return saveEntity(client,'institute_records',{...route,stops,data:{...route.data,...(pickupMode!==undefined?{'Pickup mode':pickupMode}:{}),'Pickup stops':stops.map(stop=>stop.name).join(', ')},assignmentRevision:Number(route.assignmentRevision??0)+1});
  });
 }
 async function routeScope(user,routeId,client){const context=await scope(user,client);const route=(await client.query(`SELECT * FROM asan_app.institute_records WHERE id=$1 AND module='Routes' AND "instituteName"=$2`,[routeId,context.institute.name])).rows[0];if(!route)throw enrollmentError('Route not found.',404);return {...context,route};}
 async function homePlan(client,institute,route){
  const children=(await client.query(`SELECT * FROM asan_app.active_children WHERE "instituteId"=$1 AND "accountSource"='institute' AND "pickupMode"='door_to_door' AND ("assignedRouteId"=$2 OR (coalesce("assignedRouteId",'')='' AND "assignedRouteName"=$3)) ORDER BY name,"_id"`,[institute._id,route.id,route.data['Route name']])).rows;
  const parents=(await client.query(`SELECT * FROM asan_app.active_parents WHERE "instituteId"=$1 AND "accountSource"='institute' AND "_id"=ANY($2::text[]) ORDER BY "_id"`,[institute._id,[...new Set(children.map(child=>child.parentId))]])).rows;
  const stops=parents.map(parent=>{const students=children.filter(child=>child.parentId===parent._id);const [lng,lat]=parent.homeLocation?.coordinates??[];return {id:'home-'+parent._id,parentName:parent.name,parentPhone:parent.phone,address:parent.address,coordinates:coordinates({lat,lng},'Parent home'),students:students.map(child=>({id:child._id,name:child.name})),pickupTime:stopTime(route.homePickupTimes?.[parent._id]||students[0].pickupTime),dropTime:stopTime(route.homeDropTimes?.[parent._id]||students[0].eveningPickup)};});
  const ordered=ids=>[...new Set([...(ids??[]),...stops.map(stop=>stop.id)])].map(id=>stops.find(stop=>stop.id===id)).filter(Boolean).map((stop,index)=>({...stop,order:index+1}));
  const pickupStops=ordered(route.homePickupOrder);const dropStops=ordered(route.homeDropOrder?.length?route.homeDropOrder:pickupStops.map(stop=>stop.id).reverse());
  return {routeId:route.id,routeName:route.data['Route name'],revision:Number(route.assignmentRevision??0),campus:institute.location,pickupStops,dropStops};
 }
 async function homePickupPlan(user,routeId){const {institute,route}=await routeScope(user,routeId,database);return homePlan(database,institute,route);}
 async function saveHomePickupPlan(user,routeId,input){
  return transaction(async client=>{
   const {staff,institute}=await scope(user,client);if(!['Institute Admin','Transport Manager'].includes(staff.role))throw enrollmentError('Only transport management can arrange home pickups.',403);
   await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[text(institute._id)+':enrollment']);
   const {route}=await routeScope(user,routeId,client);
   if(effectivePickupMode(institute,{data:{'Pickup mode':input.pickupMode??route.data['Pickup mode']}})!=='door_to_door')throw enrollmentError('Home pickup ordering is available for door-to-door routes.');
   const plan=await homePlan(client,institute,route),ids=plan.pickupStops.map(stop=>stop.id);
   for(const order of [input.pickupOrder,input.dropOrder])if(!Array.isArray(order)||order.length!==ids.length||new Set(order).size!==ids.length||order.some(id=>!ids.includes(id)))throw enrollmentError('Route assignments changed. Include each home exactly once.');
   if(input.revision!==undefined&&Number(input.revision)!==plan.revision)throw enrollmentError('The route changed. Reload before saving.',409);
   const pickupTimes={},dropTimes={};
   for(const stop of plan.pickupStops){
    const parentId=stop.id.slice(5);pickupTimes[parentId]=stopTime(input.times?.[stop.id]?.pickupTime||stop.pickupTime);dropTimes[parentId]=stopTime(input.times?.[stop.id]?.dropTime||stop.dropTime);
    for(const child of stop.students)if(await activeTrip(client,child.id))throw enrollmentError('Finish the ride before changing its pickup sequence.',409);
    const children=stop.students.map(child=>child.id);
    await client.query('UPDATE asan_app.active_children SET "pickupTime"=$1,"eveningPickup"=$2,"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=ANY($3::text[]) AND "instituteId"=$4',[pickupTimes[parentId],dropTimes[parentId],children,institute._id]);
    await client.query(`UPDATE asan_app.institute_records SET data=data||$1::jsonb,"updatedAt"=CURRENT_TIMESTAMP WHERE module='Students' AND "instituteName"=$2 AND "coreLink"->>'id'=ANY($3::text[])`,[JSON.stringify({'Pickup time':pickupTimes[parentId],'School return time':dropTimes[parentId]}),institute.name,children]);
   }
   const first=plan.pickupStops.find(stop=>stop.id===input.pickupOrder[0]);
   const saved=await saveEntity(client,'institute_records',{...route,homePickupOrder:input.pickupOrder,homeDropOrder:input.dropOrder,homePickupTimes:pickupTimes,homeDropTimes:dropTimes,assignmentRevision:plan.revision+1,data:{...route.data,...(input.pickupMode!==undefined?{'Pickup mode':input.pickupMode}:{}),Destination:institute.location.address||institute.name,'Destination coordinates':{lat:institute.location.lat,lng:institute.location.lng},'Starting point':first?.address??'','Starting point coordinates':first?.coordinates??null}});
   const drivers=(await client.query(`SELECT DISTINCT d.* FROM asan_app.active_drivers d JOIN asan_app.active_children c ON c."driverId"=d."driverId" AND c."instituteId"=d."instituteId" WHERE d."instituteId"=$1 AND c."assignedRouteId"=$2`,[institute._id,routeId])).rows;
   const timesChanged=plan.pickupStops.some(stop=>pickupTimes[stop.id.slice(5)]!==stop.pickupTime||dropTimes[stop.id.slice(5)]!==stop.dropTime);
   const sequenceChanged=JSON.stringify(input.pickupOrder)!==JSON.stringify(plan.pickupStops.map(stop=>stop.id))||JSON.stringify(input.dropOrder)!==JSON.stringify(plan.dropStops.map(stop=>stop.id));
   if(timesChanged||sequenceChanged)for(const driver of drivers.filter(d=>d.accountSource==='institute'&&d.status==='approved')){
    const key=timesChanged?'CAPTAIN_DUTY_SCHEDULE_UPDATED':'CAPTAIN_ROUTE_UPDATED',preview=captainPushPreview(key);
    await notice(client,driver,'driver',preview.title,`${route.data['Route name']}: management updated your pickup and return schedule. Open My Trips for details.`,null,key);
   }
   return homePlan(client,institute,saved);
  });
 }
 async function transportPolicy(user,pickupMode){
  const {staff,institute}=await scope(user);if(pickupMode===undefined)return {pickupMode:institute.pickupMode??'door_to_door'};
  if(staff.role!=='Institute Admin')throw enrollmentError('Only the Institute Admin can change pickup settings.',403);
  if(!pickupModes.includes(pickupMode))throw enrollmentError('Choose a valid pickup mode.');
  await database.query('UPDATE asan_app.institutes SET "pickupMode"=$1,"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=$2',[pickupMode,institute._id]);return {pickupMode,message:'Default saved for new assignments. Existing students keep their pickup until reassigned.'};
 }
 return {enrollBatch,enrollmentInstitute:enabled,saveAsset,asset,routeFamilies,assignRouteFamilies,saveRouteStops,homePickupPlan,saveHomePickupPlan,transportPolicy};
}
