import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {test} from 'node:test';
import pg from 'pg';
import {exerciseRush} from './pickupRushChecks.js';

const host='ep-tiny-shadow-ar4jleuv.c-4.us-west-2.aws.neon.tech';
const database='asan_renewal_qa';
const user='asan_pickup_rush_qa_run';
const schema='booking_routes_qa';
const records=schema+'.records', locks=schema+'.parent_locks';

const claim='0000000000000000000000ee';

async function openQa(password){
  assert.match(password??'',/^[a-f0-9]{64}$/,'Temporary test password was not accepted');
  const pool=new pg.Pool({host,port:5432,database,user,password,ssl:{rejectUnauthorized:true},enableChannelBinding:true,
    max:8,connectionTimeoutMillis:12000,idleTimeoutMillis:3000,statement_timeout:16000,lock_timeout:16000,application_name:'asan-pickup-rush-oregon-qa'});
  pool.on('error',()=>{});
  let gate=null, used=false, stage='connect and verify role';
  const counts=async()=> (await pool.query('SELECT (SELECT count(*)::int FROM '+records+') AS records,(SELECT count(*)::int FROM '+locks+') AS locks')).rows[0];
  try {
    const {rows:[status]}=await pool.query("SELECT current_database() AS db,current_user AS role,NOT pg_has_role(current_user,'neon_superuser','MEMBER') AS limited,NOT has_schema_privilege(current_user,'booking_probe','USAGE') AS other_tests_private, NOT has_schema_privilege(current_user,'booking_routes_qa','CREATE') AS no_create, EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND rolvaliduntil>clock_timestamp() AND rolvaliduntil<clock_timestamp()+interval '1 hour') AS short_lived");
    stage='permission comparison';
    if(status)console.log('Neon QA privilege check: '+['limited','other_tests_private','no_create','short_lived'].map(field=>field+'='+Boolean(status[field])).join(', '));
    assert.deepEqual(status,{db:database,role:user,limited:true,other_tests_private:true,no_create:true,short_lived:true});
    stage='verify empty scratch tables';
    assert.deepEqual(await counts(),{records:0,locks:0},'The approved staging schema must be empty');
    stage='claim this one-time run';
    assert.equal((await pool.query('INSERT INTO '+locks+'(parent_id) VALUES($1) ON CONFLICT DO NOTHING RETURNING parent_id',[claim])).rowCount,1);
    stage='warm same-region timing';
    const client=await pool.connect(), samples=[];
    try{
      await client.query('SELECT 1');
      for(let i=0;i<16;i++){const then=performance.now();await client.query('SELECT 1');samples.push(performance.now()-then);}
    }finally{client.release();}
    samples.sort((a,b)=>a-b);
    console.log('PICKUP_QA_RTT '+JSON.stringify({count:samples.length,medianMs:Math.round(samples[7]*10)/10,p95Ms:Math.round(samples[15]*10)/10}));
  }catch(error){
    const code=typeof error.code==='string'&&/^(?:[0-9A-Z]{5}|[A-Z_]{6,55})$/.test(error.code)?error.code:'unclassified';
    await pool.end();
    throw Error('Managed Neon preflight failed: '+stage+' ('+code+').');
  }

  return {
    query:(sql,values)=>{used=true;return pool.query(sql,values);},
    async transaction(work){
      const client=await pool.connect();
      let failure;
      try{
        await client.query('BEGIN');
        if(gate){
          const {rows:[p]}=await client.query('SELECT pg_backend_pid() AS pid');
          await gate.add(p.pid);
        }
        const output=await work(client);
        await client.query('COMMIT');
        return output;
      }catch(e){
        try{await client.query('ROLLBACK');}catch(e2){failure=e2;}
        throw e;
      }finally{client.release(failure);}
    },
    async race(size,run){
      assert.equal(gate,null);
      const pids=new Set();
      let unlock,abort;
      const barrier=new Promise((r,j)=>{unlock=r;abort=j;});
      barrier.catch(()=>{});
      const timer=setTimeout(()=>abort(Error('Concurrent Neon connections did not all arrive.')),20000);
      gate={async add(pid){pids.add(pid);if(pids.size===size)unlock();return barrier;}};
      try{
        const result=await run();
        assert.equal(pids.size,size,'Expected distinct PostgreSQL backends');
        console.log('Verified '+pids.size+' independent Neon connections.');
        return result;
      }finally{clearTimeout(timer);gate=null;abort(Error('QA race ended.'));}
    },
    async close(){
      try{
        if(used){
          await pool.query('DELETE FROM '+records);
          await pool.query('DELETE FROM '+locks+' WHERE parent_id<>$1',[claim]);
          assert.deepEqual(await counts(),{records:0,locks:1});
          console.log('Verified the temporary schema contains no test records.');
        }
      }finally{await pool.end();}
    },
  };
}

test('Full School ride and bounded pickup traffic on managed Neon', {timeout:12*60_000}, async t=>{
  let secret=process.env.ASAN_PICKUP_INTERNAL_PASSWORD;
  delete process.env.ASAN_PICKUP_INTERNAL_PASSWORD;
  assert.ok(secret,'Oregon fixture only');
  let db;
  try{db=await openQa(secret);}finally{secret=null;}
  try{await exerciseRush(t,db);}finally{await db.close();}
});
