import {queueCaptainNotice} from './captainNotices.js';
import {captainPushPreview} from '../../runtime/postgres/captainPushMessages.js';
import {createHash} from 'node:crypto';
import {bookingServicePeriod} from '../../services/paymentRules.js';

const mongoId = /^[0-9a-f]{24}$/;
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,24);
const held = (code='BOOKING_ACTIVATION_HOLD') => Object.assign(new Error('Payment needs review before the ride can be activated.'),{code,status:409});

function idsFor(booking) {
 const ids = Array.isArray(booking.childIds) && booking.childIds.length ? booking.childIds : [booking.childId];
 if (!ids.length || ids.length > 20 || ids.some(id=>typeof id!=='string'||!mongoId.test(id)) || new Set(ids).size!==ids.length ||
     (booking.childId && !ids.includes(booking.childId))) throw held();
 return [...ids].sort();
}

export async function queueBookingNotice(client,{booking,kind,recipient,now,availableTokens,waived=false}) {
 const id=key(waived?'booking-waived':'booking-paid',booking._id,kind);
 const captainKey=waived?'CAPTAIN_BOOKING_CONFIRMED':booking.renewedFromBookingId?'CAPTAIN_SERVICE_RENEWED':'CAPTAIN_BOOKING_PAYMENT_RECEIVED';
 const title=kind==='driver'?captainPushPreview(captainKey).title:waived?'Coupon Applied':'Payment Successful';
 const scheduled=booking.startDate!=null&&+new Date(booking.startDate)>+now;
 const message=scheduled?(waived?'Your monthly ride is confirmed for the selected start date. No payment was collected.':'The monthly ride payment is confirmed for the selected start date.'):waived?'The monthly ride service is active. No payment was collected.':kind==='parent'?'Your monthly ride service is now active.':'The monthly ride service is active. Open your app for the booking details.';
 const notificationKey=kind==='driver'?captainKey:waived?'BOOKING_COUPON_APPLIED':'BOOKING_PAID',type=kind==='driver'?captainPushPreview(captainKey).type:waived?'general':'payment_received';
 const meta={bookingId:booking._id};
 await client.query(
  `INSERT INTO asan_app.notifications ("_id",parent,driver,"recipientType","notificationKey",title,message,type,meta,"createdAt","updatedAt")
    VALUES ($1,$2,$3,$4,$9,$5,$6,$10,$7::jsonb,$8,$8)`,
  [id,kind==='parent'?recipient:null,kind==='driver'?recipient:null,kind,title,kind==="driver"?captainPushPreview(captainKey).body:message,JSON.stringify(meta),now,notificationKey,type]);
 const tokens=[...new Set((Array.isArray(availableTokens)?availableTokens:[]).filter(t=>typeof t==='string'&&t.trim()&&t.length<=8192))];
 for(let offset=0;offset<tokens.length;offset+=500){
  const data={...meta,notificationId:id,notificationKey,type,recipientType:kind};
  await client.query(
   `INSERT INTO asan_app.pushdeliveries ("_id","recipientType",tokens,notification,data,"availableAt","expiresAt","createdAt","updatedAt")
     VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$6,$6)`,
   [key(waived?'booking-waived-push':'booking-paid-push',id,offset),kind,JSON.stringify(tokens.slice(offset,offset+500)),JSON.stringify({title:'ASAN Rides',body:'You have a ride or account update. Open ASAN Rides to view it.'}),JSON.stringify(data),now,new Date(+now+86400000)]);
 }
}

