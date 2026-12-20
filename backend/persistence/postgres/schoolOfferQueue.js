import express from 'express';

const limit=50;
const staffRoles=new Set(['superadmin','reviewer']);
const fail=(status,message)=>Object.assign(new Error(message),{status});
const summaries=Object.freeze({initial:'Not yet offered',retry:'Ready for another offer'});

// Read-only queue for individual School requests. No Institute, child,
// contact, route or payment identifiers are projected. Nomination and dispatch
// must recheck eligibility in their own transaction.
export function createSchoolOfferQueue(pool,{sessions}={}){
 if(typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')
  throw TypeError('Explicit SQL sessions and pool required');
 const router=express.Router({strict:true,caseSensitive:true});
 router.get('/',async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  let c;
  try{
   if(Object.keys(req.query).length)throw fail(400,'Unsupported queue filter.');
   const header=req.get('authorization');
   const bearer=typeof header==='string'&&header.length<=8192&&/^Bearer ([A-Za-z0-9_.-]+)$/i.exec(header);
   if(!bearer)throw fail(401,'Admin sign-in required.');
   c=await pool.connect();
   // Sessions verify and lock the caller row. No business row is locked or written.
   await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
   const actor=await sessions.verifyAccess(bearer[1],{kind:'admin'},c);
   if(!/^[a-f0-9]{24}$/.test(actor?._id??'')||!staffRoles.has(actor.role))
    throw fail(403,'An authorized Admin role is required.');
   const {rows}=await c.query(`SELECT dr."_id" AS id,dr."createdAt" AS created_at,
      lower(b.quote->>'vehicleType') AS vehicle,b."startDate" AS requested_start,
      CASE WHEN dr."matchingStatus"='Searching' THEN 'initial' ELSE 'retry' END AS stage
     FROM asan_app.driverrequests dr
     JOIN asan_app.bookings b ON b."_id"=dr."bookingId" AND b."parentId"=dr."parentId"
        AND b."driverRequestId"=dr."_id" AND b."childId"=dr."childId"
     JOIN asan_app.parents p ON p."_id"=dr."parentId"
     LEFT JOIN LATERAL (
       SELECT o.generation,o.accepted_at,st.disposition
       FROM asan_app.school_offer_issuance o
       LEFT JOIN asan_app.school_offer_terminal st
          ON st.request_id=o.request_id AND st.generation=o.generation
       WHERE o.request_id=dr."_id" ORDER BY o.generation DESC LIMIT 1
     ) prior ON true
     WHERE dr."requestType"='new_driver' AND dr.status='Pending'
       AND COALESCE(dr."assignedDriverId",'')='' AND COALESCE(dr."requestedDriverId",'')=''
       AND dr."offerExpiresAt" IS NULL AND dr."currentOfferDriverIds"='[]'::jsonb
       AND b.status='driver_searching' AND b."driverChoice"='new'
       AND COALESCE(b."assignedDriverId",'')='' AND COALESCE(b."requestedDriverId",'')=''
       AND b."paidAt" IS NULL AND COALESCE(b."paymentId",'')='' AND b."couponAppliedAt" IS NULL
       AND p."isActive"=true AND p."deletedAt" IS NULL
       AND p."accountSource"='individual' AND p."instituteId" IS NULL
       AND lower(b.quote->>'vehicleType') IN ('auto','van')
       AND NOT EXISTS (SELECT 1 FROM asan_app.booking_checkout_intents i WHERE i.booking_id=b."_id")
       AND NOT EXISTS (SELECT 1 FROM asan_app.bookingpayments pay WHERE pay."bookingId"=b."_id")
       AND ((dr."matchingStatus"='Searching' AND prior.generation IS NULL)
         OR (dr."matchingStatus"='Exhausted' AND prior.generation<3
             AND prior.accepted_at IS NULL AND prior.disposition IN ('declined','expired')))
     ORDER BY dr."createdAt" DESC NULLS LAST,dr."_id" DESC LIMIT $1`,[limit+1]);
   await c.query('COMMIT');
   return res.json({success:true,data:rows.slice(0,limit).map(x=>({
    requestId:x.id,createdAt:x.created_at,requestedStart:x.requested_start,
    vehicleType:x.vehicle,status:summaries[x.stage]
   })),hasMore:rows.length>limit});
  }catch(e){
   await c?.query('ROLLBACK').catch(()=>{});
   const status=[400,401,403].includes(e?.status)?e.status:503;
   return res.status(status).json({success:false,message:status===503?'School offer queue is not available.':e.message});
  }finally{c?.release();}
 });
 return router;
}
