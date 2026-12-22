import {randomBytes,randomUUID,randomInt} from 'node:crypto';
import {registrationErrors,normalizeCredential} from '../../services/driverRegistrationValidation.js';

export const driverDocumentFields=Object.freeze(['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack']);
const fields=[...driverDocumentFields,'profilePhoto'];
const problem=(message,status=400,code='DRIVER_REGISTRATION_INVALID')=>Object.assign(new Error(message),{status,code});
const hold=()=>problem('Document registration is temporarily unavailable.',503,'POSTGRES_DRIVER_REGISTRATION_HOLD');
const emailOf=value=>{if(typeof value!=='string'||value.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))throw problem('Enter a valid email address.');return value.trim().toLowerCase();};
const context=email=>({email,purpose:'driver_register',subject:email,binding:JSON.stringify(['driver-registration-v1',email])});
const documentReference=value=>typeof value==='string'&&/^r2:\/\/asan\/drivers\/[a-f0-9-]{36}\.jpg$/.test(value);
const profileReference=value=>typeof value==='string'&&/^cld-profile:\/\/asan\/profiles\/[a-f0-9-]{36}$/.test(value);

const driverIdAlphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const publicIdValid=id=>typeof id==='string'&&/^ASAN-[A-Z0-9]{6}$/.test(id)&&/[A-Z]/.test(id.slice(5))&&/[0-9]/.test(id.slice(5));
export function generateIndividualDriverId(){
 // Six random public characters are unrelated to the 24-character account key.
 // Guarantee both a letter and a number; reroll uniformly until qualified.
 let id;
 do{id='ASAN-'+Array.from({length:6},()=>driverIdAlphabet[randomInt(driverIdAlphabet.length)]).join('');}while(!publicIdValid(id));
 return id;
}

