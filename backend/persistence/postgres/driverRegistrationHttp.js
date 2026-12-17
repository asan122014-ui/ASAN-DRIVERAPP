import {registrationParser} from '../../services/verifiedRegistrationUpload.js';

// Bounded multipart contract used by the current Captain application. The
// parser never writes files or calls a cloud provider; all OTP work is SQL.
export function postgresDriverRegistrationHttp(registration,{parse=registrationParser(),timeoutMs=90000}={}){
 let active=0;
 return async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(active>=1){res.set('Retry-After','10');return res.status(503).json({success:false,message:'Registration is busy. Please retry shortly.'});}
  const type=req.get('content-type')??'';
  if(type.length>512||!/^multipart\/form-data\s*;/i.test(type)||!/boundary=(?:"[^"\r\n]{1,70}"|[^;\s]{1,70})(?:\s*;|\s*$)/i.test(type))return res.status(400).json({success:false,message:'A valid multipart registration form is required.'});
  if(Number(req.get('content-length'))>32*1024*1024+256*1024)return res.status(413).json({success:false,message:'Registration images exceed 32 MB.'});
  active++;const controller=new AbortController();
  const abort=()=>controller.abort();req.once('aborted',abort);
  const timer=setTimeout(()=>{controller.abort();req.destroy();res.destroy();},timeoutMs);timer.unref();
  try{
   await new Promise((resolve,reject)=>{const aborted=()=>reject(Object.assign(Error('Registration interrupted.'),{status:408}));req.once('aborted',aborted);parse(req,res,error=>{req.off('aborted',aborted);error?reject(error):resolve();});});
   const result=await registration.register(req.body,req.files,{signal:controller.signal});
   // A response disconnect after SQL commit must never trigger object cleanup.
   if(!res.destroyed)return res.status(201).json(result);
  }catch(error){
   if(!res.headersSent&&!res.destroyed){const status=error.status??(error.name==='MulterError'?413:503);if(error.retryAfterSeconds)res.set('Retry-After',String(error.retryAfterSeconds));return res.status(status).json({success:false,code:error.code??'DRIVER_REGISTRATION_UNAVAILABLE',message:error.status?error.message:'Registration could not be completed. Request a new code and retry.'});}
  }finally{clearTimeout(timer);req.off('aborted',abort);for(const list of Object.values(req.files??{}))for(const file of list)delete file.buffer;active--;}
 };
}
