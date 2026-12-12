import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {test} from 'node:test';
import pg from 'pg';
import {exercisePayments} from './paymentChecks.js';
import {table as records} from './paymentPg.js';
import {startPaymentFixture} from './paymentProviderQa.js';

const host='ep-tiny-shadow-ar4jleuv.c-4.us-west-2.aws.neon.tech';
const database='asan_renewal_qa';
const user='asan_payment_routes_qa_run';

async function ephemeralSecret(){
  const nonce='/'+randomBytes(24).toString('hex');
  const csrf=randomBytes(24).toString('hex');
  let done;
  const submitted=new Promise(resolve=>{done=resolve;});
  const server=createServer(async(req,res)=>{
    const html=(status,content)=>{
      res.writeHead(status,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
        'content-security-policy':"default-src 'none'; frame-ancestors 'none'; form-action 'self'"});
      return res.end('<!doctype html><meta charset="utf-8"><title>ASAN payment and billing QA</title>'+content);
    };
    if(req.headers.host!=='127.0.0.1:'+server.address().port||req.url!==nonce)return html(404,'Not found');
    if(req.method==='GET')return html(200,'<h1>Connect isolated Neon QA</h1><p>Enter the one-time, table-only login password. It is not written to disk.</p><form method="post" autocomplete="off"><input type="hidden" name="csrf" value="'+csrf+'"><label>Temporary Neon QA password <input name="secret" type="password" autocomplete="off" required maxlength="64"></label><button>Run payment and billing checks</button></form>');
    if(req.method!=='POST'||!(req.headers['content-type']??'').startsWith('application/x-www-form-urlencoded'))return html(405,'Not allowed');
    let text='';
    for await(const part of req){text+=part;if(text.length>600)return html(413,'Request too large');}
    const fields=new URLSearchParams(text);
    const sent=fields.get('csrf')??'';
    const pass=fields.get('secret')??'';
    if(!/^[a-f0-9]{48}$/.test(sent)||!timingSafeEqual(Buffer.from(sent),Buffer.from(csrf))||!/^[a-f0-9]{64}$/.test(pass))return html(400,'Private test form required');
    fields.delete('secret');
    html(200,'<h1>Running the checks</h1><p>This test handles fictional payments and bookings only.</p>');
    done(pass);server.close();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  console.log('Private Neon fixture form http://127.0.0.1:'+server.address().port+nonce);
  const expiry=setTimeout(()=>{server.close();done(null);},8*60_000);
  try{return await submitted;}finally{clearTimeout(expiry);}
}

async function openQa(password){
  assert.match(password??'',/^[a-f0-9]{64}$/,'Temporary test password was not accepted');
  const pool=new pg.Pool({host,port:5432,database,user,password,ssl:{rejectUnauthorized:true},enableChannelBinding:true,
    max:14,connectionTimeoutMillis:12000,idleTimeoutMillis:3000,statement_timeout:14000,lock_timeout:14000,application_name:'asan-payment-routes-qa'});
  pool.on('error',()=>{});
  let gate=null, used=false, stage='connect and verify role';
  const counts=async()=> (await pool.query('SELECT (SELECT count(*)::int FROM '+records+') AS records')).rows[0];
  try {
    const {rows:[status]}=await pool.query("SELECT current_database() AS db,current_user AS role,NOT pg_has_role(current_user,'neon_superuser','MEMBER') AS limited,NOT has_schema_privilege(current_user,'booking_probe','USAGE') AS other_tests_private, NOT has_schema_privilege(current_user,'payment_routes_qa','CREATE') AS no_create, EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND rolvaliduntil>clock_timestamp() AND rolvaliduntil<clock_timestamp()+interval '1 hour') AS short_lived");
    stage='permission comparison';
    if(status)console.log('Neon QA privilege check: '+['limited','other_tests_private','no_create','short_lived'].map(field=>field+'='+Boolean(status[field])).join(', '));
    assert.deepEqual(status,{db:database,role:user,limited:true,other_tests_private:true,no_create:true,short_lived:true});
    stage='verify empty scratch tables';
    assert.deepEqual(await counts(),{records:0},'The approved staging schema must be empty');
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
          assert.deepEqual(await counts(),{records:0});
          console.log('Verified the temporary schema contains no test records.');
        }
      }finally{await pool.end();}
    },
  };
}

test('ASAN payment and billing routes on managed Neon', {timeout:12*60_000}, async t=>{
  const useReal=process.env.ASAN_PAYMENT_PROVIDER_QA==='1';
  const fixture=useReal?await startPaymentFixture():null;
  if(fixture) console.log('Private Neon and Razorpay Test Mode form '+fixture.url);
  let db, realProvider=null;
  try {
    if(fixture){
      let values=await fixture.keys;
      assert.ok(values,'Temporary form expired');
      try{db=await openQa(values.password);
        realProvider={...values.gateway,completeCheckout:fixture.completeCheckout};
      }finally{values.password=null;values.gateway=null;values=null;}
    }else{
      let secret=await ephemeralSecret();
      assert.ok(secret,'Temporary form expired');
      try{db=await openQa(secret);}finally{secret=null;}
    }
    await exercisePayments(t,db,{realProvider});
  }finally{
    fixture?.finish();
    if(db)await db.close();
  }
});
