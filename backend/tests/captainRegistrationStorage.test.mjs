import assert from 'node:assert/strict';
import test from 'node:test';
import {Writable} from 'node:stream';
import {captainRegistrationStorageFromEnvironment as create} from '../services/captainRegistrationStorage.js';
const id='12345678-1234-4abc-8def-123456789abc';
const env={R2_ACCOUNT_ID:'a'.repeat(32),R2_BUCKET_NAME:'fixture',R2_ACCESS_KEY_ID:'fixture',R2_SECRET_ACCESS_KEY:'fixture',CLOUDINARY_CLOUD_NAME:'fixture',CLOUDINARY_API_KEY:'fixture',CLOUDINARY_API_SECRET:'fixture'};
function fixture(){
 const calls=[];const provider={uploader:{
  upload_stream(options,callback){calls.push(['profile',options]);return new Writable({write(_c,_e,done){done();},final(done){callback(null,{public_id:options.public_id,secure_url:'https://res.cloudinary.com/fixture/image/upload/'+options.public_id+'.jpg'});done();}});},
  async destroy(publicId,options){calls.push(['destroy',publicId,options]);return {result:'ok'};}
 }};
 const image=()=>({rotate(){return this;},resize(){return this;},jpeg(){return this;},async toBuffer(){return Buffer.from('fixture-jpeg');}});
 const client={async send(command){calls.push([command.constructor.name,command.input]);}};
 const sign=async(_client,command,options)=>{calls.push(['signed',command.input,options]);return 'https://fixture.invalid/signed';};
 return {storage:create(env,{client,sign,image,provider}),calls};
}
test('KYC uses exact reserved private key and short-lived signed read',async()=>{
 const {storage,calls}=fixture();const field='licenseFront',reference=storage.reserve({assetId:id,field});
 assert.equal(reference,'r2://asan/drivers/'+id+'.jpg');
 assert.deepEqual(await storage.upload({field,reference,buffer:Buffer.from('dummy')}),{reference,accepted:true});
 assert.equal(calls[0][0],'PutObjectCommand');assert.equal(calls[0][1].Key,'asan/drivers/'+id+'.jpg');assert.equal(calls[0][1].CacheControl,'private, no-store');assert.equal(calls[0][1].ACL,undefined);
 assert.equal(await storage.read({field,reference}),'https://fixture.invalid/signed');assert.equal(calls[1][2].expiresIn,60);
 await storage.remove({field,reference});assert.equal(calls[2][0],'DeleteObjectCommand');assert.equal(calls[2][1].Key,calls[0][1].Key);
});
test('Profile image uses only exact reserved profile identity',async()=>{
 const {storage,calls}=fixture();const field='profilePhoto',reference=storage.reserve({assetId:id,field});
 assert.equal(reference,'cld-profile://asan/profiles/'+id);
 const receipt=await storage.upload({field,reference,buffer:Buffer.from('dummy')});assert.equal(receipt.publicId,'asan/profiles/'+id);assert.equal(calls[0][1].overwrite,false);
 await assert.rejects(storage.read({field,reference}));await storage.remove({field,reference});assert.equal(calls[1][1],receipt.publicId);
});
test('Rejects arbitrary references, mismatched folders, and missing configuration without contacting providers',async()=>{
 const {storage,calls}=fixture();assert.throws(()=>storage.reserve({assetId:'../other',field:'licenseFront'}));
 await assert.rejects(storage.upload({field:'licenseFront',reference:'r2://asan/trip-photos/'+id+'.jpg',buffer:Buffer.from('dummy')}));
 await assert.rejects(storage.remove({field:'profilePhoto',reference:'r2://asan/drivers/'+id+'.jpg'}));
 const controller=new AbortController();controller.abort();await assert.rejects(storage.upload({field:'idFront',reference:storage.reserve({assetId:id,field:'idFront'}),buffer:Buffer.from('dummy'),signal:controller.signal}));
 assert.equal(calls.length,0);assert.throws(()=>create({...env,R2_ACCESS_KEY_ID:''}));
});
