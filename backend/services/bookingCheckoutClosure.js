// Provider IDs needed to inspect a payment stay in the server ledger. A checkout
// order is a separate, current-state-gated response, not part of payment detail.
const offerStates=new Set(['CREATED','ACTIVE','FAILED']);
const closedPayments=new Set(['CANCELLED','EXPIRED','TERMINATED','REFUNDING','REFUNDED','REFUND_FAILED']);
const locallyClosedButInspectable=new Set(['CANCELLED','EXPIRED','TERMINATED']);
export const cancellableCheckoutPaymentStatuses=Object.freeze(['CREATING','CREATED','ACTIVE','PENDING','FAILED']);
export const isClosedCheckoutPayment=status=>closedPayments.has(status);
export const canInspectClosedCheckout=status=>locallyClosedButInspectable.has(status);
export const checkoutBookingEligible=booking=>booking?.status==='awaiting_payment'&&Boolean(booking.assignedDriverId)&&
 !booking.couponAppliedAt&&!booking.paidAt;
export const existingCheckoutMayBeOffered=(booking,payment)=>checkoutBookingEligible(booking)&&offerStates.has(payment?.status);
export function closedCheckoutStatus(booking,payment){
 if(isClosedCheckoutPayment(payment?.status))return payment.status;
 if(booking?.status==='cancelled')return 'CANCELLED';
 if(booking?.status==='expired')return 'EXPIRED';
 if(booking?.couponAppliedAt)return 'CANCELLED';
 return null;
}
export function bookingPaymentDetailView(booking,payment,{hideUnpaidReceipt=false}={}){
 if(!payment)return null;
 const view=Object.fromEntries(['amount','currency','status','paymentId','paidAt','environment','provider','quoteSnapshot','routeSnapshot'].map(k=>[k,k==='amount'?Number(payment[k]):payment[k]]));
 if(payment._id!==undefined&&!hideUnpaidReceipt)view._id=payment._id;
 if(existingCheckoutMayBeOffered(booking,payment)||booking?.status==='active'&&payment.status==='PAID'&&Boolean(payment.paidAt))view.orderId=payment.orderId;
 if(hideUnpaidReceipt&&(payment.status!=='PAID'||!payment.paidAt)){view.paymentId='';view.paidAt=null;}
 return view;
}
// Record an exact in-flight provider reference even if cancellation won the
// state race. The caller still gates checkout egress on the re-read state.
export async function persistLegacyCheckoutReceipt({paymentId,pendingOrderId,orderId,updateOne}){
 if(typeof updateOne!=='function'||typeof pendingOrderId!=='string'||!pendingOrderId.startsWith('pending_')||
  typeof orderId!=='string'||!/^order_[A-Za-z0-9]+$/.test(orderId))throw TypeError('Invalid known checkout reference');
 const model={_id:paymentId,orderId:pendingOrderId};
 const ordinary=await updateOne({...model,status:'CREATING'},{$set:{orderId,status:'ACTIVE'}});
 if(ordinary.matchedCount===1)return true;
 const retired=await updateOne({...model,status:{$in:[...locallyClosedButInspectable]}},{$set:{orderId}});
 return retired.matchedCount===1;
}
