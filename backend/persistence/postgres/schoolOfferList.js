import {schoolRoutePreview} from './schoolOfferRoutePreview.js';
const fail=(status,code)=>Object.assign(new Error(code),{status,code});
// Only the exact driver can view a current finite SQL-issued School offer.
// No endpoint mount, provider calls, or database writes. Route previews are explicitly scoped.
export function createSchoolOfferList(pool,{testOnly,productionEnabled,directSchoolOffers=false,legacyDirectOnly=false,driverAuth,clock=()=>new Date(),includeDetails=false,includeRoutePreview=false}={}){
 if((testOnly===true)===(productionEnabled===true)||productionEnabled===true&&includeDetails||legacyDirectOnly&&(!productionEnabled||!directSchoolOffers)||typeof pool?.connect!=='function'||typeof driverAuth?.authenticate!=='function')throw TypeError('Explicit isolated School offer read configuration required');
 return Object.freeze({async list(token){
  const c=await pool.connect();
  try{
   await c.query('BEGIN');
   const {row:driver}=await driverAuth.authenticate(token,c);
   // The standard signed session verifier uses SHARE row locks.
   // The list itself never mutates rows or enqueues work.
   if(!driver?.driverId||driver.status!=='approved'||driver.accountSource!=='individual'||driver.instituteId||driver.deletedAt||driver.isActive!==true)throw fail(403,'SCHOOL_OFFER_DRIVER_REQUIRED');
   const now=new Date(clock());if(!Number.isFinite(+now))throw TypeError('Invalid offer clock');
   const {rows}=await c.query(`
    SELECT o.request_id AS "requestId", o.booking_id AS "bookingId", o.expires_at AS "expiresAt", o.generation${includeDetails?', b.child, b.route, b.quote, b."startDate"':legacyDirectOnly?', b.route->\'distanceKm\' AS "distanceKm", b.route->\'durationMinutes\' AS "durationMinutes", b.quote->\'distanceCharge\' AS "monthlyRouteAmount", b.quote->>\'vehicleType\' AS "vehicleType", b."startDate"':''}
    ${includeRoutePreview?", b.route->>'pickup' AS \"previewPickup\", b.route->>'dropoff' AS \"previewSchool\", (b.route->'pickupCoordinates' = b.route->'dropoffCoordinates') AS \"previewSameCoordinates\"":''}
    FROM asan_app.school_offer_issuance o
    JOIN asan_app.drivers d ON d."_id"=o.driver_id AND d."driverId"=o.driver_ref
    JOIN asan_app.driverrequests r ON r."_id"=o.request_id AND r."bookingId"=o.booking_id AND r."parentId"=o.parent_id
    JOIN asan_app.bookings b ON b."_id"=o.booking_id AND b."parentId"=o.parent_id AND b."driverRequestId"=o.request_id
    JOIN asan_app.parents p ON p."_id"=o.parent_id
    CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(b."childIds")='array' AND b."childIds"<>'[]'::jsonb THEN b."childIds" ELSE jsonb_build_array(b."childId") END ids) s
    WHERE (NOT $6::boolean OR o.issuer_id IS NULL) AND o.driver_id=$1 AND o.driver_ref=$2 AND d."sessionVersion"=$4 AND o.accepted_at IS NULL AND o.issued_at<=$3 AND o.expires_at>$3
      AND d."isActive" AND d."deletedAt" IS NULL AND d.status='approved' AND d."accountSource"='individual' AND d."instituteId" IS NULL
      AND p."isActive" AND p."deletedAt" IS NULL AND p."accountSource"='individual' AND p."instituteId" IS NULL
      AND ((o.issuer_id IS NOT NULL AND b.status='driver_searching' AND b."driverChoice"='new' AND COALESCE(b."requestedDriverId",'')='' AND r."requestType"='new_driver' AND COALESCE(r."requestedDriverId",'')='')
        OR ($5::boolean AND o.issuer_id IS NULL AND o.generation=1 AND b.status='awaiting_driver' AND b."driverChoice"='existing' AND b."requestedDriverId"=o.driver_ref AND r."requestType"='existing_driver' AND r."requestedDriverId"=o.driver_ref))
      AND COALESCE(b."assignedDriverId",'')='' AND b."paymentId" IS NULL AND b."paidAt" IS NULL AND b."couponAppliedAt" IS NULL AND lower(b.quote->>'vehicleType')=d."vehicleType"
      AND r.status='Pending' AND r."matchingStatus"='Offered' AND r."childId"=b."childId"
      AND r."offerExpiresAt"=o.expires_at AND COALESCE(r."assignedDriverId",'')=''
      AND jsonb_typeof(r."currentOfferDriverIds")='array' AND r."currentOfferDriverIds" ? o.driver_ref
      AND jsonb_typeof(r."offeredDriverIds")='array' AND r."offeredDriverIds" ? o.driver_ref
      AND jsonb_typeof(r."rejectedDriverIds")='array' AND NOT (r."rejectedDriverIds" ? o.driver_ref)
      AND jsonb_typeof(r."delayedDriverIds")='array' AND NOT (r."delayedDriverIds" ? o.driver_ref)
      AND o.booking_scope=jsonb_build_object('childId',b."childId",'childIds',b."childIds",'quote',b.quote,'route',b.route)
      AND jsonb_typeof(b."childIds")='array' AND s.ids ? b."childId" AND jsonb_array_length(s.ids) BETWEEN 1 AND 20
      AND b.quote->'childCount'=to_jsonb(jsonb_array_length(s.ids))
      AND jsonb_array_length(s.ids)=(SELECT count(*) FROM asan_app.children ch WHERE s.ids ? ch."_id" AND ch."parentId"=p."_id"
       AND ch."isActive" AND ch."deletedAt" IS NULL AND ch."accountSource"='individual' AND ch."instituteId" IS NULL
       AND ch."activeBookingId" IS NULL AND COALESCE(ch."driverId",'') IN ('',o.driver_ref))
      AND NOT EXISTS(SELECT 1 FROM asan_app.school_offer_terminal t WHERE t.request_id=o.request_id AND t.generation=o.generation)
      AND NOT EXISTS(SELECT 1 FROM asan_app.booking_checkout_intents i WHERE i.booking_id=b."_id")
      AND NOT EXISTS(SELECT 1 FROM asan_app.bookingpayments bp WHERE bp."bookingId"=b."_id")
    ORDER BY o.expires_at,o.request_id LIMIT 20
   `,[driver._id,driver.driverId,now,Number(driver.sessionVersion),directSchoolOffers,legacyDirectOnly]);
   await c.query('COMMIT');
   if(legacyDirectOnly)return rows.map(r=>{
    const distance=Number(r.distanceKm),duration=Number(r.durationMinutes),amount=Number(r.monthlyRouteAmount);
    const vehicle=String(r.vehicleType??'').toUpperCase();
    if(!Number.isFinite(distance)||distance<=0||!Number.isSafeInteger(duration)||duration<=0||!Number.isFinite(amount)||amount<=0||!['AUTO','VAN'].includes(vehicle))throw fail(409,'DIRECT_OFFER_APP_UPDATE_REQUIRED');
    return {requestId:r.requestId,generation:r.generation,expiresAt:new Date(r.expiresAt).toISOString(),route:{distanceKm:distance,durationMinutes:duration},...(includeRoutePreview?{routePreview:schoolRoutePreview(r.previewPickup,r.previewSchool,r.previewSameCoordinates)}:{}),monthlyRouteAmount:amount,vehicleType:vehicle,...r.startDate&&{startDate:new Date(r.startDate).toISOString()}};
   });
   return rows.map(r=>({requestId:r.requestId,bookingId:r.bookingId,generation:r.generation,expiresAt:new Date(r.expiresAt).toISOString(),rideType:'school',...(includeRoutePreview?{route:schoolRoutePreview(r.previewPickup,r.previewSchool,r.previewSameCoordinates)}:{}),...(includeDetails?{child:r.child,route:r.route,vehicleType:r.quote?.vehicleType,monthlyRouteAmount:r.quote?.distanceCharge,workingDays:r.quote?.workingDays,startDate:r.startDate}:{})}));
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 }});
}
