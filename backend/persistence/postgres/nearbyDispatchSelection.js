import {activeDispatchAvailabilitySQL,SEARCH_RADIUS_KM} from './captainDispatchAvailability.js';
const validId=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
export async function allAvailableCaptains(c,{requestId,vehicle,route,date}){
 const lat=route?.pickupCoordinates?.lat,lng=route?.pickupCoordinates?.lng;
 if(!validId(requestId)||!['auto','van'].includes(vehicle)||typeof lat!=='number'||!Number.isFinite(lat)||Math.abs(lat)>90||typeof lng!=='number'||!Number.isFinite(lng)||Math.abs(lng)>180||!Number.isFinite(+date))throw TypeError('Verified route required');
 // Haversine distance, with latitude bounds to use the fresh index and
 // stable lock order. All eligible availability rows are locked until the broadcast is committed.
 const {rows}=await c.query(`SELECT d."_id",d."driverId",2*6371*asin(sqrt(least(1,greatest(0,
   power(sin(radians(a.latitude-$3)/2),2)+cos(radians($3))*cos(radians(a.latitude))*power(sin(radians(a.longitude-$4)/2),2))))) AS km
  FROM asan_app.captain_dispatch_availability a JOIN asan_app.drivers d ON d."_id"=a.driver_id
  JOIN asan_app.authsessions s ON s."_id"=a.session_id
  WHERE ${activeDispatchAvailabilitySQL('a','d','s','$5')} AND d."vehicleType"=$2 AND d."driverId"~'^ASAN-[A-Z0-9]{1,40}$'
   AND a.latitude BETWEEN $3-$6/110.0 AND $3+$6/110.0
   AND NOT EXISTS(SELECT 1 FROM asan_app.school_offer_issuance o WHERE o.request_id=$1 AND (o.driver_id=d."_id" OR o.driver_ref=d."driverId"))
   AND 2*6371*asin(sqrt(least(1,greatest(0,power(sin(radians(a.latitude-$3)/2),2)+cos(radians($3))*cos(radians(a.latitude))*power(sin(radians(a.longitude-$4)/2),2))))) <= $6
  ORDER BY d."_id" FOR UPDATE OF a`,[requestId,vehicle,lat,lng,date,SEARCH_RADIUS_KM]);
 return rows;
}
export async function clearStaleCaptainAvailability(pool,date){
 // A lost internet connection, stopped process or revoked login cannot make
 // a Captain discoverable indefinitely. The expired sample is wiped.
 const {rowCount}=await pool.query(`UPDATE asan_app.captain_dispatch_availability a SET on_duty=false,session_id=NULL,lease_hash=NULL,latitude=NULL,longitude=NULL,accuracy_m=NULL,sampled_at=NULL,lease_until=NULL,changed_at=$1
 WHERE a.on_duty AND NOT EXISTS(SELECT 1 FROM asan_app.drivers d JOIN asan_app.authsessions s ON s."_id"=a.session_id WHERE d."_id"=a.driver_id AND ${activeDispatchAvailabilitySQL('a','d','s','$1')})`,[date]);
 return rowCount;
}
