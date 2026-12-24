import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {queueParentTripNotice} from '../persistence/postgres/parentTripNotices.js';
import {createParentFcmSupervisor} from '../runtime/postgres/parentFcm.js';
if(!process.env.ASAN_REHEARSAL_PGLITE)throw Error('Select isolated embedded PostgreSQL');
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
test('persisted trip event is idempotent, private data stays in owned notice and not the FCM preview',async()=>{const db=new PGlite();try{
 await db.exec(`CREATE SCHEMA asan_app; CREATE TABLE asan_app.notifications("_id" text PRIMARY KEY,parent text,child text,"recipientType" text,"notificationKey" text,title text,message text,type text,priority text,meta jsonb,"createdAt" timestamptz,"updatedAt" timestamptz);
 CREATE FUNCTION asan_app.claim_parent_fcm_notice(timestamptz,text) RETURNS TABLE(job_key text,notice_id text,tokens text[]) LANGUAGE sql AS $$SELECT 'synthetic-job',n."_id",ARRAY['fictional-token'] FROM asan_app.notifications n WHERE n."recipientType"='parent' ORDER BY n."_id" LIMIT 1$$;
 CREATE TABLE asan_app.finishes(job text,lease text,status text); CREATE FUNCTION asan_app.finish_parent_fcm_notice(text,text,text) RETURNS void LANGUAGE sql AS $$INSERT INTO asan_app.finishes VALUES($1,$2,$3)$$;`);
 const trip={_id:'a'.repeat(24),parent:'b'.repeat(24),child:'c'.repeat(24)};const at=new Date();const privateMessage='Synthetic Child pickup confirmed at fictional school';
 const id=await queueParentTripNotice(db,{trip,key:'CHILD_PICKED_UP',at,detail:privateMessage});assert.equal(await queueParentTripNotice(db,{trip,key:'CHILD_PICKED_UP',at,detail:privateMessage}),id);
 const {rows}=await db.query('SELECT * FROM asan_app.notifications');assert.equal(rows.length,1);assert.equal(rows[0].parent,trip.parent);assert.equal(rows[0].child,trip.child);assert.equal(rows[0].message,privateMessage);
 let sent;const worker=createParentFcmSupervisor(db,{since:at,send:async payload=>{sent=payload;return {responses:[{success:true}]}}});assert.equal(await worker.runOnce(),true);
 assert.equal(sent.notification.title,'Pickup Confirmed');assert.equal(sent.notification.body,'Pickup has been recorded. Track the journey live.');assert.equal(sent.data.notificationId,id);assert.equal(sent.android.notification.visibility,'private');assert.equal(JSON.stringify(sent).includes('Synthetic Child'),false);assert.equal(JSON.stringify(sent).includes(trip.child),false);assert.equal((await db.query('SELECT status FROM asan_app.finishes')).rows[0].status,'done');
 await assert.rejects(()=>queueParentTripNotice(db,{trip:{...trip,parent:'wrong'},key:'CHILD_PICKED_UP',at}));
 await db.exec('BEGIN');await queueParentTripNotice(db,{trip,key:'DROPPED_AT_SCHOOL',at});await db.exec('ROLLBACK');assert.equal((await db.query('SELECT count(*)::int AS n FROM asan_app.notifications')).rows[0].n,1);
 }finally{await db.close()}});
