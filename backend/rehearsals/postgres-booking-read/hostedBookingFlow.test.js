import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFile} from 'node:fs/promises';
import {createHostedFlow} from './hostedBookingFlow.js';
const account={_id:'507f1f77bcf86cd799439011'};
const conf={ASAN_HOSTED_STAGING:'1',ASAN_SPLIT_MODE:'backend',ASAN_NEON_STAGE_ENABLED:'1',
  RENDER_EXTERNAL_URL:'https://asan-parent-split-api.onrender.com',ASAN_NEON_QA_HOST:'sample-only',ASAN_NEON_QA_PASSWORD:'fixture-only'};

test('a missing test gate or a production service cannot open any database',async()=>{
  for(const env of [{...conf,ASAN_NEON_STAGE_ENABLED:'0'}, {...conf,RENDER_EXTERNAL_URL:'https://asan-driverapp.onrender.com'}]){
    const handler=createHostedFlow({env,open:()=>assert.fail('Database opened without explicit staging enable')});
    assert.equal((await handler(account)).status,503);
  }
});
test('a non-test Parent cannot start hosted rehearsal',async()=>{
  const handler=createHostedFlow({env:conf,open:()=>assert.fail('Database opened for an unverified Parent')});
  assert.equal((await handler({_id:'aaaaaaaaaaaaaaaaaaaaaaaa'})).status,401);
});
test('authorized demo rehearse, always roll back, and return only aggregate results',async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  for(const file of ['schema.sql','renewal-schema.sql']){
    await db.exec(await readFile(new URL(file,import.meta.url),'utf8'));
  }
  await db.exec(`
    CREATE ROLE qa_permission_fixture NOLOGIN;
    GRANT USAGE ON SCHEMA booking_probe TO qa_permission_fixture;
    GRANT SELECT, INSERT, UPDATE, DELETE ON booking_probe.bookings, booking_probe.children, booking_probe.renewal_drivers, booking_probe.renewal_parent_locks TO qa_permission_fixture;
    GRANT SELECT, INSERT, DELETE ON booking_probe.driver_requests, booking_probe.payments TO qa_permission_fixture;
    GRANT UPDATE (visible_projection) ON booking_probe.driver_requests TO qa_permission_fixture;
  `);
  const transaction=fn=>db.transaction(async client=>{
    await client.exec('SET LOCAL ROLE qa_permission_fixture');
    return fn(client);
  });
  const handler=createHostedFlow({env:conf,open:async()=>({query:(...args)=>db.query(...args),close:()=>{},transaction})});
  const result=await handler(account);
  assert.equal(result.status,200);
  assert.equal(result.body.data.checks.length,9);
  assert.equal(result.body.data.recordsRemaining,0);
  assert.equal(result.body.data.gateway,'in-process-simulator');
  assert.ok(!JSON.stringify(result.body).includes(account._id));
});
