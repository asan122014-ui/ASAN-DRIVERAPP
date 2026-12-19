// Supported summary only; no extrapolated live GPS, alerts or payment totals.
const fail=(message,status)=>Object.assign(new Error(message),{status});
const dateLabel=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',weekday:'long',day:'numeric',month:'long',year:'numeric'});
export function createInstituteDashboard(database, scope, {now=()=>new Date()}={}){
 if(!database?.connect||typeof scope!=='function')throw TypeError('Institute scope is required');
 return async user=>{
  if(!user?.instituteId||!user.id)throw fail('Institute sign-in required.',401);
  const c=await database.connect();
  try{
   await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   // Scope uses the authenticated account, and rechecks active membership.
   // No request parameters can select an institute.
   const {institute,staff}=await scope(user,c,{lock:false});
   if(institute._id!==user.instituteId)throw fail('Institute access unavailable.',403);
   const date=new Date(now());if(!Number.isFinite(+date))throw fail('Dashboard temporarily unavailable.',503);
   const reads=(await c.query(`WITH bounds AS
    (SELECT date_trunc('day',$3::timestamptz AT TIME ZONE 'Asia/Kolkata') AS local),
    scoped_trips AS (SELECT status FROM asan_app.trips CROSS JOIN bounds
     WHERE "instituteId"=$1 AND "startTime" >= (local AT TIME ZONE 'Asia/Kolkata')
      AND "startTime" < ((local+interval '1 day') AT TIME ZONE 'Asia/Kolkata'))
    SELECT
      (SELECT count(*)::int FROM asan_app.institute_records WHERE "instituteName"=$2 AND module='Vehicles') AS vehicles,
      (SELECT count(*)::int FROM asan_app.institute_records WHERE "instituteName"=$2 AND module='Vehicles' AND data->>'Vehicle status' IN ('Active','On trip','Available')) AS active_vehicles,
      (SELECT count(*)::int FROM asan_app.institute_records WHERE "instituteName"=$2 AND module='Vehicles' AND data->>'Vehicle status'='Maintenance') AS maintenance,
      (SELECT count(*)::int FROM asan_app.institute_records WHERE "instituteName"=$2 AND module='Routes') AS routes,
      (SELECT count(*)::int FROM asan_app.active_drivers WHERE "instituteId"=$1 AND "accountSource"='institute' AND "isActive"=true AND status='approved') AS drivers,
      (SELECT count(*)::int FROM asan_app.active_children WHERE "instituteId"=$1 AND "accountSource"='institute' AND "isActive"=true) AS students,
      (SELECT count(*)::int FROM scoped_trips) AS today,
      (SELECT count(*)::int FROM scoped_trips WHERE status='completed') AS completed,
      (SELECT count(*)::int FROM scoped_trips WHERE status='cancelled') AS cancelled`,[institute._id,institute.name,date])).rows[0];
   if(!reads)throw fail('Dashboard temporarily unavailable.',503);
   await c.query('COMMIT');
   return {institute:institute.name,instituteCode:staff.role==='Institute Admin'?institute.code:'',
    instituteLocation:institute.location??null,brand:'Asanrides',dateLabel:dateLabel.format(date),
    kpiCards:{totalVehicles:reads.vehicles,activeVehicles:reads.active_vehicles,vehiclesUnderMaintenance:reads.maintenance,totalDrivers:reads.drivers,studentsUsingTransport:reads.students,activeRoutes:reads.routes,todayTrips:reads.today},
    operationalStatus:{completedTrips:reads.completed,cancelledTrips:reads.cancelled},
    availability:{liveTracking:false,payments:false,attendance:false,alerts:false,tripDetails:false},liveVehicles:[],todayTripsList:[],alerts:[]};
  }catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}
 };
}
