import test from 'node:test';import assert from 'node:assert/strict';
import {attendanceReminderTtl} from '../runtime/postgres/attendanceReminderTtl.js';
import {createParentFcmSupervisor} from '../runtime/postgres/parentFcm.js';
import {createCaptainFcmSupervisor} from '../runtime/postgres/captainFcm.js';
test('attendance FCM delivery expires exactly at 6 AM IST',()=>{
 assert.equal(attendanceReminderTtl('2026-12-27T15:30:00Z','2026-12-27T15:30:00Z'),9*3600000);
 assert.equal(attendanceReminderTtl('2026-12-27T15:30:00Z','2026-12-28T00:29:55Z'),5000);
 assert.equal(attendanceReminderTtl('2026-12-27T15:30:00Z','2026-12-28T00:30:00Z'),0);
 assert.equal(attendanceReminderTtl(null,'2026-12-28T00:00:00Z'),0);
});
test('both FCM workers suppress expired reminder and set delivery TTL for active reminder',async()=>{
 for(const [factory,key] of [[createParentFcmSupervisor,'RIDE_ATTENDANCE_CONFIRM'],[createCaptainFcmSupervisor,'CAPTAIN_AVAILABILITY_CONFIRM']]){
  for(const open of [true,false]){
   const sent=[],finished=[];
   const pool={query:async(sql,args)=>sql.includes('claim_')?{rows:[{notice_id:'a'.repeat(24),tokens:['synthetic'],job_key:'job',notification_key:key,notice_created_at:'2026-12-27T15:30:00Z'}]}:(finished.push(args[2]),{rows:[]})};
   const worker=factory(pool,{since:new Date('2026-12-27T00:00:00Z'),clock:()=>new Date(open?'2026-12-28T00:29:55Z':'2026-12-28T00:30:00Z'),send:async m=>(sent.push(m),{responses:[{success:true}]})});
   assert.equal(await worker.runOnce(),true);assert.equal(sent.length,open?1:0);
   if(open){assert.equal(sent[0].android.ttl,5000);assert.equal(sent[0].webpush.headers.TTL,'5');}
   assert.equal(finished[0],open?'done':'failed');
  }
 }
});
