import {S3Client,PutObjectCommand,GetObjectCommand,DeleteObjectCommand} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';
import {v2 as cloudinary} from 'cloudinary';
import sharp from 'sharp';
import {driverDocumentFields} from '../persistence/postgres/driverRegistration.js';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const docs=new Set(driverDocumentFields);
const fail=()=>Object.assign(Error('Protected Captain registration storage unavailable'),{code:'SQL_CAPTAIN_REGISTRATION_STORAGE_INVALID'});
const scope=(reference,field)=>{
 if(typeof reference!=='string')throw fail();
 const profile=field==='profilePhoto';
 if(!profile&&!docs.has(field))throw fail();
 const prefix=profile?'cld-profile://asan/profiles/':'r2://asan/drivers/';
 const suffix=profile?'':'.jpg';
 const id=reference.slice(prefix.length,suffix?-suffix.length:undefined);
 if(!reference.startsWith(prefix)||!reference.endsWith(suffix)||!uuid.test(id))throw fail();
 return {profile,publicId:'asan/profiles/'+id,key:'asan/drivers/'+id+'.jpg'};
};
export function captainRegistrationStorageFromEnvironment(env,{client,sign=getSignedUrl,image=sharp,provider=cloudinary}={}){
 if(!/^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID??'')||!env.R2_BUCKET_NAME||!env.R2_ACCESS_KEY_ID||!env.R2_SECRET_ACCESS_KEY||
 !env.CLOUDINARY_CLOUD_NAME||!env.CLOUDINARY_API_KEY||!env.CLOUDINARY_API_SECRET)throw fail();
 client??=new S3Client({region:'auto',endpoint:'https://'+env.R2_ACCOUNT_ID+'.r2.cloudflarestorage.com',credentials:{accessKeyId:env.R2_ACCESS_KEY_ID,secretAccessKey:env.R2_SECRET_ACCESS_KEY},maxAttempts:2});
 const Bucket=env.R2_BUCKET_NAME;
 const credentials={cloud_name:env.CLOUDINARY_CLOUD_NAME,api_key:env.CLOUDINARY_API_KEY,api_secret:env.CLOUDINARY_API_SECRET,secure:true};
 function reserve({assetId,field}){
  if(!uuid.test(assetId??'')||(!docs.has(field)&&field!=='profilePhoto'))throw fail();
  return field==='profilePhoto'?'cld-profile://asan/profiles/'+assetId:'r2://asan/drivers/'+assetId+'.jpg';
 }
 return Object.freeze({
  reserve,
  async upload({reference,field,buffer,signal}){
   const s=scope(reference,field);
   if(signal?.aborted||!Buffer.isBuffer(buffer)||!buffer.length||buffer.length>10*1024*1024)throw fail();
   const body=await image(buffer,{limitInputPixels:16000000,failOn:'error'}).rotate().resize({width:1800,height:1800,fit:'inside',withoutEnlargement:true}).jpeg({quality:85}).toBuffer();
   if(signal?.aborted)throw fail();
   if(!s.profile){
    await client.send(new PutObjectCommand({Bucket,Key:s.key,Body:body,ContentType:'image/jpeg',CacheControl:'private, no-store'}),{abortSignal:signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)});
    return {reference,accepted:true};
   }
   const uploaded=await new Promise((resolve,reject)=>{
    const stream=provider.uploader.upload_stream({...credentials,public_id:s.publicId,resource_type:'image',type:'upload',format:'jpg',overwrite:false,timeout:30000},(err,value)=>err?reject(fail()):resolve(value));
    stream.on('error',()=>reject(fail()));stream.end(body);
   });
   if(uploaded?.public_id!==s.publicId||typeof uploaded.secure_url!=='string'||!uploaded.secure_url.startsWith('https://res.cloudinary.com/'+env.CLOUDINARY_CLOUD_NAME+'/'))throw fail();
   return {reference,accepted:true,url:uploaded.secure_url,publicId:s.publicId};
  },
  async read({reference,field}){
   const s=scope(reference,field);if(s.profile)throw fail();
   return sign(client,new GetObjectCommand({Bucket,Key:s.key,ResponseCacheControl:'private, no-store'}),{expiresIn:60});
  },
  async remove({reference,field}){
   const s=scope(reference,field);
   if(s.profile){
    const result=await provider.uploader.destroy(s.publicId,{...credentials,resource_type:'image',type:'upload',invalidate:true,timeout:20000});
    if(!['ok','not found'].includes(result?.result))throw fail();
   }else await client.send(new DeleteObjectCommand({Bucket,Key:s.key}),{abortSignal:AbortSignal.timeout(20000)});
  },
 });
}
