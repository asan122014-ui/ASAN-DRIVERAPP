import assert from 'node:assert/strict';
import pg from 'pg';

const schema='auth_tracking_probe';
const role='asan_auth_tracking_run';
const database='asan_renewal_qa';
const target='ep-tiny-shadow-ar4jleuv.c-4.us-west-2.aws.neon.tech';
const tables=['accounts','bookings','challenges','children','invoices','locations','sessions','trips'];
const tableRefs=tables.map(t=>schema+'.'+t);

export async function openManagedFixture({host,password}){
  assert.equal(host,target,'Only the established private ASAN Renewal QA endpoint is allowed');
  assert.ok(password,'Use a one-time test credential');
  const pool=new pg.Pool({
    host,database,user:role,password,
    ssl:{rejectUnauthorized:true},enableChannelBinding:true,
    application_name:'asan-auth-tracking-rehearsal',
    max:12,connectionTimeoutMillis:20_000,statement_timeout:20_000
  });
  pool.on('error',error=>process.stderr.write('Idle test connection ended: '+(error.code??error.name)+'\n'));
  let gate=null;
  async function assertEmpty(){
    const result=await pool.query('SELECT '+tableRefs.map(t=>'NOT EXISTS(SELECT 1 FROM '+t+')').join(' AND ')+' AS empty');
    assert.equal(result.rows[0].empty,true,'Scratch tables must be empty');
  }
  try{
    const result=await pool.query([
      "SELECT current_database() AS db,current_user AS role,current_setting('server_version_num')::int AS version,",
      "has_database_privilege(current_database(),'CREATE') AS db_create,has_schema_privilege($1,'CREATE') AS schema_create,",
      "pg_has_role(current_user,'neon_superuser','member') AS elevated,",
      "ARRAY(SELECT c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace",
      "WHERE n.nspname=$1 AND c.relkind='r' ORDER BY c.relname) AS tables,",
      "ARRAY(SELECT n.nspname::text||'.'||c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace",
      "WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname NOT IN ('information_schema',$1) AND c.relkind IN ('r','p','m','v','f')",
      "AND has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')) AS other_access"
    ].join(' '),[schema]);
    const s=result.rows[0];
    assert.equal(s.db,database);assert.equal(s.role,role);
    assert.equal(s.db_create,false);assert.equal(s.schema_create,false);assert.equal(s.elevated,false);
    assert.deepEqual(s.tables,tables);assert.deepEqual(s.other_access,[]);
    await assertEmpty();
    process.stdout.write('Verified isolated test schema on managed PostgreSQL '+Math.trunc(s.version/10000)+'\n');
  }catch(error){await pool.end();throw error;}

  return {
    async query(sql,args){
      const active=gate;
      if(!active || !sql.startsWith(active.prefix))return pool.query(sql,args);
      const client=await pool.connect();
      try{
        const pid=(await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        active.pids.add(pid);
        if(active.pids.size===active.size)active.release();
        await active.ready;
        return await client.query(sql,args);
      }finally{client.release();}
    },
    async race(prefix,size,fn){
      assert.equal(gate,null);
      const pids=new Set();
      let release,abort;
      const ready=new Promise((resolve,reject)=>{release=resolve;abort=reject;});
      ready.catch(()=>{});
      const timeout=setTimeout(()=>abort(new Error('Timed out waiting for independent PostgreSQL connections')),25_000);
      gate={prefix,size,pids,ready,release};
      try{
        const results=await fn();
        assert.equal(pids.size,size);
        process.stdout.write('Verified '+size+' separate PostgreSQL connections at the same write barrier\n');
        return results;
      }finally{
        clearTimeout(timeout);abort(new Error('Test barrier closed'));gate=null;
      }
    },
    assertEmpty,
    close:()=>pool.end(),
  };
}
