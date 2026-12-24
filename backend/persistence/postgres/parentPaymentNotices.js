import {createHash} from 'node:crypto';
import {parentPushPreview} from '../../runtime/postgres/parentPushMessages.js';
const id=/^[a-f0-9]{24}$/;
export async function queueParentPaymentStatusNotice(client,{booking,payment,status,at}){
 if(!['PENDING','FAILED'].includes(status)||!id.test(booking?._id??'')||!id.test(booking?.parentId??'')||!id.test(payment?._id??'')||payment.bookingId!==booking._id||payment.parentId!==booking.parentId||!Number.isFinite(+new Date(at)))throw new TypeError('Invalid observed payment transition');
 if(payment.status===status)return null;
 const key=status==='PENDING'?'PAYMENT_PENDING':'PAYMENT_UNSUCCESSFUL',preview=parentPushPreview(key),noticeId=createHash('sha256').update(JSON.stringify(['booking-payment-status',payment._id,status])).digest('hex').slice(0,24);
 await client.query(`INSERT INTO asan_app.notifications("_id",parent,"recipientType","notificationKey",title,message,type,meta,"createdAt","updatedAt") VALUES($1,$2,'parent',$3,$4,$5,'general',$6::jsonb,$7,$7) ON CONFLICT ("_id") DO NOTHING`,[noticeId,booking.parentId,key,preview.title,preview.body,JSON.stringify({bookingId:booking._id}),at]);return noticeId;
}
