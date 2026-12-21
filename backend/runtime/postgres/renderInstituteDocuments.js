// Allow private Institute documents only through the reviewed Render composition.
const fault=()=>Object.assign(new Error('Institute private document configuration unavailable'),{code:'SQL_INSTITUTE_DOCUMENT_CONFIGURATION_INVALID'});
// A plain enable flag or injected document options cannot replace the reviewed plan.
// That plan still requires the native database and separate storage credentials at startup.
const reviewedPlans=new WeakMap();
const productionServiceId='srv-d6i0fghr0fns73b18v50';
export function assertReviewedInstituteDocumentActivation(config,prepare,deploymentTarget){
 if(deploymentTarget!=='render'||!config||typeof prepare!=='function'||reviewedPlans.get(config)!==prepare)
  throw Object.assign(new Error('Institute document activation held'),{code:'SQL_INSTITUTE_DOCUMENT_ACTIVATION_HELD'});
}
const exactId=/^[a-f0-9]{24}$/;
const accountId=/^[a-f0-9]{32}$/;
const bucketName=/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const keyId=/^[A-Za-z0-9]{12,96}$/;
const secret=/^[A-Za-z0-9/+_=.-]{16,128}$/;
const objectKey=/^asan\/institute-enrollment\/([a-f0-9]{24})\/([a-f0-9]{24})\.jpg$/;
const valid=(regex,x)=>typeof x==='string'&&regex.test(x);

async function canonicalFactories(){
 const [sdk,signer,adapters,upload]=await Promise.all([
  import('@aws-sdk/client-s3'),import('@aws-sdk/s3-request-presigner'),
  import('../../persistence/postgres/instituteDocumentNativeAdapters.js'),
  import('../../services/instituteEnrollmentPrivateStorage.js')
 ]);
 return {...sdk,getSignedUrl:signer.getSignedUrl,...adapters,...upload};
}

