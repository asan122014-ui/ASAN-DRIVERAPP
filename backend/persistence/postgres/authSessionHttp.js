import express from 'express';

// Preserve the Parent/Captain request and response shapes. The SQL service
// supplies operation closures, not a legacy MongoDB migration adapter.
export function mountMobileSessionHttp(router,{refresh,logout}){
 if(typeof router?.post!=='function'||typeof refresh!=='function'||typeof logout!=='function')throw new TypeError('SQL session HTTP handlers are required');
 const wrap=operation=>async(req,res)=>{
  res.set('Cache-Control','no-store');
  try {
   const auth=req.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
   const result=await operation({refreshToken:req.body?.refreshToken,rotationId:req.body?.rotationId,accessToken:auth});
   return res.json(result??{success:true});
  } catch(error) {
   const status=[400,401,403,409,429].includes(error?.status)?error.status:503;
   const known=typeof error?.code==='string'&&/^SESSION_[A-Z_]+$/.test(error.code)?error.code:'SESSION_INVALID';
   if(status===429&&Number.isSafeInteger(error?.retryAfterSeconds))res.set('Retry-After',String(error.retryAfterSeconds));
   return res.status(status).json({success:false,code:status===503?'SESSION_SERVICE_UNAVAILABLE':known,
    message:status===503?'Authentication temporarily unavailable.':status===429?'Please wait before trying again.':'Unable to continue this session. Please sign in again.'});
  }
 };
 router.post('/session/refresh',wrap(refresh));
 router.post('/session/logout',wrap(logout));
 router.post('/session/migrate',(_req,res)=>{
  res.set('Cache-Control','no-store');
  return res.status(401).json({success:false,code:'SESSION_SIGN_IN_REQUIRED',message:'Please sign in again.'});
 });
 return router;
}
export function createMobileSessionHttp(operations){return mountMobileSessionHttp(express.Router(),operations);}
