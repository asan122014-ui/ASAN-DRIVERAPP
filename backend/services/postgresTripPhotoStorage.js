import {randomUUID} from 'node:crypto';
import {S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';
import sharp from 'sharp';

export function postgresTripPhotoStorageFromEnvironment(env) {
 const origin=new URL(env.ASAN_TRIP_PHOTO_API_ORIGIN);
 if(origin.protocol!=='https:'||origin.origin!==env.ASAN_TRIP_PHOTO_API_ORIGIN||
   !/^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID??'')||!env.R2_BUCKET_NAME||
   !env.R2_ACCESS_KEY_ID||!env.R2_SECRET_ACCESS_KEY)throw new Error('Protected trip photo configuration is incomplete');
 const client=new S3Client({
  region:'auto',endpoint:'https://'+env.R2_ACCOUNT_ID+'.r2.cloudflarestorage.com',
  credentials:{accessKeyId:env.R2_ACCESS_KEY_ID,secretAccessKey:env.R2_SECRET_ACCESS_KEY},
 });
 const Bucket=env.R2_BUCKET_NAME;
 const prefix=({tripId,runId,type})=>{
  if(!/^[a-f0-9]{24}$/.test(tripId)||!/^[a-f0-9]{24}$/.test(runId)||!['morning','afternoon'].includes(type))throw new Error('Invalid trip photo scope');
  return `asan/trip-photos/${runId}/${tripId}/${type}/`;
 };
 const key=scope=>{
  const start=prefix(scope),suffix=scope.publicId?.slice(start.length);
  if(!scope.publicId?.startsWith(start)||!/^[a-f0-9-]{36}\.jpg$/.test(suffix??''))throw new Error('Invalid trip photo reference');
  return scope.publicId;
 };
 return {
  async upload({buffer,signal,...scope}){
   const Key=prefix(scope)+randomUUID()+'.jpg';
   const Body=await sharp(buffer,{limitInputPixels:16000000,failOn:'error'}).rotate().resize({width:1600,withoutEnlargement:true}).jpeg({quality:85}).toBuffer();
   await client.send(new PutObjectCommand({Bucket,Key,Body,ContentType:'image/jpeg',CacheControl:'private, no-store'}),{abortSignal:signal});
   const direction=scope.type==='morning'?'morning-drop':'afternoon-pickup';
   return {...scope,private:true,publicId:Key,imageUrl:`${origin.origin}/api/trip/photo/${direction}/${scope.tripId}`};
  },
  async read(scope){
   return getSignedUrl(client,new GetObjectCommand({Bucket,Key:key(scope),ResponseCacheControl:'private, no-store'}),{expiresIn:60});
  },
  async remove(scope){
   await client.send(new DeleteObjectCommand({Bucket,Key:key(scope)}),{abortSignal:AbortSignal.timeout(10000)});
  },
 };
}
