import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {BSON,ObjectId,Decimal128,Long} from 'mongodb';
import {createBackup} from './archive.mjs';
import {restoreIntoVolatilePostgres} from './restore-memory.mjs';
const rootId=new ObjectId();
const sample={asan_rides:{payments:[{_id:new ObjectId(),parentId:rootId,paise:Long.fromString('9007199254749999'),total:Decimal128.fromString('500.25')}]},
 test:{parents:[{_id:rootId,name:'Synthetic sample'}]}};
function fakeMongo(){
 return {db:n=>({
  listCollections:()=>({toArray:async()=>Object.keys(sample[n]).map(name=>({name,type:'collection'})).concat(n==='test'?[{name:'parent_view',type:'view',options:{viewOn:'parents',pipeline:[]}}]:[])}),
  collection:c=>({listIndexes:()=>({toArray:async()=>[{key:{_id:1},name:'_id_'}]}),countDocuments:async()=>sample[n][c].length,
    find:()=>({async *[Symbol.asyncIterator](){for(const d of sample[n][c])yield BSON.serialize(d);},async close(){}})})
 })};
}
test('restores encrypted test data into memory-only PostgreSQL with exact BSON and view metadata',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'asan-memory-restore-'));
  const archive=path.join(dir,'synthetic.asanbk');
  const pass=Buffer.from('separate test-only recovery passphrase');
  try{
    await createBackup({mongo:fakeMongo(),file:archive,pass,options:{snapshot:false}});
    const h=createHash('sha256');for await(const c of createReadStream(archive))h.update(c);
    const expectedSha256=h.digest('hex');
    await assert.rejects(restoreIntoVolatilePostgres({file:archive,pass,expectedSha256:'0'.repeat(64)}),/hash differs/);
    const report=await restoreIntoVolatilePostgres({file:archive,pass,expectedSha256});
    assert.equal(report.rows,2);assert.equal(report.collections,3);assert.equal(report.views,1);
    assert.equal(report.metadataVerified,true);assert.equal(report.exactBsonVerified,true);
  }finally{pass.fill(0);await rm(archive,{force:true});await rmdir(dir);}
});
