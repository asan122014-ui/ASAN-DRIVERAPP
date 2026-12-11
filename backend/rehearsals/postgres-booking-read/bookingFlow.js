import assert from 'node:assert/strict';
import {createHmac,randomBytes} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {createPostgresRenewal} from './renewalWrite.js';
import {createPostgresBookingReader} from './bookingRead.js';
import {quoteForDistance} from './neon-flow-rules/bookingPricing.js';
import {overlappingBookingChildren} from './neon-flow-rules/bookingChildOverlap.js';
import {serviceHasEnded} from './neon-flow-rules/bookingServiceLifecycle.js';
import {renewalDetails} from './neon-flow-rules/bookingRenewalPolicy.js';
import {confirmedRazorpayPayment,monthlyAmount,monthEnd,verifyCheckoutSignature} from './neon-flow-rules/paymentRules.js';

const id=()=>randomBytes(12).toString('hex');
const KID={name:'Fictional QA Student',age:11,school:'Example QA School',grade:'6'};
const ROUTE={pickup:'QA Home',dropoff:'QA School',pickupTime:'07:50',schoolPickupTime:'16:00',
  pickupCoordinates:{lat:10,lng:20},dropoffCoordinates:{lat:10.01,lng:20.01},distanceKm:2.5,durationMinutes:9};
const tables=['bookings','children','driver_requests','payments','renewal_drivers','renewal_parent_locks'];
const date='2026-11-11T05:30:00.000Z';
const roleError=()=>Object.assign(new Error('QA Parent account required'),{status:401});
const demoAccounts=new Set(['507f1f77bcf86cd799439011','507f1f77bcf86cd799439022']);

export async function rehearsalRowCount(db){
  const counts=await db.query('SELECT ('+tables.map(t=>'(SELECT count(*) FROM booking_probe.'+t+')').join('+')+')::int AS rows');
  return counts.rows[0].rows;
}

