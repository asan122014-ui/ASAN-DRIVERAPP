const role='asanrides_prod_app';
const tables=Object.freeze({
 notifications:['_id','parent','child','recipientType','title','message','type','priority','read','readAt','createdAt','notificationKey','meta'],
 trips:['_id','tracking_run_id','driverId','parent','child','tripType','status','pickupStatus','pickupTime','dropStatus','dropTime','childName','route','routeDistanceKm','amount','paymentReceived','paymentMethod','paymentReceivedAt','startTime','endTime','duration','createdAt','updatedAt','instituteId','instituteRouteName'],
 children:['_id','parentId','name','status','school','grade','instituteId','accountSource','deletedAt'],
 parents:['_id','name','instituteId','accountSource'],
 drivers:['driverId','instituteId','name','vehicleNumber','vehicleType'],
});
export async function assertParentFeedReadAcl(pool){
 const target=(await pool.query('SELECT current_database()=$1 AND current_user=$2 AS target',['asanrides_prod',role])).rows[0];
 if(target?.target!==true)throw Object.assign(new Error('Parent feed role check failed'),{code:'SQL_PARENT_FEED_TARGET_INVALID'});
 const checks=Object.entries(tables).flatMap(([table,columns])=>columns.map(column=>({table,column})));
 const result=await pool.query('SELECT NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS r("table" text,"column" text) WHERE NOT COALESCE(has_column_privilege(current_user,to_regclass(format(' + "'asan_app.%I'" + ',r."table")),r."column",' + "'SELECT'" + '),false)) AS ready',[JSON.stringify(checks)]);
 if(result.rows[0]?.ready!==true)throw Object.assign(new Error('Parent feed read grants missing'),{code:'SQL_PARENT_FEED_READ_GRANTS_REQUIRED'});
 return true;
}