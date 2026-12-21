// REVIEW ONLY. No provider, credentials, production wiring, or runtime role provisioning.
import {randomBytes,randomUUID} from 'node:crypto';
const hexId=/^[a-f0-9]{24}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const endpointPattern=/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/;
const bucketPattern=/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const allowedRoles=new Set(['Institute Admin','Transport Manager']);
const fields=new Set(['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack']);
const SQL_IDLE_MS=7*86400000;
const MAX_URL=4096;
const cacheControl='private, no-store';
const matches=(re,x)=>typeof x==='string'&&re.test(x);
const fail=(message,status)=>Object.assign(new Error(message),{status});
const invalid=()=>fail('Invalid document upload request.',400);
const auth=()=>fail('Institute session unavailable. Sign in again.',401);
const denied=()=>fail('Document access is restricted.',403);
const missing=()=>fail('Document not found.',404);
const conflict=()=>fail('Enrollment upload is unavailable for this request.',409);
const unavailable=()=>fail('Protected document is temporarily unavailable.',503);

const SQL=Object.freeze({
 reserve:'SELECT asan_private_docs.reserve_institute_document($1::text,$2::text,$3::text,$4::bigint,$5::bigint,$6::text,$7::uuid,$8::text) AS result',
 claim:'SELECT asan_private_docs.claim_institute_document($1::text,$2::text,$3::text,$4::bigint,$5::bigint,$6::text,$7::uuid,$8::uuid) AS result',
 finalize:'SELECT asan_private_docs.finalize_institute_document($1::text,$2::text,$3::text,$4::bigint,$5::bigint,$6::text,$7::uuid,$8::uuid,$9::text) AS result',
 read:'SELECT asan_private_docs.read_institute_document_key($1::text,$2::text,$3::text,$4::bigint,$5::bigint,$6::text,$7::text) AS result'
});

function verifiedUrl(raw,endpoint,bucket,key){
 if(typeof raw!=='string'||raw.length>MAX_URL||raw!==raw.trim()||/[\x00-\x20\x7f]/u.test(raw))throw unavailable();
 let url;
 try{url=new URL(raw);}catch{throw unavailable();}
 if(url.origin!==endpoint||url.username||url.password||url.hash
   ||url.pathname!=='/'+bucket+'/'+key||!raw.startsWith(endpoint+'/'+bucket+'/'+key+'?'))throw unavailable();
 const required=new Map([
  ['X-Amz-Expires',/^60$/],['X-Amz-Signature',/^[0-9a-f]{64}$/],
  ['X-Amz-Algorithm',/^AWS4-HMAC-SHA256$/],['X-Amz-Date',/^\d{8}T\d{6}Z$/],
  ['X-Amz-Credential',/^[A-Za-z0-9]+\/\d{8}\/auto\/s3\/aws4_request$/],
  ['X-Amz-SignedHeaders',/^host$/],
  ['response-cache-control',/^private, no-store$/],['response-content-type',/^image\/jpeg$/]
 ]);
 const optional=new Map([
  ['X-Amz-Security-Token',/^[A-Za-z0-9+/=._-]{1,2048}$/],
  ['X-Amz-Content-Sha256',/^UNSIGNED-PAYLOAD$/],['x-id',/^GetObject$/]
 ]);
 const seen=new Set();
 for(const [name,value] of url.searchParams){
  if(seen.has(name)||!(required.get(name)??optional.get(name))?.test(value))throw unavailable();
  seen.add(name);
 }
 if([...required.keys()].some(name=>!seen.has(name)))throw unavailable();
 return raw;
}


