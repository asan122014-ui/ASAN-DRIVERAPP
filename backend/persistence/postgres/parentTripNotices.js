import {createHash} from 'node:crypto';
import {parentPushPreview,parentNotificationKeys} from '../../runtime/postgres/parentPushMessages.js';
const id=/^[a-f0-9]{24}$/;
export async function queueParentTripNotice(client,{trip,key,at,detail}){
 if(!id.test(trip?._id??'')||!id.test(trip?.parent??'')||!id.test(trip?.child??'')||!parentNotificationKeys.includes(key)||!Number.isFinite(+new Date(at)))throw new TypeError('Invalid verified trip notice');
 const preview=parentPushPreview(key),noticeId=createHash('sha256').update(JSON.stringify(['parent-trip-notice',trip._id,key])).digest('hex').slice(0,24);
 const message=typeof detail==='string'&&detail.trim()?detail:preview.body;
 await client.query(`INSERT INTO asan_app.notifications("_id",parent,child,"recipientType","notificationKey",title,message,type,priority,meta,"createdAt","updatedAt") VALUES($1,$2,$3,'parent',$4,$5,$6,$7,$8,$9::jsonb,$10,$10) ON CONFLICT ("_id") DO NOTHING`,[noticeId,trip.parent,trip.child,key,preview.title,message,preview.type,preview.type==='emergency'?'high':'low',JSON.stringify({tripId:trip._id}),at]);
 return noticeId;
}