export function createRenderInstituteDocumentsPlan(env,{loadFactories=canonicalFactories,prepareVerifiedInstituteDocumentPool}={}){
 const mode=env.ASAN_PRODUCTION_INSTITUTE_DOCUMENTS;
 if(mode===undefined||mode==='disabled')return Object.freeze({});
 if(typeof prepareVerifiedInstituteDocumentPool!=='function')throw fault();
 if(mode!=='enabled'||env.RENDER!=='true'||env.IS_PULL_REQUEST!=='false'||env.RENDER_SERVICE_TYPE!=='web'||
    env.ASAN_PRODUCTION_RENDER_SERVICE_ID!==productionServiceId||
    env.RENDER_SERVICE_ID!==env.ASAN_PRODUCTION_RENDER_SERVICE_ID||env.RENDER_EXTERNAL_URL!=='https://asan-driverapp.onrender.com'||
    env.ASAN_POSTGRES_CUTOVER!=='enabled'||env.ASAN_PRODUCTION_DATABASE!=='asanrides_prod'||
    !(env.ASAN_PRODUCTION_ORIGINS??'').split(',').map(x=>x.trim()).includes('https://institute.asanrides.com'))throw fault();
 const bucket=env.ASAN_INSTITUTE_DOC_R2_BUCKET_NAME,account=env.ASAN_INSTITUTE_DOC_R2_ACCOUNT_ID;
 const canaryTenant=env.ASAN_INSTITUTE_DOC_CANARY_TENANT_ID;
 const tenantScope=env.ASAN_INSTITUTE_DOC_TENANT_SCOPE??'canary';
 const putId=env.ASAN_INSTITUTE_DOC_R2_PUT_ACCESS_KEY_ID,putSecret=env.ASAN_INSTITUTE_DOC_R2_PUT_SECRET_ACCESS_KEY;
 const readId=env.ASAN_INSTITUTE_DOC_R2_READ_ACCESS_KEY_ID,readSecret=env.ASAN_INSTITUTE_DOC_R2_READ_SECRET_ACCESS_KEY;
 if(!valid(bucketName,bucket)||bucket!=='asanrides-institute-documents'||!valid(accountId,account)||!(tenantScope==='canary'?valid(exactId,canaryTenant):tenantScope==='managed-institutes'&&canaryTenant===undefined)||
    !valid(keyId,putId)||!valid(keyId,readId)||!valid(secret,putSecret)||!valid(secret,readSecret)||
    putId===readId||putSecret===readSecret||
    [putId,readId].includes(env.R2_ACCESS_KEY_ID)||[putSecret,readSecret].includes(env.R2_SECRET_ACCESS_KEY)||
    bucket===env.R2_BUCKET_NAME)throw fault();
 const endpoint='https://'+account+'.r2.cloudflarestorage.com';
 const config=Object.freeze({enabled:true,readOrigin:endpoint});
 const hidden=()=>Object.assign(new Error('Document not found.'),{status:404});
 async function prepareInstituteEnrollmentDocuments({pool,verifyInstituteClaims,idleMs}={}){
  if(typeof pool?.connect!=='function'||typeof verifyInstituteClaims!=='function'||idleMs!==7*86400000)throw fault();
  let dedicated;
  try{
  // Trusted caller must first establish identity, ACL, TLS and exact ledger using
  // the dedicated native connection, not environment booleans or the shared pool.
  dedicated=await prepareVerifiedInstituteDocumentPool({sharedPool:pool});
  if(typeof dedicated?.pool?.connect!=='function'||dedicated.pool===pool||typeof dedicated.close!=='function'||
     dedicated.readback?.database!=='asanrides_prod'||dedicated.readback?.role!=='asanrides_doc_exec'||
     dedicated.readback?.strictTls!==true||dedicated.readback?.executeOnly!==true||dedicated.readback?.exactLedger!==true)throw fault();
  // Never rely on req.user or a caller-supplied tenant. The service repeats
  // locked live-session and managed-institute verification in PostgreSQL.
  async function verifyScopedClaims(token){
   const claims=await verifyInstituteClaims(token);
   if(claims?.tokenType!=='institute'||!valid(exactId,claims.instituteId)||
      (tenantScope==='canary'&&claims.instituteId!==canaryTenant))throw hidden();
   return claims;
  }
  const {S3Client,PutObjectCommand,GetObjectCommand,getSignedUrl,createInstituteDocumentNativeAdapters,
   createInstituteConditionalUpload}=await loadFactories();
  if([S3Client,PutObjectCommand,GetObjectCommand,getSignedUrl,createInstituteDocumentNativeAdapters,
    createInstituteConditionalUpload].some(x=>typeof x!=='function'))throw fault();
  const putCredentials=async()=>({accessKeyId:putId,secretAccessKey:putSecret});
  const readCredentials=async()=>({accessKeyId:readId,secretAccessKey:readSecret});
  const readClient=new S3Client({
   endpoint,region:'auto',forcePathStyle:true,followRegionRedirects:false,maxAttempts:1,retryMode:'standard',
   requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED',credentials:readCredentials,
   // SDK presigning is local. Prohibit all network requests from this client.
   requestHandler:{handle(){throw fault();}}
  });
  const signGetObject=async ({endpoint:origin,bucket:bucketName,key,tenantId,expiresIn,responseCacheControl,responseContentType})=>{
   if(origin!==endpoint||bucketName!==bucket||!valid(exactId,tenantId)||!valid(objectKey,key)||
      objectKey.exec(key)[1]!==tenantId||(tenantScope==='canary'&&tenantId!==canaryTenant)||
      expiresIn!==60||responseCacheControl!=='private, no-store'||responseContentType!=='image/jpeg')throw fault();
   return getSignedUrl(readClient,new GetObjectCommand({Bucket:bucket,Key:key,
    ResponseCacheControl:responseCacheControl,ResponseContentType:responseContentType}),{expiresIn});
  };
  const get=createInstituteDocumentNativeAdapters({documentPool:dedicated.pool,sharedPool:pool,
   verifyInstituteClaims:verifyScopedClaims,idleMs,signGetObject,endpoint,bucket,tenantScope,canaryTenantId:canaryTenant});
  const put=createInstituteConditionalUpload({store:get.store,S3Client,PutObjectCommand,endpoint,bucket,credentialsProvider:putCredentials});
  if(typeof put?.upload!=='function'||typeof get?.read!=='function'||typeof get?.verifyEnrollment!=='function'||get.readOrigin!==endpoint)throw fault();
  const upload=async input=>{await verifyScopedClaims(input?.token);return put.upload(input);};
  const read=async input=>{await verifyScopedClaims(input?.token);return get.read(input);};
  let closing;
  return Object.freeze({upload,read,verifyEnrollment:get.verifyEnrollment,close:()=>closing??=(async()=>{await dedicated.close();})()});
  }catch{
   if(dedicated?.pool&&dedicated.pool!==pool&&typeof dedicated.close==='function')await Promise.resolve().then(()=>dedicated.close()).catch(()=>{});
   throw fault();
  }
 }
 reviewedPlans.set(config,prepareInstituteEnrollmentDocuments);
 return Object.freeze({config,deps:Object.freeze({prepareInstituteEnrollmentDocuments})});
}