// Dedicated native pool's exact production database, role/no table rights,
// TLS, manifest and grants must be verified OUTSIDE this adapter before enable.
// Pointer inequality prevents an accidental same-instance injection, not a
// substitute for effective role verification.
export function createInstituteDocumentNativeAdapters({
 documentPool,sharedPool,verifyInstituteClaims,idleMs,signGetObject,endpoint,bucket,tenantScope='canary',canaryTenantId
}={}){
 if(typeof documentPool?.connect!=='function'||typeof sharedPool?.connect!=='function'||documentPool===sharedPool
    ||typeof verifyInstituteClaims!=='function'||idleMs!==SQL_IDLE_MS||typeof signGetObject!=='function'
    ||!matches(endpointPattern,endpoint)||!matches(bucketPattern,bucket)
    ||!(tenantScope==='canary'?matches(hexId,canaryTenantId):tenantScope==='managed-institutes'&&canaryTenantId===undefined))
  throw new TypeError('Verified dedicated Institute document composition is required.');

 async function claims(token,operation){
  if(typeof token!=='string'||!token||token.length>8192)throw auth();
  let d;
  try{d=await verifyInstituteClaims(token);}catch{throw auth();}
  if(d?.tokenType!=='institute'||!matches(hexId,d.id)||!matches(hexId,d.sid)||!matches(hexId,d.instituteId)
     ||!Number.isSafeInteger(d.sv)||d.sv<0||!Number.isSafeInteger(d.exp)||d.exp<1)throw auth();
  if((tenantScope==='canary'&&d.instituteId!==canaryTenantId)||!allowedRoles.has(d.role)||(operation!=='read'&&d.role!=='Institute Admin'))throw denied();
  return Object.freeze({tenantId:d.instituteId,role:d.role,bind:Object.freeze([d.id,d.instituteId,d.sid,d.sv,d.exp])});
 }

 async function transaction(work){
  let client,began=false;
  try{
   client=await documentPool.connect();
   await client.query('BEGIN');began=true;
   await client.query("SET LOCAL statement_timeout='3s'");
   await client.query("SET LOCAL idle_in_transaction_session_timeout='5s'");
   const result=await work(client);
   await client.query('COMMIT');began=false;
   return result;
  }catch(error){
   if(began)await client.query('ROLLBACK').catch(()=>{});
   if(error.code==='23505')throw conflict();
   if(error.status===404||error.status===409||error.status===503)throw error;
   throw unavailable();
  }finally{client?.release();}
 }
 async function invoke(client,operation,params){
  const result=await client.query(SQL[operation],params);
  if(result?.rows?.length!==1)throw unavailable();
  return result.rows[0].result;
 }

 async function reserve(token,{field}={}){
  if(!fields.has(field))throw invalid();
  const actor=await claims(token,'reserve');
  const assetId=randomBytes(12).toString('hex'),reservation=randomUUID();
  return transaction(async client=>{
   if(await invoke(client,'reserve',[...actor.bind,assetId,reservation,field])!==true)throw conflict();
   return Object.freeze({assetId,reservation,tenantId:actor.tenantId,field});
  });
 }
 async function claim(token,{assetId,reservation}={}){
  if(!matches(hexId,assetId)||!matches(uuid,reservation))throw invalid();
  const actor=await claims(token,'claim'),fenceToken=randomUUID();
  return transaction(async client=>{
   const field=await invoke(client,'claim',[...actor.bind,assetId,reservation,fenceToken]);
   if(!fields.has(field))throw conflict();
   return Object.freeze({assetId,reservation,fenceToken,tenantId:actor.tenantId,field});
  });
 }
 // Trusted PUT orchestration calls only after positive conditional receipt.
 async function finalizeVerifiedUpload(token,{assetId,reservation,fenceToken,originalName}={}){
  if(!matches(hexId,assetId)||!matches(uuid,reservation)||!matches(uuid,fenceToken)
    ||typeof originalName!=='string'||originalName.length>150||originalName!==originalName.trim()
    ||!/^[^\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]+$/u.test(originalName))throw invalid();
  const actor=await claims(token,'finalize');
  return transaction(async client=>{
   const field=await invoke(client,'finalize',[...actor.bind,assetId,reservation,fenceToken,originalName]);
   if(!fields.has(field))throw conflict();
   return Object.freeze({id:assetId,field,name:originalName});
  });
 }

 async function read({token,assetId}={}){
  if(!matches(hexId,assetId))throw missing();
  const actor=await claims(token,'read');
  return transaction(async client=>{
   const params=[...actor.bind,actor.role,assetId];
   const key=await invoke(client,'read',params);
   const expected='asan/institute-enrollment/'+actor.tenantId+'/'+assetId+'.jpg';
   if(key!==expected)throw missing();

   let raw,timer;
   try{
    raw=await Promise.race([
     signGetObject({endpoint,bucket,key,tenantId:actor.tenantId,expiresIn:60,responseContentType:'image/jpeg',responseCacheControl:cacheControl}),
     new Promise((_,reject)=>{timer=setTimeout(()=>reject(unavailable()),1000);})
    ]);
   }catch{throw unavailable();}
   finally{if(timer!==undefined)clearTimeout(timer);}
   const url=verifiedUrl(raw,endpoint,bucket,key);
   // The second read runs in this same non-autocommit connection after local
   // signing. Reject any expiry/revocation or inconsistent read before COMMIT.
   if(await invoke(client,'read',params)!==expected)throw missing();
   return Object.freeze({url});
  });
 }

 // This runs on the caller's existing shared enrollment transaction, not
 // the dedicated upload pool: SQL row locks must survive through commit.
 async function verifyEnrollment({client,token,tenantId,documents}={}){
  if(typeof client?.query!=='function'||!matches(hexId,tenantId)||!documents||typeof documents!=='object')throw invalid();
  const actor=await claims(token,'enrollment');
  if(actor.tenantId!==tenantId)throw denied();
  const {rows}=await client.query(
   'SELECT asan_private_docs.verify_institute_driver_documents($1::text,$2::text,$3::text,$4::bigint,$5::bigint,$6::jsonb) AS verified',
   [...actor.bind,JSON.stringify(documents)]);
  if(rows?.length!==1)throw unavailable();
  return rows[0].verified===true;
 }
 return Object.freeze({store:Object.freeze({reserve,claim,finalizeVerifiedUpload}),read,verifyEnrollment,readOrigin:endpoint});
}
