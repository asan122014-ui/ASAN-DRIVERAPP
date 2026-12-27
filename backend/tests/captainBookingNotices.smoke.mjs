import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {queueBookingNotice} from '../persistence/postgres/bookingActivation.js';
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
test('verified booking notice selects Captain payment, renewal or waiver-confirmed classification without changing Parent',async()=>{
 const db=new PGlite();
 try{
  await db.exec(`CREATE SCHEMA asan_app; CREATE TABLE asan_app.notifications("_id" text PRIMARY KEY,parent text,driver text,"recipientType" text,"notificationKey" text,title text,message text,type text,meta jsonb,"createdAt" timestamptz,"updatedAt" timestamptz); CREATE TABLE asan_app.pushdeliveries("_id" text PRIMARY KEY,"recipientType" text,tokens jsonb,notification jsonb,data jsonb,"availableAt" timestamptz,"expiresAt" timestamptz,"createdAt" timestamptz,"updatedAt" timestamptz);`);
  const driver='ASAN-A1B2C3', parent='b'.repeat(24),now=new Date();
  await queueBookingNotice(db,{booking:{_id:'1'.repeat(24)},kind:'driver',recipient:driver,now,availableTokens:[]});
  await queueBookingNotice(db,{booking:{_id:'2'.repeat(24),renewedFromBookingId:'1'.repeat(24)},kind:'driver',recipient:driver,now,availableTokens:[]});
  await queueBookingNotice(db,{booking:{_id:'3'.repeat(24)},kind:'driver',recipient:driver,now,availableTokens:[],waived:true});
  await queueBookingNotice(db,{booking:{_id:'1'.repeat(24)},kind:'parent',recipient:parent,now,availableTokens:[]});
  const rows=(await db.query('SELECT * FROM asan_app.notifications ORDER BY title')).rows;
  assert.deepEqual(rows.map(r=>r.title),['Booking Payment Received','Payment Successful','Ride Booking Confirmed','Service Renewed']);
  const drivers=rows.filter(r=>r.recipientType==='driver');assert.ok(drivers.every(r=>r.driver===driver&&r.parent===null));
  assert.equal(rows.find(r=>r.recipientType==='parent').notificationKey,'BOOKING_PAID');
 }finally{await db.close();}
});