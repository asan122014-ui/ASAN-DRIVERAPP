import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BSON,MongoClient,ObjectId,Decimal128,Long,Binary} from 'mongodb';
import {connect as socketConnect,createServer} from 'node:net';
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createBackup,readArchive} from './archive.mjs';
const sample=Buffer.from('synthetic QA passphrase for the restore check');
const parent=new ObjectId(),child=new ObjectId();
const entries={asan_rides:{payments:[{_id:new ObjectId(),parentId:parent,fee:Decimal128.fromString('845.10'),receipt:Long.fromString('9007199254740999')}],
  docs:[{_id:'synthetic',value:new Binary(Buffer.from([0,1,255]))}]},
 test:{parents:[{_id:parent,display:'Sample Parent'}],children:[{_id:child,parentId:parent,updatedAt:new Date('2026-12-01T00:00:00Z')}],empty:[]}};
const idx=[{key:{_id:1},name:'_id_'}];
function fixtures({mismatch=false}={}){
 return {db:db=>({
  listCollections:()=>({toArray:async()=>Object.keys(entries[db]).map(name=>({name,type:'collection'}))}),
  collection:name=>({listIndexes:()=>({toArray:async()=>idx}),
    countDocuments:async()=>entries[db][name].length+(mismatch&&name==='parents'?1:0),
    find:()=>({async *[Symbol.asyncIterator](){for(const d of entries[db][name])yield BSON.serialize(d);},async close(){}})})
 })};
}
async function temp(t){
 const base=await realpath(tmpdir());
 const dir=await mkdtemp(path.join(base,'asan-backup-synthetic-'));
 t.after(async()=>{
  const resolved=await realpath(dir).catch(()=>null);
  if(resolved&&path.dirname(resolved)===base&&path.basename(resolved).startsWith('asan-backup-synthetic-'))await rm(resolved,{recursive:true,force:true});
 });
 return dir;
}
test('encrypts a backup, checks every BSON record, and rejects tampering before emitting anything',async t=>{
 const folder=await temp(t),file=path.join(folder,'example.asanbk');
 const result=await createBackup({mongo:fixtures(),file,pass:sample,options:{snapshot:false}});
 assert.equal(result.report.rows,4);assert.equal(result.report.collections.length,5);
 assert.ok(result.bytes>100);
 const full=await readFile(file);
 assert.equal(full.includes(Buffer.from('Sample Parent')),false);
 const docs=[];
 const check=await readArchive(file,sample,{onDocument:(section,record)=>docs.push({section,record})});
 assert.deepEqual(check.collections.map(c=>c.sha),result.report.collections.map(c=>c.sha));
 assert.equal(docs.find(x=>x.section.name==='children').record.parentId.toHexString(),parent.toHexString());
 assert.equal(docs.find(x=>x.section.name==='payments').record.fee.toString(),'845.10');
 assert.equal(docs.find(x=>x.section.name==='payments').record.receipt.toString(),'9007199254740999');
 full[full.length-17]^=1;
 const corrupted=path.join(folder,'corrupted.asanbk');
 await writeFile(corrupted,full);
 let emitted=0;
 await assert.rejects(readArchive(corrupted,sample,{onDocument:()=>emitted++}));
 await assert.rejects(readArchive(file,Buffer.from('different test passphrase not the real one'),{onDocument:()=>emitted++}));
 assert.equal(emitted,0);
});
test('count mismatch never publishes an encrypted file',async t=>{
 const folder=await temp(t),file=path.join(folder,'mismatch.asanbk');
 await assert.rejects(createBackup({mongo:fixtures({mismatch:true}),file,pass:sample,options:{snapshot:false}}),/count/);
 await assert.rejects(readFile(file),e=>e.code==='ENOENT');
});
test('never replaces an existing backup',async t=>{
 const folder=await temp(t),file=path.join(folder,'existing.asanbk');
 await writeFile(file,'existing copy');
 await assert.rejects(createBackup({mongo:fixtures(),file,pass:sample,options:{snapshot:false}}),e=>e.code==='EEXIST');
 assert.equal(await readFile(file,'utf8'),'existing copy');
});
async function freePort(){
 const server=createServer();
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=server.address().port;
 await new Promise(resolve=>server.close(resolve));
 return port;
}
async function localMongo(folder,binary,replica){
 await mkdir(folder);
 const port=await freePort();
 const args=['--bind_ip','127.0.0.1','--port',String(port),'--dbpath',folder,
 '--setParameter','diagnosticDataCollectionEnabled=false','--setParameter','ttlMonitorEnabled=false'];
 if(replica)args.push('--replSet','asanBackupTest');
 const proc=spawn(binary,args,{stdio:'ignore',windowsHide:true});
 const client=new MongoClient('mongodb://127.0.0.1:'+port+'/?directConnection=true',{serverSelectionTimeoutMS:1400});
 try{
  let up=false;
  for(let n=0;n<15&&!up;n++){
    if(proc.exitCode!==null)throw Error('Scratch MongoDB did not start.');
    try{await client.db('admin').command({ping:1});up=true;}catch{await new Promise(r=>setTimeout(r,250));}
  }
  assert.ok(up,'Scratch MongoDB ready');
  if(replica){
    await client.db('admin').command({replSetInitiate:{_id:'asanBackupTest',members:[{_id:0,host:'127.0.0.1:'+port}]}});
    let primary=false;
    for(let n=0;n<60&&!primary;n++){
      try{primary=(await client.db('admin').command({hello:1})).isWritablePrimary;}catch{}
      if(!primary)await new Promise(r=>setTimeout(r,300));
    }
    assert.ok(primary,'Scratch replica ready for snapshot reads');
  }
  return {client,async close(){await client.close();if(proc.exitCode===null){const exited=once(proc,'exit');proc.kill();await exited;}}};
 }catch(e){await client.close();if(proc.exitCode===null)proc.kill();throw e;}
}
test('takes a real MongoDB snapshot and restores fake data into an independent local MongoDB instance',
 {skip:!process.env.ASAN_TEST_MONGOD,timeout:90000},async t=>{
 const folder=await temp(t),binary=process.env.ASAN_TEST_MONGOD;
 if(!path.isAbsolute(binary))throw Error('Expect a trusted local MongoDB binary.');
 const from=await localMongo(path.join(folder,'source'),binary,true);
 let to;
 try{
  to=await localMongo(path.join(folder,'restored'),binary,false);
  for(const [db,colls] of Object.entries(entries))for(const [col,rows] of Object.entries(colls)){
    const colRef=await from.client.db(db).createCollection(col);
    if(rows.length)await colRef.insertMany(rows);
  }
  await from.client.db('test').collection('children').createIndex({parentId:1},{name:'parent_reference'});
  await from.client.db('test').createCollection('children_view',{viewOn:'children',pipeline:[]});
  const file=path.join(folder,'restore-verified.asanbk');
  const pack=await createBackup({mongo:from.client,file,pass:sample});
  const byNs=new Map();
  const verified=await readArchive(file,sample,{onDocument:(c,d)=>{
    const ns=c.db+'.'+c.name;
    const docs=byNs.get(ns)??[];docs.push(d);byNs.set(ns,docs);
  }});
  assert.equal(verified.rows,4);assert.equal(verified.mode,'snapshot');assert.equal(verified.collections.length,6);
  for(const c of verified.collections.filter(c=>c.type==='collection')){
    const meta=BSON.EJSON.parse(c.meta);
    const col=await to.client.db(c.db).createCollection(c.name,meta.options);
    const records=byNs.get(c.db+'.'+c.name)??[];
    if(records.length)await col.insertMany(records);
    for(const {key,name} of meta.indexes.filter(i=>i.name!=='_id_'))await col.createIndex(key,{name});
  }
  for(const c of verified.collections.filter(c=>c.type==='view'))await to.client.db(c.db).createCollection(c.name,BSON.EJSON.parse(c.meta).options);
  const second=await createBackup({mongo:to.client,file:path.join(folder,'restored.asanbk'),pass:sample,options:{snapshot:false}});
  assert.deepEqual(second.report.collections.map(c=>[c.db,c.name,c.type,c.count,c.sha]),pack.report.collections.map(c=>[c.db,c.name,c.type,c.count,c.sha]));
  assert.ok((await to.client.db('test').collection('children').listIndexes().toArray()).some(i=>i.name==='parent_reference'));
  assert.equal(await to.client.db('test').collection('children_view').countDocuments(),1);
 }finally{await to?.close();await from.close();}
});