export function createPostgresDriverRegistration(pool,{otp,sessions,storage,clock=()=>new Date(),idCandidate=generateIndividualDriverId}={}){
 if(!pool?.connect||!otp?.consume||!otp?.issue||!sessions?.issueSession)throw TypeError('SQL registration dependencies required');
 const now=()=>new Date(clock());
 const configured=()=>{if(typeof storage?.reserve!=='function'||typeof storage?.upload!=='function'||typeof storage?.remove!=='function')throw hold();};
 async function tx(work){const client=await pool.connect();try{await client.query('BEGIN');const result=await work(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 async function available(email,values,client=pool){
  const existing=await client.query('SELECT 1 FROM asan_app.drivers WHERE lower(btrim(email))=$1 OR ($2::text IS NOT NULL AND phone=$2) LIMIT 1',[email,values?.phone??null]);
  const rejected=await client.query('SELECT 1 FROM asan_app.rejecteddrivers WHERE lower(btrim(email))=$1 AND active=true AND acknowledged=false LIMIT 1',[email]);
  const pending=await client.query("SELECT 1 FROM asan_app.driver_registration_attempts WHERE status IN ('uploading','cleanup') AND (email=$1 OR ($2::text IS NOT NULL AND phone=$2)) LIMIT 1",[email,values?.phone??null]);
  if(existing.rows.length||rejected.rows.length||pending.rows.length)throw problem('An existing application needs to be signed in to or reviewed before registering.',409,'DRIVER_APPLICATION_EXISTS');
 }
 async function sendRegisterOtp(body){configured();const email=emailOf(body?.email);await available(email);const result=await otp.issue(context(email));return{success:true,message:'Registration OTP sent successfully',challengeId:result.challengeId,expiresIn:result.expiresInSeconds};}
 function validate(body,files){
  const email=emailOf(body?.email),values={name:String(body?.name??'').trim(),email,phone:String(body?.phone??'').trim(),address:String(body?.address??'').trim(),vehicleNumber:normalizeCredential(body?.vehicleNumber),vehicleType:String(body?.vehicleType??'').trim().toLowerCase(),vehicleModel:String(body?.vehicleModel??'').trim(),licenseNumber:normalizeCredential(body?.licenseNumber)};
  const errors=registrationErrors(values);if(Object.keys(errors).length)throw problem(Object.values(errors)[0]);
  if(!values.address||values.address.length>500)throw problem('Enter an address of up to 500 characters.');
  const coordinate=(value,max)=>{if(!['string','number'].includes(typeof value)||String(value).trim()===''||!Number.isFinite(Number(value))||Math.abs(Number(value))>max)throw problem('Choose a valid pickup location.');return Number(value);};
  values.homeLocation={type:'Point',coordinates:[coordinate(body?.longitude,180),coordinate(body?.latitude,90)]};
  if(!files||typeof files!=='object'||Object.keys(files).some(field=>!fields.includes(field)))throw problem('Invalid document fields.');
  for(const field of driverDocumentFields)if(files[field]?.length!==1)throw problem('Upload all seven required document images.');
  let size=0;for(const [field,list]of Object.entries(files)){
   if(!Array.isArray(list)||list.length!==1)throw problem('Only one image is allowed for each field.');
   const file=list[0];if(!Buffer.isBuffer(file.buffer)||!file.buffer.length||file.buffer.length>10*1024*1024||!['image/jpeg','image/png','image/webp'].includes(file.mimetype))throw problem('Use JPG, PNG or WEBP images up to 10 MB.');
   size+=file.buffer.length;
  }
  if(size>32*1024*1024)throw problem('Combined registration images must be at most 32 MB.',413);
  return values;
 }
 async function register(body,files,{signal}={}){
  configured();const values=validate(body,files),id=randomBytes(12).toString('hex');let reserved=false,committed=false;
  const assets=Object.keys(files).map(field=>{const assetId=randomUUID(),reference=storage.reserve({assetId,field});if(typeof reference!=='string'||!(field==='profilePhoto'?profileReference(reference):documentReference(reference)))throw hold();return{id:assetId,field,reference};});
  const interrupted=()=>{if(signal?.aborted)throw problem('Registration interrupted. Request a new code to retry.',408);};
  try{
   interrupted();
   await otp.consume({...context(values.email),code:body?.otp,challengeId:body?.challengeId},async client=>{
    await available(values.email,values,client);
    await client.query("INSERT INTO asan_app.driver_registration_attempts(id,email,phone,vehicle_number,license_number,status,expires_at) VALUES($1,$2,$3,$4,$5,'uploading',$6)",[id,values.email,values.phone,values.vehicleNumber,values.licenseNumber,new Date(+now()+20*60000)]);
    for(const asset of assets)await client.query("INSERT INTO asan_app.driver_registration_assets(id,attempt_id,field,reference,state) VALUES($1,$2,$3,$4,'reserved')",[asset.id,id,asset.field,asset.reference]);
   });reserved=true;
   const resultFiles={};
   for(const asset of assets){
    interrupted();
    // Provider must acknowledge the exact pre-reserved object. All references
    // come from this server, never from multipart text fields.
    const receipt=await storage.upload({...asset,buffer:files[asset.field][0].buffer,mimetype:files[asset.field][0].mimetype,signal});
    if(receipt?.reference!==asset.reference||receipt?.accepted!==true)throw problem('Document upload could not be confirmed.',503);
    if(asset.field==='profilePhoto'&&(!/^https:\/\/res\.cloudinary\.com\//.test(receipt.url??'')||typeof receipt.publicId!=='string'||!receipt.publicId))throw hold();
    resultFiles[asset.field]=receipt;
    await pool.query("UPDATE asan_app.driver_registration_assets SET state='uploaded' WHERE id=$1 AND state='reserved'",[asset.id]);
    delete files[asset.field][0].buffer;
   }
   interrupted();
   const result=await tx(async client=>{
    const attempt=(await client.query("SELECT * FROM asan_app.driver_registration_attempts WHERE id=$1 AND status='uploading' AND expires_at>$2 FOR UPDATE",[id,now()])).rows[0];if(!attempt)throw problem('Registration expired. Please request a new code.',409);
    const uploaded=(await client.query("SELECT * FROM asan_app.driver_registration_assets WHERE attempt_id=$1 AND state='uploaded'",[id])).rows;if(uploaded.length!==assets.length)throw hold();
    // Serialize final uniqueness checks across all SQL self registrations.
    await client.query('SELECT pg_advisory_xact_lock(7310042202)');
    const duplicate=await client.query('SELECT 1 FROM asan_app.drivers WHERE lower(btrim(email))=$1 OR phone=$2 LIMIT 1',[values.email,values.phone]);
    const rejected=await client.query('SELECT 1 FROM asan_app.rejecteddrivers WHERE lower(btrim(email))=$1 AND active=true AND acknowledged=false LIMIT 1',[values.email]);
    if(duplicate.rows.length||rejected.rows.length)throw problem('An existing application needs review.',409,'DRIVER_APPLICATION_EXISTS');
    const row={_id:id,...values,location:values.homeLocation,driverId:idCandidate(),status:'pending',accountSource:'individual',isActive:true,isOnline:false,currentStatus:'offline',sessionVersion:0,createdAt:now(),updatedAt:now(),...Object.fromEntries(driverDocumentFields.map(field=>[field,resultFiles[field].reference])),profilePhoto:resultFiles.profilePhoto?.url??'',profilePhotoPublicId:resultFiles.profilePhoto?.publicId??''};
    const keys=Object.keys(row);let inserted=false;
    for(let tries=0;tries<24;tries++){
     if(tries)row.driverId=idCandidate();
     if(!publicIdValid(row.driverId))throw problem('Captain ID generation failed. Retry registration.',503,'CAPTAIN_ID_UNAVAILABLE');
     // Conflict arbitration is the unique partial driverId index, not a racy precheck.
     // All other uniqueness errors still fail the registration normally.
     const created=await client.query('INSERT INTO asan_app.drivers ('+keys.map(k=>'"'+k+'"').join(',')+') VALUES ('+keys.map((_,index)=>'$'+(index+1)).join(',')+') ON CONFLICT ("driverId") WHERE "driverId" IS NOT NULL DO NOTHING RETURNING "_id"',keys.map(k=>['homeLocation','location'].includes(k)?JSON.stringify(row[k]):row[k]));
     if(created.rows.length===1){inserted=true;break;}
    }
    if(!inserted)throw problem('Captain ID generation is busy. Request a new OTP and retry.',503,'CAPTAIN_ID_UNAVAILABLE');
    const session=await sessions.issueSession({kind:'driver',accountId:id},client);
    await client.query("UPDATE asan_app.driver_registration_attempts SET status='completed',driver_id=$2,email='completed:'||id,phone='completed:'||id,vehicle_number='completed:'||id,license_number='completed:'||id,updated_at=$3 WHERE id=$1",[id,id,now()]);
    await client.query("UPDATE asan_app.driver_registration_assets SET state='retained' WHERE attempt_id=$1",[id]);
    return{...session,status:'pending',code:'DRIVER_PENDING',nextStep:'approval-pending',message:'Your Driver application is under review',data:{_id:id,id,name:row.name,email:row.email,phone:row.phone,driverId:row.driverId,status:'pending',accountSource:'individual'}};
   });committed=true;return result;
  }catch(error){
   if(reserved&&!committed)await pool.query("UPDATE asan_app.driver_registration_attempts SET status='cleanup',updated_at=$2 WHERE id=$1 AND status='uploading'",[id,now()]).catch(()=>{});
   if(error.code==='23505')throw problem('An existing application needs review.',409,'DRIVER_APPLICATION_EXISTS');throw error;
  }finally{for(const list of Object.values(files??{}))for(const file of list)delete file.buffer;}
 }
 async function cleanup({batchSize=10}={}){
  configured();if(!Number.isInteger(batchSize)||batchSize<1||batchSize>20)throw TypeError('Invalid cleanup batch');
  const attempts=await tx(async client=>(await client.query("UPDATE asan_app.driver_registration_attempts SET status='cleanup',updated_at=$1 WHERE id IN (SELECT id FROM asan_app.driver_registration_attempts WHERE status IN ('cleanup','uploading') AND expires_at<=$1 ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING id",[now(),batchSize])).rows);
  let removed=0,held=0;
  for(const attempt of attempts){
   const assets=(await pool.query("SELECT * FROM asan_app.driver_registration_assets WHERE attempt_id=$1 AND state IN ('reserved','uploaded')",[attempt.id])).rows;
   for(const asset of assets){try{await storage.remove({reference:asset.reference,field:asset.field});await pool.query("UPDATE asan_app.driver_registration_assets SET state='removed' WHERE id=$1 AND state IN ('reserved','uploaded')",[asset.id]);removed++;}catch{held++;}}
   await pool.query("UPDATE asan_app.driver_registration_attempts SET status='cleaned',email='removed:'||id,phone='removed:'||id,vehicle_number='removed:'||id,license_number='removed:'||id,updated_at=$2 WHERE id=$1 AND status='cleanup' AND NOT EXISTS(SELECT 1 FROM asan_app.driver_registration_assets WHERE attempt_id=$1 AND state<>'removed')",[attempt.id,now()]);
  }
  return{removed,held};
 }
 async function readDocument(id,field){
  configured();if(!/^[a-f0-9]{24}$/.test(id??'')||!driverDocumentFields.includes(field))throw problem('Document not found.',404);
  if(typeof storage.read!=='function')throw hold();
  const row=(await pool.query('SELECT a.reference FROM asan_app.driver_registration_assets a JOIN asan_app.driver_registration_attempts r ON r.id=a.attempt_id JOIN asan_app.drivers d ON d."_id"=r.driver_id WHERE d."_id"=$1 AND a.field=$2 AND a.state=\'retained\' AND r.status=\'completed\' AND d."deletedAt" IS NULL AND d."isActive"=true AND to_jsonb(d)->>$2=a.reference',[id,field])).rows[0];
  if(!row)throw problem('Document not found.',404);
  return{url:await storage.read({reference:row.reference,field}),expiresIn:60};
 }
 return Object.freeze({sendRegisterOtp,register,cleanup,readDocument});
}
