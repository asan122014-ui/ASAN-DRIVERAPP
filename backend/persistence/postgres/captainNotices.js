import {createHash} from 'node:crypto';
import {captainNotificationKeys,captainPushPreview} from '../../runtime/postgres/captainPushMessages.js';
const oid=/^[a-f0-9]{24}$/;
const publicRef=/^[A-Z0-9][A-Z0-9-]{2,49}$/;
// Only called by a verified state transition inside its existing SQL transaction.
// A deterministic event ID makes retries of that transition harmless.
export async function queueCaptainNotice(client,{driverRef,key,sourceId,generation=0,at,detail}){
 if(!publicRef.test(driverRef??'')||!oid.test(sourceId??'')||!captainNotificationKeys.includes(key)||!Number.isInteger(generation)||generation<0||generation>3||!Number.isFinite(+new Date(at)))throw TypeError('Invalid verified Captain notice');
 const preview=captainPushPreview(key),id=createHash('sha256').update(JSON.stringify(['captain-notice-v1',key,driverRef,sourceId,generation])).digest('hex').slice(0,24);
 const message=typeof detail==='string'&&detail.trim()&&detail.length<=500?detail.trim():preview.body;
 await client.query(`INSERT INTO asan_app.notifications("_id",driver,"recipientType","notificationKey",title,message,type,priority,meta,"createdAt","updatedAt") VALUES($1,$2,'driver',$3,$4,$5,$6,$7,$8::jsonb,$9,$9) ON CONFLICT ("_id") DO NOTHING`,[id,driverRef,key,preview.title,message,preview.type,preview.type==='emergency'?'high':'low',JSON.stringify({sourceId,generation}),at]);
 return id;
}