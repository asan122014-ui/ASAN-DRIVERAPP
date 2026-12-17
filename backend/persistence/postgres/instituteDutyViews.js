import express from 'express';
import {buildStopPickupPlan} from '../../institute/appPickupPlan.js';
import {effectivePickupMode,stopTime,normalizeStops} from '../../institute/pickupPolicy.js';
import {coordinates} from '../../institute/enrollmentPolicy.js';
import {invoiceMoneyRupees} from './billingInvoices.js';

const fail=(message,status=400,code)=>Object.assign(new Error(message),{status,code});
const ownId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
const bearer=req=>{const match=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')??'');if(!match||match[1].length>8192)throw fail('Sign in again.',401);return match[1];};
const commonFields=['_id','name','grade','school','driverId','parentId','pickupLocation','dropoffLocation','pickupTime','eveningPickup','status','instituteReference','assignedRouteName','assignedRouteId','pickupMode','pickupStopId','pickupStopName'];
const ordered=(input,stops)=>{if(input!=null&&(!Array.isArray(input)||input.length>500||input.some(id=>typeof id!=='string')))throw fail('Saved pickup order needs review.',409);const known=new Map(stops.map(stop=>[stop.id,stop]));return [...new Set([...(input??[]),...stops.map(stop=>stop.id)])].filter(id=>known.has(id)).map((id,index)=>({...known.get(id),order:index+1}));};
function homePlan(institution,route,children,parents){
 const stops=parents.map(parent=>{const students=children.filter(child=>child.parentId===parent._id);if(!students.length)return null;const [lng,lat]=parent.homeLocation?.coordinates??[];return {id:'home-'+parent._id,parentName:parent.name,parentPhone:parent.phone,address:parent.address,coordinates:coordinates({lat,lng},'Parent home'),students:students.map(child=>({id:child._id,name:child.name})),pickupTime:stopTime(route.homePickupTimes?.[parent._id]||students[0].pickupTime),dropTime:stopTime(route.homeDropTimes?.[parent._id]||students[0].eveningPickup)};}).filter(Boolean);
 const pickupStops=ordered(route.homePickupOrder,stops),dropStops=ordered(route.homeDropOrder?.length?route.homeDropOrder:pickupStops.map(stop=>stop.id).reverse(),stops);
 return {routeId:route.id,routeName:route.data['Route name'],revision:Number(route.assignmentRevision??0),pickupMode:'door_to_door',campus:institution.location,pickupStops,dropStops};
}
function childView(child,kind){const result=Object.fromEntries(commonFields.map(key=>[key,child[key]??'']));if(kind==='driver'){result.location=child.location?coordinates(child.location,'Student pickup'):null;result.dropLocationCoords=child.dropLocationCoords?coordinates(child.dropLocationCoords,'Student drop-off'):null;}else{try{result.monthlyTransportFee=child.monthlyTransportFee==null?null:invoiceMoneyRupees(child.monthlyTransportFee);}catch{result.monthlyTransportFee=null;result.monthlyFeeNeedsReview=true;}}return result;}
const noAccess=(reason='tracking_verification_unavailable')=>({paymentConfirmed:false,tripStarted:false,canTrack:false,reason,tripId:null,runId:null});
function safeTracking(input){
 if(!input||typeof input!=='object')return noAccess();
 const reasons=new Set(['assignment_pending','assignment_review','payment_required','trip_not_started','live','tracking_verification_unavailable','trip_review']);
 const reason=reasons.has(input.reason)?input.reason:'tracking_verification_unavailable',tripId=ownId(input.tripId)?input.tripId:null,runId=ownId(input.runId)?input.runId:null;
 const canTrack=input.canTrack===true&&input.paymentConfirmed===true&&input.tripStarted===true&&reason==='live'&&tripId!==null&&runId!==null;
 return {paymentConfirmed:input.paymentConfirmed===true,tripStarted:input.tripStarted===true,canTrack,reason:canTrack?'live':reason==='live'?'tracking_verification_unavailable':reason,tripId:canTrack?tripId:null,runId:canTrack?runId:null};
}

/** Read-only opt-in Institute app views. No precise driver GPS or cached egress. */
export function createPostgresInstituteDutyViews(pool,{sessions,trackingAccess,clock=()=>new Date()}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('An owned PostgreSQL pool and SQL session service are required');
 if(trackingAccess!==undefined&&typeof trackingAccess!=='function')throw TypeError('Tracking access must be an explicit SQL-only function');
 const router=express.Router();
 async function transaction(task){const c=await pool.connect();try{await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');const value=await task(c);await c.query('COMMIT');return value;}catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}}
 async function dashboard(token,kind){return transaction(async client=>{
  const actor=await sessions.verifyAccess(token,{kind},client);
  if(actor.accountSource!=='institute')return {managed:false};
  if(!ownId(actor.instituteId)||(kind==='driver'&&(!actor.driverId||actor.status!=='approved')))throw fail('Institute transport access is unavailable.',403);
  const institution=(await client.query('SELECT "_id",name,"pickupMode",location FROM asan_app.institutes WHERE "_id"=$1 AND name=$2',[actor.instituteId,actor.instituteName])).rows[0];if(!institution)throw fail('Current Institute membership is unavailable.',403);
  const cap=kind==='parent'?50:500,columns=[...commonFields,'accountSource','instituteId','instituteName',...(kind==='parent'?['monthlyTransportFee']:['location','dropLocationCoords'])];
  const children=(await client.query(`SELECT ${columns.map(key=>'"'+key+'"').join(',')} FROM asan_app.children WHERE "instituteId"=$1 AND "accountSource"='institute' AND "isActive"=true AND "deletedAt" IS NULL AND ${kind==='parent'?'"parentId"':'"driverId"'}=$2 ORDER BY name,"_id" LIMIT $3`,[institution._id,kind==='parent'?actor.id:actor.driverId,cap+1])).rows;
  if(children.length>cap)throw fail('Assignment roster needs pagination before it can be displayed.',503,'INSTITUTE_DUTY_ROSTER_HOLD');
  const routeIds=[...new Set(children.map(child=>child.assignedRouteId).filter(value=>typeof value==='string'&&value.length>0&&value.length<=100))];
  const routes=(await client.query(`SELECT id,"instituteName",jsonb_build_object('Route name',data->>'Route name','Pickup mode',data->>'Pickup mode','Assigned driver ID',data->>'Assigned driver ID') AS data,"routeDriverId","assignmentRevision",stops,"homePickupOrder","homeDropOrder","homePickupTimes","homeDropTimes" FROM asan_app.institute_records WHERE module='Routes' AND "instituteName"=$1 AND id=ANY($2::text[])`,[institution.name,routeIds])).rows;
  const driverIds=[...new Set(children.map(child=>child.driverId).filter(Boolean))];
  const drivers=(await client.query(`SELECT "_id",name,phone,"driverId","vehicleNumber","vehicleType" FROM asan_app.drivers WHERE "instituteId"=$1 AND "accountSource"='institute' AND "isActive"=true AND "deletedAt" IS NULL AND status='approved' AND "driverId"=ANY($2::text[]) ORDER BY "driverId"`,[institution._id,driverIds])).rows;
  const parentIds=[...new Set(children.map(child=>child.parentId))];
  const parents=kind==='driver'?(await client.query(`SELECT "_id",name,phone FROM asan_app.parents WHERE "instituteId"=$1 AND "accountSource"='institute' AND "isActive"=true AND "deletedAt" IS NULL AND "_id"=ANY($2::text[]) ORDER BY "_id"`,[institution._id,parentIds])).rows:[];
  const byRoute=new Map(routes.map(route=>[route.id,route])),byDriver=new Map(drivers.map(driver=>[driver.driverId,driver])),byParent=new Map(parents.map(parent=>[parent._id,parent]));
  const proofs=new Map();
  for(const child of children){
   const route=byRoute.get(child.assignedRouteId),driver=byDriver.get(child.driverId),assignedDriver=route?.routeDriverId;
   let reason;
   if(!child.driverId||(!child.assignedRouteId&&!child.assignedRouteName))reason='assignment_pending';
   else if(!child.assignedRouteId)reason='assignment_review';
   else if(child.instituteName!==institution.name||!route||route.assignmentRevision==null||!Number.isSafeInteger(Number(route.assignmentRevision))||Number(route.assignmentRevision)<0||!driver||assignedDriver!==child.driverId||!route.data?.['Route name']||(child.assignedRouteName&&child.assignedRouteName!==route.data['Route name'])||(route.routeDriverId&&route.data?.['Assigned driver ID']&&route.routeDriverId!==route.data['Assigned driver ID'])||(kind==='driver'&&!byParent.has(child.parentId)))reason='assignment_review';
   else {
    try{const override=route.data['Pickup mode'];if((!override||override==='inherit')&&!['door_to_door','route_stops'].includes(institution.pickupMode))throw Error('Unknown pickup policy');const mode=effectivePickupMode(institution,route);if(child.pickupMode!==mode)throw Error('Stale pickup policy');if(mode==='route_stops'){if(!child.pickupStopId||!Array.isArray(route.stops))throw Error('Unproved stop');const saved=route.stops.filter(stop=>stop.id===child.pickupStopId);if(saved.length!==1)throw Error('Unproved stop');normalizeStops(saved);}}
    catch{reason='assignment_review';}
   }
   proofs.set(child._id,reason?{reason}:{route,driver});
  }
  if(kind==='parent'){
   const proved=children.filter(child=>!proofs.get(child._id).reason),raw=trackingAccess?await trackingAccess({client,actor,children:proved,now:new Date(clock())}):new Map();
   if(!(raw instanceof Map))throw fail('Tracking verification is unavailable.',503);
   const visibleDrivers=[...new Set(proved.map(child=>child.driverId))].map(driverId=>byDriver.get(driverId)).map(({_id,name,phone,driverId,vehicleNumber,vehicleType})=>({_id,name,phone,driverId,vehicleNumber,vehicleType}));
   return {managed:true,instituteName:institution.name,driverId:actor.driverId??'',children:children.map(child=>({...childView(child,kind),trackingAccess:proofs.get(child._id).reason?noAccess(proofs.get(child._id).reason):safeTracking(raw.get(child._id))})),drivers:visibleDrivers,parents:[],homeRoutes:[],stopRoutes:[]};
  }
  const proved=children.filter(child=>!proofs.get(child._id).reason),allowedParentIds=new Set(proved.map(child=>child.parentId)),homeChildren=proved.filter(child=>child.pickupMode==='door_to_door');
  const homes=homeChildren.length?(await client.query(`SELECT "_id",name,phone,address,"homeLocation" FROM asan_app.parents WHERE "instituteId"=$1 AND "accountSource"='institute' AND "isActive"=true AND "deletedAt" IS NULL AND "_id"=ANY($2::text[]) ORDER BY "_id"`,[institution._id,[...new Set(homeChildren.map(child=>child.parentId))]])).rows:[];
  const homeRoutes=[],stopRoutes=[],planHolds=[];
  for(const routeId of [...new Set(proved.map(child=>child.assignedRouteId))]){
   const route=byRoute.get(routeId),assigned=proved.filter(child=>child.assignedRouteId===route.id),mode=effectivePickupMode(institution,route);
   try{
    const campus={...coordinates(institution.location,'Institute campus'),address:typeof institution.location.address==='string'?institution.location.address.slice(0,1000):''},planInstitution={...institution,location:campus};
    if(mode==='door_to_door')homeRoutes.push(homePlan(planInstitution,route,assigned,homes.filter(parent=>assigned.some(child=>child.parentId===parent._id))));
    else {const stopIds=new Set(assigned.map(child=>child.pickupStopId)),minimalRoute={...route,stops:route.stops.filter(stop=>stopIds.has(stop.id))};stopRoutes.push(buildStopPickupPlan(planInstitution,minimalRoute,assigned));}
   }catch{planHolds.push({routeId,reason:'saved_plan_review'});}
  }
  return {managed:true,instituteName:institution.name,driverId:actor.driverId,children:proved.map(child=>childView(child,kind)),drivers:[],parents:parents.filter(parent=>allowedParentIds.has(parent._id)),homeRoutes,stopRoutes,assignmentHolds:children.length-proved.length,planHolds};
 });}
 const handle=kind=>async(req,res)=>{try{res.set('Cache-Control','no-store');res.json(await dashboard(bearer(req),kind));}catch(error){const status=Number.isInteger(error.status)?error.status:503;res.status(status).json({success:false,...(error.code?{code:error.code}:{}),message:status===503?'Unable to load Institute transport. Please retry.':error.message});}};
 router.get('/parent',handle('parent'));router.get('/driver',handle('driver'));
 router.use((_req,res)=>res.status(501).json({success:false,code:'INSTITUTE_DUTY_ROUTE_HOLD',message:'This Institute app action is not available in PostgreSQL.'}));
 return Object.freeze({router,parentDashboard:token=>dashboard(token,'parent'),driverDashboard:token=>dashboard(token,'driver')});
}
