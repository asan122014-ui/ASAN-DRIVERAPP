import {promisify} from 'node:util';
import {createCipheriv,createDecipheriv,randomBytes,randomUUID,scrypt} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {appendFile,link,open,rm,stat,writeFile} from 'node:fs/promises';
import {createGzip,createGunzip} from 'node:zlib';
import {Readable,Transform,Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createInterface} from 'node:readline';
import {capture,verifyFrames} from './snapshot.mjs';
const magic=Buffer.from('ASANBK01'), saltN=32, ivN=12, tagN=16;
const headN=magic.length+saltN+ivN;
const maxPayload=384*1024*1024;
const derive=promisify(scrypt);

function keyMaterial(pass){
  if(!Buffer.isBuffer(pass)||pass.length<20||pass.length>256)throw Error('Use a separate recovery passphrase of at least 20 bytes.');
}
async function aesKey(pass,salt){
  keyMaterial(pass);
  return derive(pass,salt,32,{N:131072,r:8,p:1,maxmem:220*1024*1024});
}
function bounded(){
  let n=0;
  return new Transform({transform(chunk,_enc,callback){
    n+=chunk.length;
    if(n>maxPayload)return callback(new Error('Backup exceeded the safety limit.'));
    callback(null,chunk);
  }});
}
function slicedHeader(head){return {salt:head.subarray(magic.length,magic.length+saltN),iv:head.subarray(magic.length+saltN)};}
async function encrypt(mongo,part,pass,options){
  const header=Buffer.concat([magic,randomBytes(saltN),randomBytes(ivN)]);
  const {salt,iv}=slicedHeader(header), key=await aesKey(pass,salt);
  try{
    const cipher=createCipheriv('aes-256-gcm',key,iv,{authTagLength:tagN});
    cipher.setAAD(header);
    const lines=async function*(){for await(const f of capture(mongo,options))yield JSON.stringify(f)+'\n';};
    await writeFile(part,header,{flag:'wx',mode:0o600});
    await pipeline(Readable.from(lines()),bounded(),createGzip({level:6}),cipher,createWriteStream(part,{flags:'a',mode:0o600}));
    await appendFile(part,cipher.getAuthTag());
    const handle=await open(part,'r+');
    try{await handle.sync();}finally{await handle.close();}
  }finally{key.fill(0);}
}
export async function readArchive(file,pass,{onDocument}={}){
  const fd=await open(file,'r');
  let key;
  try{
    const size=(await fd.stat()).size;
    if(size<headN+tagN+1||size>maxPayload+1024*1024)throw Error('Invalid backup file size.');
    const header=Buffer.alloc(headN),tag=Buffer.alloc(tagN);
    await fd.read(header,0,headN,0);
    await fd.read(tag,0,tagN,size-tagN);
    if(!header.subarray(0,magic.length).equals(magic))throw Error('Invalid backup format.');
    const {salt,iv}=slicedHeader(header);
    key=await aesKey(pass,salt);
    const decipher=createDecipheriv('aes-256-gcm',key,iv,{authTagLength:tagN});
    decipher.setAAD(header);decipher.setAuthTag(tag);
    // Authentication is a separate pass. No record/export/restore callback runs before it succeeds.
    await pipeline(fd.createReadStream({start:headN,end:size-tagN-1,autoClose:false}),decipher,new Writable({write(_chunk,_encoding,callback){callback();}}));
    const decode=createDecipheriv('aes-256-gcm',key,iv,{authTagLength:tagN});
    decode.setAAD(header);decode.setAuthTag(tag);
    const output=bounded();
    const work=pipeline(fd.createReadStream({start:headN,end:size-tagN-1,autoClose:false}),decode,createGunzip(),output);
    work.catch(()=>{});
    const rl=createInterface({input:output,crlfDelay:Infinity});
    const validation=verifyFrames(onDocument);
    try{
      for await(const line of rl){
        if(line.length>24000000)throw Error('Backup frame exceeds maximum length.');
        validation.accept(JSON.parse(line));
      }
      await work;
      return validation.finish();
    }finally{rl.close();output.destroy();await work.catch(()=>{});}
  }finally{key?.fill(0);await fd.close();}
}
export async function createBackup({mongo,file,pass,options}){
  const part=file+'.partial-'+randomUUID();
  try{
    await encrypt(mongo,part,pass,options);
    const report=await readArchive(part,pass);
    // Exclusive atomic publication: never replaces a backup with the same path.
    await link(part,file);
    return {file,bytes:(await stat(file)).size,report};
  }finally{await rm(part,{force:true});}
}
