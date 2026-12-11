import {createHash,randomUUID} from 'node:crypto';
import {BSON} from 'mongodb';

export const ASAN_DBS=['asan_rides','test'];
const nameOK=n=>typeof n==='string'&&n.length>0&&n.length<=200&&!n.includes('\0')&&!n.startsWith('system.');
const digest=()=>createHash('sha256');
const EJSON=(x)=>BSON.EJSON.stringify(x,{relaxed:false});
const system=new Set(['admin','config','local']);
const sortNames=(a,b)=>a.name<b.name?-1:a.name>b.name?1:0;

export function scopeCheck(names){
  if(!Array.isArray(names)||names.length!==2||[...names].sort().join(',')!==ASAN_DBS.join(','))throw Error('Expected the two named ASAN databases only.');
}
export async function inventory(mongo,names){
  scopeCheck(names);
  const result=[];
  for(const db of [...names].sort()){
    const d=mongo.db(db);
    const rows=(await d.listCollections({},{nameOnly:false}).toArray()).sort(sortNames);
    for(const row of rows){
      if(row.name==='system.views'||row.name==='system.profile')continue;
      if(system.has(db)||!nameOK(row.name)||!['collection','view'].includes(row.type))throw Error('An unexpected collection type needs review.');
      const indexes=row.type==='view'?[]:(await d.collection(row.name).listIndexes().toArray()).sort(sortNames);
      result.push({db,name:row.name,type:row.type,meta:EJSON({options:row.options??{},indexes})});
    }
  }
  if(!result.length)throw Error('No ASAN collections found.');
  return result;
}
export function validBson(b){
  if(!Buffer.isBuffer(b)||b.length<5||b.length>16777216||b.readInt32LE(0)!==b.length||b.at(-1)!==0)throw Error('Invalid BSON document framing.');
}
export async function* capture(mongo,{names=ASAN_DBS,snapshot=true}={}){
  scopeCheck(names);
  const meta=await inventory(mongo,names);
  const session=snapshot?mongo.startSession({snapshot:true}):null;
  let rows=0,bsonBytes=0;
  try{
    yield {t:'start',version:1,id:randomUUID(),startedUtc:new Date().toISOString(),mode:snapshot?'snapshot':'fixture',databases:[...names].sort()};
    for(const c of meta){
      yield {t:'collection',...c};
      const h=digest();let count=0,bytes=0;
      if(c.type==='collection'){
        const col=mongo.db(c.db).collection(c.name);
        const opts=session?{session}:{};
        const expected=await col.countDocuments({},{...opts,maxTimeMS:30000});
        const cursor=col.find({},{...opts,raw:true,sort:{_id:1},batchSize:100,maxTimeMS:30000});
        try{
          for await(const data of cursor){
            if(!(data instanceof Uint8Array))throw Error('Source did not return raw BSON.');
            const record=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
            validBson(record);h.update(record);count++;bytes+=record.length;
            yield {t:'record',b:record.toString('base64')};
          }
        }finally{await cursor.close();}
        if(count!==expected)throw Error('Snapshot count and cursor did not match.');
      }
      rows+=count;bsonBytes+=bytes;
      yield {t:'endCollection',count,bytes,sha:h.digest('hex')};
    }
    if(JSON.stringify(await inventory(mongo,names))!==JSON.stringify(meta))throw Error('Collection definitions changed during capture; retry the whole backup.');
    yield {t:'end',rows,bsonBytes,collections:meta.length,endedUtc:new Date().toISOString()};
  }finally{if(session)await session.endSession();}
}

export function verifyFrames(onDocument=()=>{}){
  let start,end,section,count=0,bytes=0,h,rows=0,bsonBytes=0;
  const collections=[],keys=new Set();
  function accept(f){
    if(!f||typeof f!=='object'||end)throw Error('Unexpected backup frame.');
    if(f.t==='start'&&!start){
      scopeCheck(f.databases);
      if(f.version!==1||!['snapshot','fixture'].includes(f.mode)||!Number.isFinite(Date.parse(f.startedUtc)))throw Error('Invalid backup header.');
      start=f;return;
    }
    if(!start)throw Error('Missing backup header.');
    if(f.t==='collection'&&!section){
      if(!ASAN_DBS.includes(f.db)||!nameOK(f.name)||!['collection','view'].includes(f.type)||typeof f.meta!=='string')throw Error('Invalid backup collection.');
      const meta=BSON.EJSON.parse(f.meta,{relaxed:true});
      if(!meta.options||!Array.isArray(meta.indexes))throw Error('Invalid backup index metadata.');
      const key=f.db+'\0'+f.name;
      if(keys.has(key))throw Error('Duplicate backup collection.');
      keys.add(key);section=f;count=0;bytes=0;h=digest();return;
    }
    if(f.t==='record'&&section?.type==='collection'){
      if(typeof f.b!=='string'||f.b.length>22369624)throw Error('Invalid backup record.');
      const b=Buffer.from(f.b,'base64');
      validBson(b);
      // Reconstruct typed documents, including long integers, binary subtypes and decimals.
      const object=BSON.deserialize(b,{promoteValues:false,promoteLongs:false,bsonRegExp:true,validation:{utf8:true}});
      onDocument(section,object,b);
      h.update(b);count++;bytes+=b.length;return;
    }
    if(f.t==='endCollection'&&section){
      const sha=h.digest('hex');
      if(f.count!==count||f.bytes!==bytes||f.sha!==sha)throw Error('Backup collection verification failed.');
      rows+=count;bsonBytes+=bytes;
      collections.push({...section,count,bytes,sha});section=null;return;
    }
    if(f.t==='end'&&!section&&f.rows===rows&&f.bsonBytes===bsonBytes&&f.collections===collections.length&&Number.isFinite(Date.parse(f.endedUtc))){
      end=f;return;
    }
    throw Error('Unexpected backup frame sequence.');
  }
  function finish(){
    if(!end||!collections.length)throw Error('Backup is incomplete.');
    return {id:start.id,mode:start.mode,startedUtc:start.startedUtc,endedUtc:end.endedUtc,rows,bsonBytes,collections};
  }
  return {accept,finish};
}
