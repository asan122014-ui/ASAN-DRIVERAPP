import test from 'node:test';
import assert from 'node:assert/strict';
import {captainPushPreview,captainNotificationKeys} from '../runtime/postgres/captainPushMessages.js';
import {createCaptainFcmSupervisor} from '../runtime/postgres/captainFcm.js';
import {queueCaptainNotice} from '../persistence/postgres/captainNotices.js';
test('41 distinct event previews, fallback excludes private input',()=>{
 assert.equal(captainNotificationKeys.length,41);
 assert.equal(new Set(captainNotificationKeys.map(key=>captainPushPreview(key).title)).size,41);
 for(const key of captainNotificationKeys){const n=captainPushPreview(key);assert.ok(n.title.length>0&&n.body.length>0);assert.ok(n.body.length<240);}
 assert.equal(captainPushPreview('BOOKING_PAID').title,'Booking Payment Received');
 assert.equal(captainPushPreview('BOOKING_COUPON_APPLIED').title,'Ride Booking Confirmed');
 assert.doesNotMatch(captainPushPreview('Child Alice address Example').body,/Alice|address|Example/);
});
test('all event types use private FCM preview with no customer details or raw message',async()=>{
 for(const key of captainNotificationKeys){
  const sent=[],finished=[];
  const pool={query:async (sql,args)=>{if(sql.includes('nearby_dispatch_recipients'))return {rows:[{expires_at:"2026-12-27T16:01:30Z"}]};if(sql.includes('claim_captain_fcm_notice'))return {rows:[{notice_id:'a'.repeat(24),tokens:['fictional-token'],job_key:'job',notification_key:key,notice_created_at:'2026-12-27T15:30:00Z',private_body:'DO NOT EXPOSE'}]};finished.push(args);return {rows:[]};}};
  const worker=createCaptainFcmSupervisor(pool,{since:new Date('2026-01-01'),clock:()=>new Date('2026-12-27T16:00:00Z'),nearbyDispatch:true,send:async p=>{sent.push(p);return {responses:[{success:true}]};}});
  assert.equal(await worker.runOnce(),true);
  assert.equal(sent[0].notification.title,captainPushPreview(key).title);
  assert.equal(sent[0].android.notification.visibility,'private');
  assert.equal(sent[0].android.notification.channelId,captainPushPreview(key).type==='emergency'?'captain_safety':'asan_captain_updates_v2');
  assert.equal(sent[0].android.notification.sound,'notification_sound');
  assert.equal(sent[0].data.recipientType,'driver');
  assert.equal(sent[0].data.notificationKey,key);
  assert.doesNotMatch(JSON.stringify(sent[0]),/DO NOT EXPOSE/);
  assert.equal(finished[0][2],'done');
 }
});
test('verified event queue deterministically identifies source + recipient + generation',async()=>{
 const calls=[];const client={query:async(q,args)=>{calls.push({q,args});return {rows:[]};}};
 const options={driverRef:'ASAN-A1B2C3',key:'CAPTAIN_NEW_RIDE_REQUEST',sourceId:'a'.repeat(24),generation:1,at:new Date()};
 assert.equal(await queueCaptainNotice(client,options),await queueCaptainNotice(client,options));
 assert.notEqual(await queueCaptainNotice(client,options),await queueCaptainNotice(client,{...options,generation:2}));
 assert.match(calls[0].q,/ON CONFLICT \("_id"\) DO NOTHING/);
 await assert.rejects(queueCaptainNotice(client,{...options,key:'unknown'}));
});
test('nearby push suppressed when off duty, declined, taken, expired or feature disabled',async()=>{
 for(const enabled of [true,false]){
  let sent=0,finished=[];
  const worker=createCaptainFcmSupervisor({query:async(sql,args)=>{
   if(sql.includes('claim_captain_fcm_notice'))return {rows:[{notice_id:'a'.repeat(24),tokens:['fake-token'],job_key:'job',notification_key:'CAPTAIN_NEARBY_RIDE_REQUEST'}]};
   if(sql.includes('nearby_dispatch_recipients'))return {rows:[]};
   finished.push(args);return {rows:[]};
  }},{since:new Date('2026-01-01'),nearbyDispatch:enabled,send:async()=>{sent++;return {responses:[{success:true}]};}});
  assert.equal(await worker.runOnce(),true);assert.equal(sent,0);assert.equal(finished[0][2],'failed');
 }
});
