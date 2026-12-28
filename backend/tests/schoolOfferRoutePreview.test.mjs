import test from 'node:test';
import assert from 'node:assert/strict';
import {pickupLocality,schoolRoutePreview,pickupUnavailable,schoolUnavailable} from '../persistence/postgres/schoolOfferRoutePreview.js';
import {legacyDirectOfferDto} from '../runtime/postgres/schoolOfferRelease.js';
import {createSchoolOfferList} from '../persistence/postgres/schoolOfferList.js';

test('known locality only: prefer precise canonical service-area token, not an input substring',()=>{
 assert.equal(pickupLocality('249, Hyderabad, Telangana 501504, India'),'Hyderabad');
 assert.equal(pickupLocality('Secret home, Road 22, NARSINGI 500075, Hyderabad, Telangana'),'Narsingi');
 for(const value of ['Private Hyderabad residence','Hyderabad Flat 12','12 Manikonda','Hyderabad; secret info','unknown area','18.22, 78.12','Hyderabad@example.invalid',null,undefined])assert.equal(pickupLocality(value),pickupUnavailable);
 assert.equal(pickupLocality('Unknown district, Telangana 500075'),'Telangana');
});
test('only the school destination is shared, not copied home or raw coordinate pairs',()=>{
 const pickup='Fictional Home 222, Manikonda, Hyderabad';
 assert.deepEqual(schoolRoutePreview(pickup,'Fictional School, Narsingi, Hyderabad'),{pickup:'Manikonda',dropoff:'Fictional School, Narsingi, Hyderabad'});
 for(const destination of [pickup,'School, '+pickup,'Fictional Home 222, Narsingi','17.123456, 78.123456','School\nPhone: 0000000000',''])assert.equal(schoolRoutePreview(pickup,destination).dropoff,schoolUnavailable);
 assert.equal(schoolRoutePreview(pickup,'School destination',true).dropoff,schoolUnavailable);
});
test('scoped production read emits only explicit preview fields and preserves legacy numeric shape',async()=>{
 const driver={_id:'a'.repeat(24),driverId:'ASAN-TEST01',status:'approved',accountSource:'individual',isActive:true,sessionVersion:2};
 const model={requestId:'b'.repeat(24),bookingId:'c'.repeat(24),generation:1,expiresAt:new Date('2030-01-01'),distanceKm:3,durationMinutes:6,monthlyRouteAmount:1234,vehicleType:'AUTO',previewPickup:'Secret home, Manikonda, Hyderabad',previewSchool:'Example School, Narsingi',previewSameCoordinates:false,child:{name:'Private child'},route:{pickupCoordinates:{lat:17.12345,lng:78.12345}}};
 let sql='',params;
 const pool={connect:async()=>({release(){},async query(q,p){if(q.includes('SELECT o.request_id')){sql=q;params=p;return {rows:[model]};}return {rows:[]};}})};
 const driverAuth={authenticate:async token=>({row:token==='approved'?driver:{...driver,status:'pending'}})};
 const direct=createSchoolOfferList(pool,{productionEnabled:true,driverAuth,directSchoolOffers:true,legacyDirectOnly:true,includeRoutePreview:true});
 const legacy=legacyDirectOfferDto((await direct.list('approved'))[0]);
 assert.equal(legacy.route.pickup,'Manikonda');assert.equal(legacy.route.dropoff,'Example School, Narsingi');assert.equal(legacy.route.distanceKm,3);
 assert.doesNotMatch(JSON.stringify(legacy),/Private child|Secret home|pickupCoordinates/);
 assert.match(sql,/o.driver_id=\$1 AND o.driver_ref=\$2/);assert.match(sql,/o.booking_scope=jsonb_build_object/);assert.match(sql,/t.generation=o.generation/);
 assert.deepEqual(params.slice(0,2),[driver._id,driver.driverId]);
 await assert.rejects(direct.list('pending'),{status:403});
 const v1=createSchoolOfferList(pool,{productionEnabled:true,driverAuth,directSchoolOffers:true,includeRoutePreview:true});
 const list=await v1.list('approved');
 assert.deepEqual(list[0].route,{pickup:'Manikonda',dropoff:'Example School, Narsingi'});
 assert.doesNotMatch(JSON.stringify(list),/Private child|Secret home|pickupCoordinates/);
});
