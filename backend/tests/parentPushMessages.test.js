import test from 'node:test';
import assert from 'node:assert/strict';
import {parentPushPreview,parentNotificationKeys} from '../runtime/postgres/parentPushMessages.js';
test('Every registered event has a concise fixed privacy-safe message',()=>{assert.equal(parentNotificationKeys.length,54);for(const key of parentNotificationKeys){const p=parentPushPreview(key);assert.ok(p.title.length<=40);assert.ok(p.body.length<=160);assert.equal(typeof p.type,'string');}});
test('Booking, route and payment previews distinguish exact events',()=>{assert.equal(parentPushPreview('BOOKING_REQUEST_SUBMITTED').title,'Ride Request Sent');assert.equal(parentPushPreview('ROUTE_CREATED').title,'Route Created');assert.equal(parentPushPreview('BOOKING_DRIVER_ACCEPTED').title,'Driver Request Accepted');assert.equal(parentPushPreview('DIRECT_OFFER_DECLINED').title,'Driver Request Declined');assert.equal(parentPushPreview('BOOKING_PAID').title,'Payment Successful');});
test('Unknown key falls back without leaking arbitrary message',()=>{for(const k of [null,'__proto__','constructor','Private school address','ADMIN_ANNOUNCEMENT malicious title'])assert.equal(parentPushPreview(k).title,'ASAN Rides');});
