import test from 'node:test';
import assert from 'node:assert/strict';
import {instituteBridgeManifest,verifyInstituteBridgeHistory,cashfreeMigrationPin,schoolRenewalMigrationPin} from '../runtime/postgres/instituteBridgeLedger.js';
test('release preserves exact 23-entry history and accepts only the pinned 24 and 25 successors',async()=>{
 const m=await instituteBridgeManifest();
 const rows=k=>m[k].map(([ordinal,name,digest])=>({ordinal,name,digest}));
 const old=rows('manualWallet'),renewal=rows('schoolRenewals'),cashfree=rows('cashfree');
 assert.deepEqual(cashfree.slice(0,23),old);assert.deepEqual(cashfree.slice(0,24),renewal);
 assert.deepEqual(renewal.at(-1),schoolRenewalMigrationPin);assert.deepEqual(cashfree.at(-1),cashfreeMigrationPin);
 assert.equal(await verifyInstituteBridgeHistory(old),'manual-wallet-23');
 assert.equal(await verifyInstituteBridgeHistory(renewal),'school-renewals-24');
 assert.equal(await verifyInstituteBridgeHistory(cashfree),'cashfree-25');
 for(const corrupt of [[...cashfree.slice(0,24),{...cashfree[24],digest:'a'.repeat(64)}],[...cashfree.slice(0,23),cashfree[24]],cashfree.slice(0,22).concat(cashfree.slice(23))])
  await assert.rejects(verifyInstituteBridgeHistory(corrupt),{code:'SQL_STAGING_MIGRATION_DIGEST_MISMATCH'});
});
