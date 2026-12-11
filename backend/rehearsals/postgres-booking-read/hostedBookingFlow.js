import assert from 'node:assert/strict';
import {openNeonFixture} from './neonFixture.js';
import {rehearsalRowCount,runBookingFlow} from './bookingFlow.js';

const DEMO_IDS=new Set(['507f1f77bcf86cd799439011','507f1f77bcf86cd799439022']);
const APPROVED_RENDER_HOST='asan-parent-split-api.onrender.com';
const finished=Symbol('rollback successful fictional run');

export function createHostedFlow({env=process.env,open=openNeonFixture}={}){
  let working=false;
  return async function runAuthenticatedDemoParent(account){
    if(!account || !DEMO_IDS.has(String(account._id)))return {status:401,body:{success:false,message:'Demo Parent sign-in required.'}};
    let stage;
    try{stage=new URL(env.RENDER_EXTERNAL_URL);}catch{}
    if(env.ASAN_HOSTED_STAGING!=='1' || env.ASAN_SPLIT_MODE!=='backend' ||
       env.ASAN_NEON_STAGE_ENABLED!=='1' ||
       stage?.origin!=='https://'+APPROVED_RENDER_HOST || stage.pathname!=='/' ||
       !env.ASAN_NEON_QA_HOST || !env.ASAN_NEON_QA_PASSWORD) {
      return {status:503,body:{success:false,message:'The private Neon rehearsal is not configured.'}};
    }
    if(working)return {status:409,body:{success:false,message:'One fictional rehearsal is already running.'}};

    working=true;
    let db, result;
    try{
      db=await open({host:env.ASAN_NEON_QA_HOST,password:env.ASAN_NEON_QA_PASSWORD});
      try{
        await db.transaction(async tx=>{
          const lock=(await tx.query('SELECT pg_try_advisory_xact_lock($1::int,$2::int) AS allowed',[3612481,3212])).rows[0].allowed;
          if(!lock)throw new Error('The private QA database is busy');
          assert.equal(await rehearsalRowCount(tx),0);
          result=await runBookingFlow({db:tx,parentId:String(account._id)});
          throw finished;
        });
      } catch(error){if(error!==finished)throw error;}
      assert.equal(await rehearsalRowCount(db),0);
      return {status:200,body:{success:true,data:{...result,recordsRemaining:0,fixtureOnly:true}}};
    }catch(error){
      // Never return database diagnostics, SQL, or credentials in the HTTPS response.
      console.error('Private Neon rehearsal failed:',error?.code ?? error?.name ?? 'unknown');
      return {status:503,body:{success:false,message:'The private Neon rehearsal could not be verified.'}};
    }finally{
      try{if(db)await db.close();}catch{}
      working=false;
    }
  };
}