export async function runBookingFlow({db,parentId,beforeRenew=()=>{}}){
  if(!demoAccounts.has(parentId)) throw roleError();
  const start=performance.now(), checks=[];
  const check= (label,fn)=>{fn();checks.push(label);};
  const childId=id(),bookingId=id(),requestId=id(),driverId='QA-'+id();
  const quote=quoteForDistance(ROUTE.distanceKm,'AUTO',1,22);
  const list=createPostgresBookingReader(db);
  const fixtureBooking={_id:bookingId,parentId,childId,childIds:[childId],child:KID,children:[KID],
    route:ROUTE,quote,renewalDecision:'undecided',createdAt:date,updatedAt:date};
  const paymentSecret=randomBytes(32).toString('hex');
  const lockedParent='507f1f77bcf86cd7994390ff';

  check('Quote uses the same monthly calculation as School booking',()=>{
    assert.ok(quote.totalMonthly>0);
    assert.equal(monthlyAmount(fixtureBooking),quote.totalMonthly);
  });
  await db.query('INSERT INTO booking_probe.renewal_drivers VALUES ($1,\'approved\',\'individual\')',[driverId]);
  await db.query('INSERT INTO booking_probe.children(id,parent_id,visible_projection,renewal_profile) VALUES($1,$2,$3::jsonb,$4::jsonb)',
    [childId,parentId,JSON.stringify({name:KID.name,school:KID.school,grade:KID.grade}),JSON.stringify({age:KID.age,accountSource:'individual'})]);
  await db.query("INSERT INTO booking_probe.bookings(id,parent_id,created_at,status,child_id,request_id,body) VALUES($1,$2,$3,'driver_searching',$4,$5,$6::jsonb)",
    [bookingId,parentId,date,childId,requestId,JSON.stringify(fixtureBooking)]);
  await db.query("INSERT INTO booking_probe.driver_requests(id,parent_id,booking_id,visible_projection) VALUES($1,$2,$3,'{\"status\":\"Pending\",\"matchingStatus\":\"Searching\"}')",
    [requestId,parentId,bookingId]);
  const givenRequest=(await list(parentId)).find(row=>row._id===bookingId);
  check('New booking is visible as a pending driver search',()=>{
    assert.equal(givenRequest.status,'driver_searching');
    assert.equal(givenRequest.driverRequestId.status,'Pending');
    assert.equal(givenRequest.paymentId,null);
  });
  const hidden=await list(lockedParent);
  check('Other parents cannot see the booking in their history',()=>assert.equal(hidden.length,0));

  await db.query("UPDATE booking_probe.driver_requests SET visible_projection=jsonb_build_object('status','Assigned','matchingStatus','Accepted','assignedDriverId',$3::text) WHERE parent_id=$1 AND id=$2",
    [parentId,requestId,driverId]);
  await db.query("UPDATE booking_probe.bookings SET status='awaiting_payment',body=body || jsonb_build_object('assignedDriverId',$3::text) WHERE parent_id=$1 AND id=$2",
    [parentId,bookingId,driverId]);

  const liveView=(await list(parentId)).find(row=>row._id===bookingId);
  check('Driver acceptance opens checkout without recording a payment',()=>{
    assert.equal(liveView.status,'awaiting_payment');
    assert.equal(liveView.driverRequestId.assignedDriverId,driverId);
    assert.equal(liveView.paymentId,null);
  });

  async function checkout(bookingId, timestamp, initial) {
    const row=(await db.query('SELECT status,body FROM booking_probe.bookings WHERE parent_id=$1 AND id=$2 FOR UPDATE',[parentId,bookingId])).rows[0];
    assert.equal(row.status,'awaiting_payment');
    const rupees=monthlyAmount(row.body), minor=Math.round(rupees*100);
    const orderId='order_qa_'+id(), captureId='pay_qa_'+id();
    const expected={orderId,amount:rupees};
    const order={id:orderId,status:'paid',currency:'INR',amount:minor};
    const captured={id:captureId,order_id:orderId,status:'captured',currency:'INR',amount:minor};
    const sign=(orderKey,paymentKey)=>createHmac('sha256',paymentSecret).update(orderKey+'|'+paymentKey).digest('hex');
    const signature=sign(orderId,captureId);
    function accepted(serviceOrder,attempt,providedSignature){
      return verifyCheckoutSignature(orderId,captureId,providedSignature,paymentSecret)
        && confirmedRazorpayPayment(serviceOrder,[attempt],expected)?.id===captureId;
    }
    if(initial) {
      const paymentsBefore=(await db.query('SELECT count(*)::int AS n FROM booking_probe.payments')).rows[0].n;
      assert.equal(accepted({...order,status:'attempted'},{...captured,status:'failed'},signature),false);
      assert.equal(accepted(order,{...captured,currency:'USD'},signature),false);
      assert.equal(accepted(order,{...captured,amount:minor+1},signature),false);
      assert.equal(accepted(order,captured,'0'.repeat(64)),false);
      const current=(await db.query('SELECT status FROM booking_probe.bookings WHERE id=$1',[bookingId])).rows[0].status;
      const paymentsAfter=(await db.query('SELECT count(*)::int AS n FROM booking_probe.payments')).rows[0].n;
      check('Declined, wrong-value and unverified simulator payments do not activate the booking',()=>{
        assert.equal(current,'awaiting_payment');
        assert.equal(paymentsAfter,paymentsBefore);
      });
    }
    assert.equal(accepted(order,captured,signature),true);
    const paymentId=id(), due=monthEnd(timestamp).toISOString();
    await db.query('INSERT INTO booking_probe.payments VALUES ($1,$2,$3,$4,$5::jsonb)',[paymentId,parentId,bookingId,rupees,
      JSON.stringify({currency:'INR',status:'PAID',paymentId:captureId,provider:'qa-simulator',paidAt:timestamp})]);
    const activated=await db.query("UPDATE booking_probe.bookings SET status='active',payment_id=$3, body=body || jsonb_build_object('paidAt',$4::text,'serviceStartsAt',$4::text,'serviceEndsAt',$5::text) WHERE parent_id=$1 AND id=$2 AND status='awaiting_payment' RETURNING id",
      [parentId,bookingId,paymentId,timestamp,due]);
    assert.equal(activated.rows.length,1);
    return {paymentId,due};
  }

  const first=await checkout(bookingId,date,true);
  const activated=(await list(parentId)).find(row=>row._id===bookingId);
  check('Confirmed simulator payment activates the first monthly ride',()=>{
    assert.equal(activated.status,'active');
    assert.equal(activated.paymentId._id,first.paymentId);
    assert.equal(activated.serviceEndsAt,'2026-12-11T05:30:00.000Z');
  });
  let now=new Date(date);
  const operation=createPostgresRenewal({transaction:fn=>fn(db),renewalDetails,
    overlappingBookingChildren,serviceHasEnded,now:()=>now});
  await assert.rejects(operation(parentId,bookingId),e=>e.status===409);
  checks.push('Renewal is unavailable until the paid month ends');
  now=new Date(first.due);
  await beforeRenew();
  // Keep the old payment in history; the test clock advances, not the server clock.
  await db.query("UPDATE booking_probe.bookings SET status='expired' WHERE parent_id=$1 AND id=$2",[parentId,bookingId]);
  const next=await operation(parentId,bookingId), retry=await operation(parentId,bookingId);
  const pendingPaymentCount=(await db.query('SELECT count(*)::int AS n FROM booking_probe.payments WHERE parent_id=$1',[parentId])).rows[0].n;
  check('Expiry opens exactly one unpaid renewal with the same driver and no automatic charge',()=>{
    assert.equal(next.status,'awaiting_payment');
    assert.equal(next.assignedDriverId,driverId);
    assert.equal(next.paymentId,null);
    assert.equal(next._id,retry._id);
    assert.equal(pendingPaymentCount,1);
  });
  const second=await checkout(next._id,now.toISOString(),false);
  assert.notEqual(second.paymentId,first.paymentId);
  const history=await list(parentId);
  const payments=(await db.query('SELECT count(*)::int AS n FROM booking_probe.payments WHERE parent_id=$1',[parentId])).rows[0].n;
  check('Renewal checkout activates the new month and keeps both receipts in history',()=>{
    assert.equal(history.length,2);
    assert.equal(payments,2);
    assert.equal(history.find(row=>row._id===bookingId).status,'expired');
    assert.equal(history.find(row=>row._id===bookingId).paymentId._id,first.paymentId);
    assert.equal(history.find(row=>row._id===next._id).paymentId._id,second.paymentId);
    assert.equal(history.find(row=>row._id===next._id).status,'active');
    assert.equal(second.due,'2027-01-11T05:30:00.000Z');
  });
  return {scope:'school-monthly-only',gateway:'in-process-simulator',checks,durationMs:Math.round(performance.now()-start)};
}
