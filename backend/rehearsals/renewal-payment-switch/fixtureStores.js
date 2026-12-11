import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {PGlite} from '@electric-sql/pglite';
import {MongoClient} from 'mongodb';
import {paymentSnapshotIsValid} from './paymentSwitch.js';

export async function openPg(runId){
  const db=new PGlite();
  await db.exec([
    'CREATE TABLE renewals (id text PRIMARY KEY,version integer NOT NULL,booking jsonb NOT NULL)',
    'CREATE TABLE pending_payment (id text PRIMARY KEY REFERENCES renewals(id),payment jsonb NOT NULL)',
    'CREATE TABLE receipts (id text PRIMARY KEY REFERENCES renewals(id),receipt jsonb NOT NULL)'
  ].join(';'));
  return {
    load:async()=>{
      const result=await db.query(['SELECT r.id AS "runId",r.version AS rev,r.booking,p.payment,s.receipt FROM renewals r',
        'LEFT JOIN pending_payment p USING(id) LEFT JOIN receipts s USING(id) WHERE r.id=$1'].join(' '),[runId]);
      return result.rows[0]??null;
    },
    save:async(previous,row)=>{
      assert.equal(row.runId,runId);
      paymentSnapshotIsValid(row);
      return db.transaction(async tx=>{
        if(previous===null){
          await tx.query('INSERT INTO renewals VALUES ($1,$2,$3)',[runId,row.rev,JSON.stringify(row.booking)]);
        }else{
          const update=await tx.query('UPDATE renewals SET version=$3,booking=$4 WHERE id=$1 AND version=$2 RETURNING id',
            [runId,previous,row.rev,JSON.stringify(row.booking)]);
          assert.equal(update.rows.length,1,'PostgreSQL staging revision changed');
        }
        if(row.payment) await tx.query('INSERT INTO pending_payment VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET payment=EXCLUDED.payment',[runId,JSON.stringify(row.payment)]);
        if(row.receipt) await tx.query('INSERT INTO receipts VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET receipt=EXCLUDED.receipt',[runId,JSON.stringify(row.receipt)]);
      });
    },
    async rowCounts(){
      return (await db.query('SELECT (SELECT count(*)::int FROM renewals) AS bookings,(SELECT count(*)::int FROM pending_payment) AS payments,(SELECT count(*)::int FROM receipts) AS receipts')).rows[0];
    },
    close:()=>db.close()
  };
}

async function freeLoopbackPort(){
  const server=createServer().listen({port:0,host:'127.0.0.1'});
  await once(server,'listening');
  const {port}=server.address();
  await new Promise((r,j)=>server.close(error=>error?j(error):r()));
  return port;
}

export async function openMongo(runId,binary){
  assert.match(runId,/^qa-[a-f0-9-]{36}$/);
  assert.ok(path.isAbsolute(binary),'An absolute path to the isolated test mongod binary is required');
  const root=await realpath(tmpdir());
  const dir=await realpath(await mkdtemp(path.join(root,'asan-payment-qa-')));
  const inside=dir!==root&&path.dirname(dir).toLowerCase()===root.toLowerCase()&&path.basename(dir).startsWith('asan-payment-qa-');
  assert.ok(inside,'Refusing an unexpected scratch path');
  const port=await freeLoopbackPort();
  const proc=spawn(binary,['--dbpath',dir,'--bind_ip','127.0.0.1','--port',String(port),'--setParameter','diagnosticDataCollectionEnabled=false','--setParameter','ttlMonitorEnabled=false'],{stdio:['ignore','pipe','pipe'],windowsHide:true});
  const exit=new Promise(resolve=>{proc.once('exit',resolve);proc.once('error',resolve);});
  let client,lastReason='not ready';
  const trace=[];
  for(const stream of [proc.stdout,proc.stderr])stream.on('data',data=>{
    for(const line of data.toString('utf8').split('\n')){
      try{const item=JSON.parse(line); if(typeof item.msg==='string'){trace.push(item.msg);if(trace.length>5)trace.shift();}}catch{}
    }
  });
  async function close(){
    try{await client?.close();}
    finally {
      if(proc.exitCode===null&&proc.signalCode===null)proc.kill();
      await exit;
      const final=await realpath(dir);
      assert.equal(final,dir,'Scratch path changed');
      await rm(final,{recursive:true,force:true,maxRetries:3,retryDelay:200});
    }
  }
  try{
    for(let i=0;;i++){
      if(i>=30||proc.exitCode!==null)throw Error('Scratch Mongo unavailable ('+lastReason+'); '+trace.join('; '));
      client=new MongoClient('mongodb://127.0.0.1:'+port+'/?directConnection=true',{serverSelectionTimeoutMS:1600});
      try{const srv=await client.db('admin').command({serverStatus:1}); assert.equal(Number(srv.pid),proc.pid,'The loopback listener is not our scratch Mongo process');break;}
      catch(e){if(e.code==='ERR_ASSERTION')throw e;lastReason=e.code??e.name;await client.close();await sleep(500);}
    }
    const coll=client.db('asan_payment_fixture').collection('renewals');
    return {
      load:()=>coll.findOne({_id:runId},{projection:{_id:0}}),
      save:async(previous,row)=>{
        assert.equal(row.runId,runId);
        paymentSnapshotIsValid(row);
        if(previous===null){await coll.insertOne({_id:runId,...row});return;}
        const changed=await coll.replaceOne({_id:runId,rev:previous},{_id:runId,...row});
        assert.equal(changed.matchedCount,1,'Mongo staging revision changed');
      },
      async rowCounts(){
        return {bookings:await coll.countDocuments({_id:runId}),
          payments:await coll.countDocuments({_id:runId,payment:{$ne:null}}),
          receipts:await coll.countDocuments({_id:runId,receipt:{$ne:null}})};
      },
      close
    };
  }catch(error){await close();throw error;}
}