// The caller owns a single transaction and has already locked current Parent,
// eligible Captain, booking and payment, then written the verified capture.
// A rejected/failed step rolls back the payment, service, payouts and outbox.
export function createBookingActivation({ensureBookingPayouts,restrictedCheckoutLocks=false,allowCashfreeSandbox=false,allowCashfreeLive=false}={}) {
 if(typeof ensureBookingPayouts!=='function'||allowCashfreeSandbox&&restrictedCheckoutLocks||allowCashfreeLive&&(!restrictedCheckoutLocks||allowCashfreeSandbox))throw new TypeError('Atomic payout schedule and explicit sandbox policy required');
 return async function finalizeCaptured(client,{booking,payment,actor,receipt,now}){
  now=new Date(now);
  const cfMode=allowCashfreeLive?'production':allowCashfreeSandbox?'sandbox':null;
  const cashfree=cfMode!==null&&payment?.provider==='cashfree'&&payment.environment===cfMode&&receipt?.provider==='cashfree'&&receipt.environment===cfMode&&/^\d{1,40}$/.test(receipt.id??'');
  const prefix=cfMode==='production'?'cashfree_live_':'cashfree_sandbox_';
  if(!Number.isFinite(+now)||!booking||!payment||actor?._id!==booking.parentId||
     payment.bookingId!==booking._id||payment.parentId!==actor._id||
     booking.status!=='awaiting_payment'||booking.paidAt||booking.couponAppliedAt||!booking.assignedDriverId||
     !(cashfree||(/^pay_[A-Za-z0-9]+$/.test(receipt?.id??receipt?.paymentId??'')&&payment?.provider!=='cashfree')))throw held();
  const wallet=(await client.query(`SELECT "paymentId",status,"paidAt","orderId" FROM asan_app.bookingpayments
       WHERE "_id"=$1 AND "bookingId"=$2 AND "parentId"=$3 FOR UPDATE`,[payment._id,booking._id,actor._id])).rows[0];
  const confirmedId=receipt.id??receipt.paymentId;
  if(cashfree){
   const claim=(await client.query(`SELECT c.intent_id FROM asan_app.${prefix}capture_claims c JOIN asan_app.${prefix}checkout_refs r ON r.intent_id=c.intent_id JOIN asan_app.booking_checkout_intents i ON i.intent_id=r.booking_intent_id WHERE i.booking_id=$1 AND i.payment_id=$2 AND c.provider_order_id=$3 AND c.provider_payment_id=$4 AND c.account_ref=$5 AND c.amount_paise=i.amount_paise AND i.environment=$6 AND r.environment=$6`,[booking._id,payment._id,payment.orderId,confirmedId,receipt.accountRef,cfMode])).rows[0];
   if(!claim)throw held();
  }
  if(wallet?.status!=='PAID'||wallet.paymentId!==confirmedId||!wallet.paidAt||wallet.orderId!==payment.orderId)throw held();
  const parent=(await client.query(`SELECT "_id","driverId","driverIds","fcmTokens" FROM asan_app.parents
       WHERE "_id"=$1 AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL FOR UPDATE`,[actor._id])).rows[0];
  const driver=(await (restrictedCheckoutLocks?client.query('SELECT "driverId","fcmTokens" FROM asan_app.lock_checkout_booking_driver($1,$2)',[booking._id,actor._id]):client.query(`SELECT "driverId","fcmTokens" FROM asan_app.drivers WHERE "driverId"=$1 AND status='approved'
       AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL FOR SHARE`,[booking.assignedDriverId]))).rows[0];
  if(!parent||!driver)throw held();
  const ids=idsFor(booking);if(booking.quote?.childCount!==ids.length)throw held('BOOKING_CHILDREN_REVIEW');
  const children=(await client.query(`SELECT "_id","activeBookingId","driverId" FROM asan_app.children
      WHERE "_id"=ANY($1::text[]) AND "parentId"=$2 AND "accountSource"='individual' AND "instituteId" IS NULL
        AND "isActive"=true AND "deletedAt" IS NULL ORDER BY "_id" FOR UPDATE`,[ids,parent._id])).rows;
  if(children.length!==ids.length)throw held('BOOKING_CHILDREN_REVIEW');
  // Do not overwrite another booking's active child assignment. For a renewal,
  // an already ended prior booking may still have a link before worker cleanup.
  for(const child of children){
   if(!child.activeBookingId) {
    if(child.driverId&&child.driverId!==driver.driverId)throw held('BOOKING_CHILD_ASSIGNMENT_REVIEW');
    continue;
   }
   if(child.activeBookingId!==booking.renewedFromBookingId)throw held('BOOKING_CHILD_ASSIGNMENT_REVIEW');
   // Own Parent lock excludes concurrent same-parent booking activation. The
   // expiry worker independently clears only the exact prior booking link.
   const source=(await client.query(`SELECT "parentId","serviceEndsAt",status FROM asan_app.bookings WHERE "_id"=$1`,[child.activeBookingId])).rows[0];
   if(source?.parentId!==parent._id||!['active','expired'].includes(source.status)||!source.serviceEndsAt||+new Date(source.serviceEndsAt)>+now)
    throw held('BOOKING_CHILD_ASSIGNMENT_REVIEW');
  }
  let period;try{period=bookingServicePeriod(booking,now);}catch{throw held('BOOKING_SERVICE_PERIOD_INVALID');}
  if(+period.endsAt<=+now)throw held('BOOKING_SERVICE_PERIOD_ENDED');
  const active=(await client.query(`UPDATE asan_app.bookings SET "paymentId"=$1,"paidAt"=$2,"serviceStartsAt"=$6,
      "serviceEndsAt"=$3,status='active',"updatedAt"=$2 WHERE "_id"=$4 AND "parentId"=$5 AND status='awaiting_payment'
      AND "couponAppliedAt" IS NULL AND "paidAt" IS NULL RETURNING "_id"`,[payment._id,now,period.endsAt,booking._id,parent._id,period.startsAt])).rows[0];
  if(!active)throw held();
  await client.query(`UPDATE asan_app.children SET "driverId"=$1,"activeBookingId"=$2,"updatedAt"=$3
    WHERE "_id"=ANY($4::text[]) AND "parentId"=$5`,[driver.driverId,booking._id,now,ids,parent._id]);
  const driverIds=[...new Set([...(Array.isArray(parent.driverIds)?parent.driverIds:[]),parent.driverId,driver.driverId]
    .filter(v=>typeof v==='string'&&v.trim()).map(v=>v.trim().toUpperCase()))];
  await client.query(`UPDATE asan_app.parents SET "driverId"=coalesce(nullif("driverId",''),$1),"driverIds"=$2::jsonb,"updatedAt"=$3 WHERE "_id"=$4`,
    [driver.driverId,JSON.stringify(driverIds),now,parent._id]);
  const payouts=await ensureBookingPayouts(client,booking._id);
  if(payouts?.ids?.length!==2)throw held('BOOKING_PAYOUT_REVIEW');
  await queueBookingNotice(client,{booking,kind:'parent',recipient:parent._id,now,availableTokens:parent.fcmTokens});
  await queueBookingNotice(client,{booking,kind:'driver',recipient:driver.driverId,now,availableTokens:driver.fcmTokens});
  if(payouts.created===2) await queueCaptainNotice(client,{driverRef:driver.driverId,key:"CAPTAIN_PAYOUT_SCHEDULED",sourceId:booking._id,at:now});
  return {bookingId:booking._id,status:'active',serviceStartsAt:period.startsAt,serviceEndsAt:period.endsAt};
 };
}
