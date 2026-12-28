const id=value=>typeof value==='string'&&/^[a-f0-9]{24}$/.test(value);
const ref=value=>typeof value==='string'&&/^[A-Z0-9][A-Z0-9-]{2,49}$/.test(value);
const dispositions=new Set(['declined','expired']);

// Latest issued generation, not the latest terminal alone: an older decline
// must never label or authorize cancellation of a newly issued offer.
export async function readParentSchoolOfferOutcomes(db,parentId,bookingIds){
 if(!id(parentId)||!Array.isArray(bookingIds)||bookingIds.length>100||bookingIds.some(value=>!id(value)))throw TypeError('Invalid owned booking scope');
 if(!bookingIds.length)return new Map();
 const {rows}=await db.query(`SELECT DISTINCT ON (o.request_id)
   o.request_id,o.booking_id,o.driver_ref,o.generation,t.disposition
  FROM asan_app.school_offer_issuance o
  LEFT JOIN asan_app.school_offer_terminal t ON t.request_id=o.request_id AND t.generation=o.generation
  WHERE o.parent_id=$1 AND o.booking_id=ANY($2::text[])
  ORDER BY o.request_id,o.generation DESC`,[parentId,bookingIds]);
 return new Map(rows.filter(row=>id(row.request_id)&&bookingIds.includes(row.booking_id)&&ref(row.driver_ref)&&Number.isSafeInteger(row.generation)&&row.generation>0&&dispositions.has(row.disposition))
  .map(row=>[row.request_id,{bookingId:row.booking_id,driverRef:row.driver_ref,generation:row.generation,disposition:row.disposition}]));
}

export function parentClosedSchoolOffer(booking,request,outcomes){
 if(!booking||!request||request._id!==booking.driverRequestId||request.bookingId!==booking._id)return null;
 const outcome=outcomes.get(request._id);
 if(!outcome||outcome.bookingId!==booking._id)return null;
 // Cancelled history retains the verified Captain reference for retry prefill.
 // Never present an active or accepted booking as a closed offer.
 if(booking.status!=='cancelled'&&(!['awaiting_driver','driver_searching'].includes(booking.status)||request.status!=='Pending'||request.matchingStatus!=='Exhausted'||booking.assignedDriverId||booking.paymentId||booking.paidAt||booking.couponAppliedAt))return null;
 return {driverRef:outcome.driverRef,generation:outcome.generation,disposition:outcome.disposition};
}

export function validClosedOfferExpectation(value){
 return Boolean(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===2&&Number.isSafeInteger(value.generation)&&value.generation>0&&dispositions.has(value.disposition));
}

export function matchesClosedOfferExpectation(booking,request,outcomes,expected){
 if(!validClosedOfferExpectation(expected)||!['awaiting_driver','driver_searching'].includes(booking?.status))return false;
 const actual=parentClosedSchoolOffer(booking,request,outcomes);
 return Boolean(actual&&actual.generation===expected.generation&&actual.disposition===expected.disposition);
}
