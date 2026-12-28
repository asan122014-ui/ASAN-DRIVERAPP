import test from 'node:test';
import assert from 'node:assert/strict';
import {instituteBridgeManifest,verifyInstituteBridgeHistory} from '../runtime/postgres/instituteBridgeLedger.js';
import {nearbyDispatchMode,assertNearbyDispatchAcl} from '../runtime/postgres/nearbyDispatchWorker.js';
import {assertSchoolOfferReleaseHistory} from '../runtime/postgres/schoolOfferRelease.js';
test('nearby dispatch remains off by default; migration 027 follows exact ledger and requires reviewed flags',async()=>{
 const m=await instituteBridgeManifest();
 const rows=m.nearbyCaptainDispatch.map(([ordinal,name,digest])=>({ordinal,name,digest}));
 assert.equal(rows.length,22);
 assert.equal(await verifyInstituteBridgeHistory(rows),'nearby-captain-dispatch-22');
 assert.equal(await verifyInstituteBridgeHistory(rows.slice(0,21)),'daily-ride-attendance-21');
 await assert.rejects(verifyInstituteBridgeHistory([...rows.slice(0,21),{...rows[21],digest:'0'.repeat(64)}]));
 assert.equal(await assertSchoolOfferReleaseHistory({query:async()=>({rows})},{directSchoolOffers:true}),'nearby-captain-dispatch-22');
 assert.equal(nearbyDispatchMode({}),false);
 assert.throws(()=>nearbyDispatchMode({ASAN_NEARBY_CAPTAIN_DISPATCH:'enabled'}));
 assert.equal(nearbyDispatchMode({ASAN_NEARBY_CAPTAIN_DISPATCH:'enabled',ASAN_SCHOOL_OFFERS:'enabled',ASAN_DIRECT_SCHOOL_OFFERS:'enabled'}),true);
 await assert.rejects(assertNearbyDispatchAcl({query:async()=>({rows:[{ready:false}]})}));
 await assertNearbyDispatchAcl({query:async()=>({rows:[{ready:true}]})});
});
