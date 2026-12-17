import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {runRenderProduction} from './renderProductionStart.mjs';
import {productionMigrationManifest,stagingMigrationManifest} from './manifest.js';
import {productionCaptureAcl} from './productionCaptureAcl.js';
import {productionPaymentMode} from './productionPaymentMode.js';
assert.equal(productionPaymentMode({ASAN_LIVE_PAYMENTS:'disabled',ASAN_LIVE_PAYMENT_RECOVERY:'disabled'}),'disabled');
assert.throws(()=>productionPaymentMode({ASAN_LIVE_PAYMENTS:'disabled',ASAN_LIVE_PAYMENT_RECOVERY:'enabled'}),{code:'SQL_PRODUCTION_PAYMENT_MODE_REQUIRED'});

const pkg=JSON.parse(await readFile(new URL('../../package.json',import.meta.url)));
assert.equal(pkg.scripts.start,'npm run start:postgres-render');
const stage=await stagingMigrationManifest(), prod=await productionMigrationManifest();
assert.equal(stage.length,9);
assert.equal(prod.length,12);
assert.ok(stage.every((m,i)=>m.digest===prod[i].digest));
assert.equal(prod[10].digest,'424f2f467c2761c74aae3177a661d93320f201883db40e7bba0174eaad574f91');
assert.equal(prod[11].digest,'f3be94d9c6c90054125e43b2dba4924fcddb32f44dfea00b36cc529dd7379be9');
assert.equal(createRequire(import.meta.url)('pg/package.json').version,'8.23.1');
const env={RENDER:'true',RENDER_SERVICE_ID:'srv-candidate-placeholder',ASAN_PRODUCTION_RENDER_SERVICE_ID:'srv-candidate-placeholder',
 IS_PULL_REQUEST:'false',RENDER_SERVICE_TYPE:'web',RENDER_EXTERNAL_URL:'https://asan-driverapp.onrender.com'};
await assert.rejects(runRenderProduction({...env,IS_PULL_REQUEST:'true'}),{code:'SQL_RENDER_RELEASE_WRONG_SERVICE'});
await assert.rejects(runRenderProduction(env),{code:'SQL_PRODUCTION_CUTOVER_HELD'});
const capture=await productionCaptureAcl({query:async(_sql,[params])=>({rows:[{
 checked:JSON.parse(params).length,missing:1,expected_role:true,restricted:true,
}]})});
assert.equal(capture.ready,false);
console.log('Candidate defaults to PostgreSQL; all migration hashes, dependency imports and fail-closed startup gates verified.');
