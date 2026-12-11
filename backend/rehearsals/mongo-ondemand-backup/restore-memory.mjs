import {createHash,timingSafeEqual} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {readArchive} from './archive.mjs';
const hash=()=>createHash('sha256');
const key=c=>c.db+'\0'+c.name;
const schema=`
 CREATE SCHEMA restored_archive;
 CREATE TABLE restored_archive.collections (
   n integer PRIMARY KEY, source_db text NOT NULL, source_name text NOT NULL,
   kind text NOT NULL CHECK(kind IN('collection','view')), exact_metadata text NOT NULL,
   UNIQUE(source_db,source_name)
 );
 CREATE TABLE restored_archive.records (
   collection_n integer NOT NULL REFERENCES restored_archive.collections(n),
   ordinal integer NOT NULL CHECK(ordinal>0), bson bytea NOT NULL,
   PRIMARY KEY(collection_n,ordinal)
 );`;

export async function restoreIntoVolatilePostgres({file,pass,expectedSha256}){
  if(!/^[a-f0-9]{64}$/i.test(expectedSha256??''))throw Error('Expected a verified archive hash.');
  const st=await lstat(file);
  if(!st.isFile()||st.isSymbolicLink()||st.size>32*1024*1024)throw Error('Restore needs a small, readable archive file, not a link.');
  const fileHash=hash();
  for await(const chunk of createReadStream(file))fileHash.update(chunk);
  if(!timingSafeEqual(fileHash.digest(),Buffer.from(expectedSha256,'hex')))throw Error('Encrypted archive hash differs from the known snapshot.');
  const bufferMap=new Map();
  let cells=0;
  let db;
  try{
    // Callback runs only after the archive authentication pass has succeeded.
    const report=await readArchive(file,pass,{onDocument:(section,_doc,raw)=>{
      if(!Buffer.isBuffer(raw))throw Error('Raw backup read was not available.');
      if((cells+=raw.length)>32*1024*1024)throw Error('The memory-only restore limit was exceeded.');
      const bucket=bufferMap.get(key(section))??[];
      bucket.push(Buffer.from(raw));
      bufferMap.set(key(section),bucket);
    }});
    db=await PGlite.create('memory://');
    await db.exec(schema);
    await db.transaction(async tx=>{
      for(const [i,c] of report.collections.entries()){
        const n=i+1;
        await tx.query('INSERT INTO restored_archive.collections VALUES ($1,$2,$3,$4,$5)',[n,c.db,c.name,c.type,c.meta]);
        const entries=bufferMap.get(key(c))??[];
        if(entries.length!==c.count)throw Error('Record count was not preserved when loading.');
        for(let offset=0;offset<entries.length;offset+=32){
          const batch=entries.slice(offset,offset+32);
          const packed=batch.map(x=>x.toString('hex'));
          await tx.query("INSERT INTO restored_archive.records SELECT $1, $2::int+j::int, decode(x,'hex') FROM unnest($3::text[]) WITH ORDINALITY AS input(x,j)",[n,offset,packed]);
          packed.fill('');
          for(const b of batch)b.fill(0);
        }
      }
    });
    const namespaces=(await db.query('SELECT * FROM restored_archive.collections ORDER BY n')).rows;
    if(namespaces.length!==report.collections.length)throw Error('Restored namespace count did not match.');
    let rows=0,bytes=0,views=0;
    for(const [i,c] of report.collections.entries()){
      const got=namespaces[i];
      if(got.n!==i+1||got.source_db!==c.db||got.source_name!==c.name||got.kind!==c.type||got.exact_metadata!==c.meta){
        throw Error('Restored namespace metadata changed.');
      }
      if(c.type==='view')views++;
      const aggregate=hash();
      let count=0,length=0;
      for(;;){
        const chunk=await db.query('SELECT bson,ordinal FROM restored_archive.records WHERE collection_n=$1 AND ordinal>$2 ORDER BY ordinal LIMIT 64',[got.n,count]);
        if(!chunk.rows.length)break;
        for(const row of chunk.rows){
          if(row.ordinal!==++count||!(row.bson instanceof Uint8Array))throw Error('Restored ordinal sequence did not match.');
          length+=row.bson.length;
          aggregate.update(row.bson);
          row.bson.fill(0);
        }
      }
      if(count!==c.count||length!==c.bytes||aggregate.digest('hex')!==c.sha)throw Error('Restored document integrity did not match the archive.');
      rows+=count;bytes+=length;
    }
    if(rows!==report.rows||bytes!==report.bsonBytes)throw Error('Restored database totals did not match.');
    return {restore:'memory-only PostgreSQL archive',rows,collections:namespaces.length,bsonBytes:bytes,views,
      metadataVerified:true,exactBsonVerified:true,sourceMode:report.mode};
  }finally{
    for(const entries of bufferMap.values())for(const data of entries)data.fill(0);
    bufferMap.clear();
    await db?.close();
  }
}
