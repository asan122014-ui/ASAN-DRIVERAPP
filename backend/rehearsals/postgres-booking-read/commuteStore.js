// Fictional PostgreSQL booking workflow. Never import into the live app.
import {CommuteRequestError,submitCommuteRequest} from './neon-flow-rules/commuteRequest.js';
import {listParentCommuteRequests,deletePendingCommuteRequest} from './neon-flow-rules/parentCommuteTracker.js';
const projection="(visible_projection->>'requestType')='commute'";
const err=(status,msg)=>new CommuteRequestError(status,msg);
function decode(row){
  if(!row)return null;
  const {id,parent_id,p}=row;
  return {...p,_id:id,parentId:parent_id,createdAt:new Date(p.createdAt)};
}
export function createCommuteFixture(db,{getRoute,now,createdAt=now}){
 const query=(q,params)=>db.query(q,params);
 const findRequest=async(id,owner)=>decode((await query(
   'SELECT id,parent_id,visible_projection AS p FROM booking_probe.driver_requests WHERE id=$1 AND parent_id=$2 AND '+projection,
   [id,owner])).rows[0]);
 async function persist(record){
   const p={...record,createdAt:createdAt().toISOString()};
   delete p._id; delete p.parentId;
   const inserted=(await query(
    'INSERT INTO booking_probe.driver_requests(id,parent_id,booking_id,visible_projection) VALUES($1,$2,NULL,$3::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id,parent_id,visible_projection AS p',
    [record._id,record.parentId,JSON.stringify(p)])).rows[0];
   if(inserted)return {request:decode(inserted),created:true};
   const repeat=await findRequest(record._id,record.parentId);
   if(!repeat)throw err(409,'The ride request could not be confirmed. Try again.');
   return {request:repeat,created:false};
 }
 const model={
   find(filter){
     let order,columns,limit;
     return {select(s){columns=s;return this;},sort(s){order=s;return this;},limit(n){limit=n;return this;},
       async lean(){
         // Fail closed if the verified production policy ever asks for extra columns or a different scope.
         if(columns!=='_id status createdAt commute.startDate commute.lastDate commute.period commute.vehicleType'||
           order?.createdAt!==-1||order?._id!==-1||limit!==50||filter.requestType!=='commute')throw Error('Unexpected Parent tracker policy shape');
         const q=await query(`
          SELECT id AS "_id",visible_projection->>'status' AS status,visible_projection->>'createdAt' AS "createdAt",
            jsonb_build_object('period',visible_projection->'commute'->>'period','vehicleType',visible_projection->'commute'->>'vehicleType',
              'startDate',visible_projection->'commute'->>'startDate','lastDate',visible_projection->'commute'->>'lastDate') AS commute
          FROM booking_probe.driver_requests
          WHERE parent_id=$1 AND ${projection} AND visible_projection->'commute'->>'mode'=$2
          ORDER BY visible_projection->>'createdAt' DESC, id DESC LIMIT 50`,[filter.parentId,filter['commute.mode']]);
         return q.rows.map(r=>({...r,createdAt:new Date(r.createdAt)}));
       }};
   },
   async deleteOne(filter){
     if(filter.requestType!=='commute'||filter.status!=='Pending'||filter['commute.mode']?.$in?.join(',')!=='office,tuition')
       throw Error('Unexpected cancellation policy shape');
     const q=await query(
       "DELETE FROM booking_probe.driver_requests WHERE id=$1 AND parent_id=$2 AND "+projection+
       " AND visible_projection->>'status'='Pending' AND visible_projection->'commute'->>'mode' IN ('office','tuition') AND visible_projection->>'createdAt'=$3",
       [filter._id,filter.parentId,filter.createdAt.toISOString()]);
     return {deletedCount:q.rowCount??q.affectedRows};
   },
 };
 const findChild=async(id,owner)=>(await query('SELECT id AS "_id" FROM booking_probe.children WHERE id=$1 AND parent_id=$2',[id,owner])).rows[0];
 return {
   submit:(input,parentId)=>submitCommuteRequest(input,parentId,{findChild,findRequest,getRoute,persist,now:now()}),
   tracker:(parentId,mode)=>listParentCommuteRequests(model,parentId,mode),
   cancel:(parentId,id,version)=>deletePendingCommuteRequest(model,parentId,id,version),
   async adminQueue(){
     const q=await query('SELECT id,parent_id,visible_projection AS p FROM booking_probe.driver_requests WHERE '+projection+' ORDER BY id');
     return q.rows.map(decode);
   },
   async assignInFixture({actor,requestId,driverId,driverConfirmed}){
     if(actor!=='fictional-admin')throw err(403,'Use the fictional admin in the test');
     if(driverConfirmed!==true)throw err(400,'Confirm the driver agreed to this ride before matching.');
     const eligible=await query("SELECT driver_id FROM booking_probe.renewal_drivers WHERE driver_id=$1 AND approval='approved' AND account_source<>'institute'",[driverId]);
     if(!eligible.rows.length)throw err(404,'Approved driver not found.');
     const result=await query("UPDATE booking_probe.driver_requests SET visible_projection=visible_projection || jsonb_build_object('status','Assigned','matchingStatus','Accepted','assignedDriverId',$2::text,'assignedAt',$3::text) WHERE id=$1 AND "+projection+" AND visible_projection->>'status'='Pending' RETURNING id,parent_id,visible_projection AS p",
       [requestId,driverId,now().toISOString()]);
     if(!result.rows.length)throw err(409,'This ride request is no longer pending.');
     return decode(result.rows[0]);
   },
 };
}
