// Scratch write-path proof. The live backend must not import this module.
import { randomBytes } from 'node:crypto';

const ID = /^[a-f0-9]{24}$/;
const active = ['quoted','awaiting_driver','driver_searching','driver_accepted','awaiting_payment','active'];
const fail = (message,status=409) => Object.assign(new Error(message),{status});
const toBooking = "body || jsonb_build_object('_id',id,'parentId',parent_id,'status',status,'childId',child_id,'driverRequestId',request_id,'paymentId',payment_id)";

export function createPostgresRenewal({
  transaction, renewalDetails, overlappingBookingChildren, serviceHasEnded,
  makeId=()=>randomBytes(12).toString('hex'), now=()=>new Date(),
}) {
  if ([transaction,renewalDetails,overlappingBookingChildren,serviceHasEnded].some(f=>typeof f!=='function')) {
    throw new TypeError('Use a scratch SQL transaction and the existing pure renewal rules');
  }
  return async function renew(parentId,sourceId) {
    if (!ID.test(parentId)) throw fail('Sign-in required',401);
    if (!ID.test(sourceId)) throw fail('Invalid booking ID.',400);
    return transaction(async db=>{
      const q=(sql,values=[])=>db.query(sql,values);
      // The lock row survives successful renewals but no payment operation is performed.
      await q('INSERT INTO booking_probe.renewal_parent_locks(parent_id) VALUES ($1) ON CONFLICT DO NOTHING',[parentId]);
      await q('SELECT parent_id FROM booking_probe.renewal_parent_locks WHERE parent_id=$1 FOR UPDATE',[parentId]);

      const source=(await q('SELECT '+toBooking+' AS booking FROM booking_probe.bookings WHERE parent_id=$1 AND id=$2 FOR UPDATE',[parentId,sourceId])).rows[0]?.booking;
      if (!source) throw fail('Previous booking not found.',404);
      const prior=(await q('SELECT '+toBooking+' AS booking FROM booking_probe.bookings WHERE parent_id=$1 AND renewed_from_id=$2',[parentId,sourceId])).rows[0]?.booking;
      if (prior) {
        if (prior.status==='cancelled') throw fail('This renewal was cancelled. Please book a new ride.');
        return prior;
      }
      const at=now();
      const when=at.toISOString();
      const details=renewalDetails(source,at);
      const driver=(await q("SELECT driver_id FROM booking_probe.renewal_drivers WHERE driver_id=$1 AND approval='approved' AND account_source<>'institute'",[source.assignedDriverId])).rows[0];
      if (!driver) throw fail('Your previous driver is no longer available. Please book a new ride.');
      const current=(await q('SELECT '+toBooking+' AS booking FROM booking_probe.bookings WHERE parent_id=$1 AND id<>$2 AND status=ANY($3::text[])',[parentId,sourceId,active])).rows
        .map(row=>row.booking).filter(item=>!serviceHasEnded(item,at));
      if (overlappingBookingChildren(details.children,current).length) {
        throw fail('These children already have a booking in progress. Open that booking to continue.');
      }

      await q("UPDATE booking_probe.bookings SET body=body || jsonb_build_object('renewalDecision','continue','renewalDecidedAt',$3::text,'updatedAt',$3::text) WHERE parent_id=$1 AND id=$2",[parentId,sourceId,when]);
      const childIds=[];
      for (const c of details.children) {
        const child=(await q([
          'SELECT id FROM booking_probe.children WHERE parent_id=$1',
          "AND visible_projection->>'name'=$2 AND visible_projection->>'school'=$3",
          "AND renewal_profile->'age'=$4::jsonb AND renewal_profile->>'accountSource' IS DISTINCT FROM 'institute'",
          'ORDER BY id LIMIT 1',
        ].join(' '),[parentId,c.name,c.school,JSON.stringify(c.age)])).rows[0];
        const route=details.route;
        const childProfile={...c,pickupTime:route.pickupTime,eveningPickup:route.schoolPickupTime,
          pickupLocation:route.pickup,dropoffLocation:route.dropoff,location:route.pickupCoordinates,
          dropLocationCoords:route.dropoffCoordinates,routeDistance:route.distanceKm,
          estimatedDuration:route.durationMinutes||0,accountSource:'individual'};
        const nameAndSchool={ name:c.name, school:c.school, grade:c.grade };
        const id=child?.id||makeId();
        if(child)await q('UPDATE booking_probe.children SET visible_projection=$3::jsonb, renewal_profile=renewal_profile || $4::jsonb WHERE parent_id=$1 AND id=$2',
          [parentId,id,JSON.stringify(nameAndSchool),JSON.stringify(childProfile)]);
        else await q('INSERT INTO booking_probe.children(id,parent_id,visible_projection,renewal_profile) VALUES ($1,$2,$3::jsonb,$4::jsonb)',
          [id,parentId,JSON.stringify(nameAndSchool),JSON.stringify(childProfile)]);
        childIds.push(id);
      }
      const id=makeId(), requestId=makeId();
      const booking={
        ...details,
        children:details.children.map(child=>({...child,_id:makeId()})),
        _id:id,parentId,renewedFromBookingId:sourceId,childId:childIds[0],childIds,
        driverChoice:'existing',requestedDriverId:driver.driver_id,assignedDriverId:driver.driver_id,
        status:'awaiting_payment',paymentId:null,driverRequestId:requestId,
        startDate:when,createdAt:when,updatedAt:when,
        couponCode:'',couponAppliedAt:null,waivedAmount:0,paidAt:null,
        serviceStartsAt:null,serviceEndsAt:null,renewalEffectiveAt:null,renewalQuote:null,
        renewalDecision:'undecided',renewalDecidedAt:null,serviceReminderAt:null,__v:0,
      };
      await q([
        'INSERT INTO booking_probe.bookings(id,parent_id,created_at,status,child_id,request_id,payment_id,body,renewed_from_id)',
        "VALUES ($1,$2,$3,'awaiting_payment',$4,$5,NULL,$6::jsonb,$7)",
      ].join(' '),[id,parentId,when,childIds[0],requestId,JSON.stringify(booking),sourceId]);
      const request={status:'Assigned',matchingStatus:'Accepted',assignedDriverId:driver.driver_id,rejectionReason:'',offerExpiresAt:null};
      await q('INSERT INTO booking_probe.driver_requests(id,parent_id,booking_id,visible_projection) VALUES ($1,$2,$3,$4::jsonb)',
        [requestId,parentId,id,JSON.stringify(request)]);
      return booking;
    });
  };
}

export function createRenewalTestHandler(renew) {
  return async (req,res)=>{
    try {
      const booking=await renew(String(req.parent?._id??''),String(req.params.id??''));
      return res.json({success:true,data:{booking},message:'Your previous ride details are ready for payment.'});
    } catch (error) {
      return res.status(error.status||500).json({
        success:false,message:error.status?error.message:'Unable to continue this ride. Please retry.',
      });
    }
  };
}
