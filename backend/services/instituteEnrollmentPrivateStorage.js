// REVIEW CANDIDATE ONLY. No live client, credentials, route, or runtime wiring here.
import {createHash} from 'node:crypto';

const hexId=/^[a-f0-9]{24}$/;
const endpointPattern=/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/;
const bucketPattern=/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const tokenPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const fields=new Set(['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack']);
const matches=(re,x)=>typeof x==='string'&&re.test(x);
const unavailable=()=>Object.assign(new Error('Protected document upload is temporarily unavailable.'),{status:503});
const invalid=()=>Object.assign(new Error('Choose a valid document image.'),{status:400});
const digest=value=>createHash('sha256').update(value).digest('hex');

export function createInstituteConditionalUpload({
 store,S3Client,PutObjectCommand,endpoint,bucket,credentialsProvider
}={}){
 if(!['reserve','claim','finalizeVerifiedUpload'].every(key=>typeof store?.[key]==='function')
  ||typeof S3Client!=='function'||typeof PutObjectCommand!=='function'
  ||!matches(endpointPattern,endpoint)||!matches(bucketPattern,bucket)
  ||typeof credentialsProvider!=='function')throw new TypeError('Trusted private R2 client configuration required.');

 // Dedicated client. Never reuse the project's default R2 client (three attempts).
 const client=new S3Client({endpoint,region:'auto',forcePathStyle:true,followRegionRedirects:false,
  maxAttempts:1,retryMode:'standard',requestChecksumCalculation:'WHEN_REQUIRED',credentials:credentialsProvider});
 if(typeof client.send!=='function')throw new TypeError('Trusted private R2 client required.');

 async function upload({token,field,jpeg,name,signal}={}){
  if(typeof token!=='string'||!token||token.length>8192||!fields.has(field)
    ||typeof name!=='string'||name.length>150||!name.trim()||!/^[^\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]+$/u.test(name)
    ||!Buffer.isBuffer(jpeg)||jpeg.length<4||jpeg.length>5*1024*1024
    ||jpeg[0]!==255||jpeg[1]!==216||jpeg[jpeg.length-2]!==255||jpeg[jpeg.length-1]!==217
    ||(signal!==undefined&&!(signal instanceof AbortSignal)))throw invalid();
  if(signal?.aborted)throw unavailable();
  name=name.trim();
  const body=Buffer.from(jpeg); // Trusted HTTP caller decodes/re-encodes; framing is defense in depth.
  const reserved=await store.reserve(token,{field});
  if(reserved?.field!==field||!matches(hexId,reserved?.assetId)||!matches(hexId,reserved?.tenantId)
    ||!matches(tokenPattern,reserved?.reservation)||signal?.aborted)throw unavailable();
  const lease=await store.claim(token,{assetId:reserved.assetId,reservation:reserved.reservation});
  if(lease?.assetId!==reserved.assetId||lease?.reservation!==reserved.reservation
    ||lease?.tenantId!==reserved.tenantId||lease?.field!==field
    ||!matches(tokenPattern,lease?.fenceToken)||signal?.aborted)throw unavailable();
  const key='asan/institute-enrollment/'+lease.tenantId+'/'+lease.assetId+'.jpg';
  // Public-to-authorized-object-read metadata is noncredential. A reconciler can
  // recompute the marker from the durable reservation after upload fencing is cleared.
  // Neither the reservation ID nor any fence token is exposed; this marker grants no access.
  const marker=digest('asan-institute-put-v1\n'+key+'\n'+lease.reservation);
  const deadline=AbortSignal.timeout(20000);
  const abortSignal=signal?AbortSignal.any([signal,deadline]):deadline;

  let receipt;
  try{
   receipt=await client.send(new PutObjectCommand({
    Bucket:bucket,Key:key,Body:body,ContentLength:body.length,
    ContentType:'image/jpeg',CacheControl:'private, no-store',IfNoneMatch:'*',
    Metadata:{'asan-upload-marker':marker,'asan-sha256':digest(body)}
   }),{abortSignal});
  }catch{throw unavailable();}
  // Only this invocation can advance to DB finalize. No receipt may be provided
  // by HTTP. Reject non-success, provider uncertainty, retries, or late replies.
  if(abortSignal.aborted||receipt?.$metadata?.httpStatusCode!==200
    ||receipt.$metadata.attempts!==1
    ||typeof receipt.ETag!=='string'||!/^[\x21-\x7e]{1,128}$/.test(receipt.ETag))throw unavailable();

  const saved=await store.finalizeVerifiedUpload(token,{
   assetId:lease.assetId,reservation:lease.reservation,fenceToken:lease.fenceToken,originalName:name
  });
  if(saved?.id!==lease.assetId||saved?.field!==field||saved?.name!==name)throw unavailable();
  return Object.freeze({id:saved.id,field:saved.field,name:saved.name});
 }
 return Object.freeze({upload});
}
