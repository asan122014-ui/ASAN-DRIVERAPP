import assert from 'node:assert/strict';
import test from 'node:test';
import {instituteBridgeManifest,verifyInstituteBridgeHistory} from '../runtime/postgres/instituteBridgeLedger.js';
import {directSchoolOfferReleaseMode,assertSchoolOfferReleaseHistory,assertSchoolOfferReleaseAcl,assertDirectCreationAcl,legacyDirectOfferDto,parseLegacyDirectOfferAction} from '../runtime/postgres/schoolOfferRelease.js';
const rows=manifest=>manifest.map(([ordinal,name,digest])=>({ordinal,name,digest}));
test('bridge boots either exact ledger; direct offers require explicitly enabled flag and ordinal 19 successor',async()=>{
 const m=await instituteBridgeManifest(),old=rows(m.websiteEnquiries),next=rows(m.directSchoolOffers);
 assert.equal(old.length,18);assert.equal(next.length,19);assert.deepEqual(next.slice(0,18),old);
 assert.equal(await verifyInstituteBridgeHistory(old),'website-enquiries-18');
 assert.equal(await verifyInstituteBridgeHistory(next),'direct-school-offers-19');
 await assert.rejects(verifyInstituteBridgeHistory([...old,{...next[18],digest:'0'.repeat(64)}]),{code:'SQL_STAGING_MIGRATION_DIGEST_MISMATCH'});
 assert.equal(directSchoolOfferReleaseMode({}),false);
 assert.throws(()=>directSchoolOfferReleaseMode({ASAN_DIRECT_SCHOOL_OFFERS:'enabled'}),{code:'SQL_DIRECT_SCHOOL_OFFERS_FLAG_INVALID'});
 assert.equal(directSchoolOfferReleaseMode({ASAN_DIRECT_SCHOOL_OFFERS:'enabled',ASAN_SCHOOL_OFFERS:'enabled'}),true);
 assert.equal(await assertSchoolOfferReleaseHistory({query:async()=>({rows:old})}), 'website-enquiries-18');
 await assert.rejects(assertSchoolOfferReleaseHistory({query:async()=>({rows:old})},{directSchoolOffers:true}),{code:'SQL_DIRECT_SCHOOL_OFFERS_MIGRATION_REQUIRED'});
 assert.equal(await assertSchoolOfferReleaseHistory({query:async()=>({rows:next})},{directSchoolOffers:true}),'direct-school-offers-19');
 const childDelete=rows(m.parentChildDeletion);assert.equal(childDelete.length,20);assert.deepEqual(childDelete.slice(0,19),next);assert.equal(await verifyInstituteBridgeHistory(childDelete),'parent-child-deletion-20');assert.equal(await assertSchoolOfferReleaseHistory({query:async()=>({rows:childDelete})},{directSchoolOffers:true}),'parent-child-deletion-20');await assert.rejects(verifyInstituteBridgeHistory([...next,{...childDelete[19],digest:'0'.repeat(64)}]),{code:'SQL_STAGING_MIGRATION_DIGEST_MISMATCH'});
});
test('the exact applied attendance migration 026 is accepted without enabling attendance or relaxing earlier history checks',async()=>{
 const m=await instituteBridgeManifest(),old=rows(m.parentChildDeletion),next=rows(m.dailyRideAttendance);
 assert.equal(next.length,21);assert.deepEqual(next.slice(0,20),old);
 assert.deepEqual(next[20],{ordinal:21,name:'026-daily-ride-attendance',digest:'31651c912ac3a79e2b862986d988d59fe8cf2cdfe29c622f1ea1443579dc95d5'});
 assert.equal(await verifyInstituteBridgeHistory(next),'daily-ride-attendance-21');
 assert.equal(await verifyInstituteBridgeHistory(old),'parent-child-deletion-20');
 assert.equal(await assertSchoolOfferReleaseHistory({query:async()=>({rows:next})},{directSchoolOffers:true}),'daily-ride-attendance-21');
 await assert.rejects(verifyInstituteBridgeHistory([...old,{...next[20],digest:'0'.repeat(64)}]),{code:'SQL_STAGING_MIGRATION_DIGEST_MISMATCH'});
});
test('new ACL requires only existing grants plus direct issuance INSERT column; rejects missing grants',async()=>{
 let checks=[];const pool={query:async(_sql,[input])=>{checks=JSON.parse(input);return {rows:[{ready:true}]};}};
 await assertSchoolOfferReleaseAcl(pool);const old=checks;
 await assertSchoolOfferReleaseAcl(pool,{directMigrationPresent:true});
 assert.deepEqual(checks.slice(0,old.length),old);
 assert.deepEqual(checks.slice(old.length),[{table:'school_offer_issuance',op:'INSERT',column:'parent_issuer_id'}]);
 await assert.rejects(assertSchoolOfferReleaseAcl({query:async()=>({rows:[{ready:false}]})},{directMigrationPresent:true}),{code:'SQL_SCHOOL_OFFERS_ACL_REQUIRED'});
});
test('legacy Captain action ID retains exact generation; DTO exposes numeric terms without identities or addresses',()=>{
 const id='a'.repeat(24),raw={requestId:id,generation:1,monthlyRouteAmount:2570.48,vehicleType:'AUTO',expiresAt:'2026-12-22T08:00:00Z',startDate:'2026-12-23T00:00:00Z',child:{name:'Fictional secret'},route:{pickup:'Fictional exact address',dropoff:'Fictional school',distanceKm:11.562,durationMinutes:18.6,pickupCoordinates:{lat:12,lng:13}}};
 const dto=legacyDirectOfferDto(raw);
 assert.equal(dto.requestId,id+'-g1');assert.equal(dto.route.durationMinutes,19);assert.equal(dto.monthlyRouteAmount,2570.48);assert.equal(dto.route.distanceKm,11.562);
 assert.equal(JSON.stringify(dto).includes('Fictional'),false);assert.equal('pickupCoordinates' in dto.route,false);
 assert.deepEqual(parseLegacyDirectOfferAction('/api/driver-request/'+dto.requestId+'/accept'),{requestId:id,generation:1,action:'accept'});
 for(const bad of ['/api/driver-request/'+id+'/accept','/api/driver-request/'+id+'-g2/accept','/api/driver-request/'+dto.requestId+'/decline?generation=2','/api/driver-request/'+dto.requestId+'/accept/'])assert.equal(parseLegacyDirectOfferAction(bad),null);
 assert.throws(()=>legacyDirectOfferDto({...raw,monthlyRouteAmount:undefined}),{code:'SCHOOL_OFFER_DETAILS_UNAVAILABLE'});
 assert.throws(()=>legacyDirectOfferDto({...raw,generation:2}),{code:'SCHOOL_OFFER_DETAILS_UNAVAILABLE'});
});
test('direct creation checks existing exact write grants and SELECT-star columns without granting access',async()=>{
 let captured;
 await assertDirectCreationAcl({query:async(sql,args)=>{captured={sql,args};return {rows:[{ready:true}]};}});
 assert.deepEqual(captured.args[1],['parents','children','bookings','driverrequests']);
 const fields=JSON.parse(captured.args[0]);assert.ok(fields.some(x=>x.table==='children'&&x.op==='UPDATE'&&x.column==='routeDistance'));assert.ok(fields.some(x=>x.table==='bookings'&&x.op==='INSERT'&&x.column==='requestedDriverId'));
 assert.doesNotMatch(captured.sql,/GRANT|INSERT INTO|ALTER TABLE/i);
 await assert.rejects(assertDirectCreationAcl({query:async()=>({rows:[{ready:false}]})}),{code:'SQL_DIRECT_CREATION_ACL_REQUIRED'});
});