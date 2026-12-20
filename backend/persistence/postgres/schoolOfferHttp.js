import express from 'express';
import {createSchoolOfferList} from './schoolOfferList.js';
import {createSchoolOfferAcceptance,createSchoolOfferDispatch,createSchoolOfferTerminal,createSchoolNomineeRead,isSchoolNomineeRef} from './schoolOfferAcceptance.js';
export const SCHOOL_OFFER_PATH='/api/driver-request';
const id=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const generation=v=>Number.isInteger(v)&&v>=1&&v<=3;
const reject=(status,code)=>Object.assign(new Error(code),{status,code});
const token=req=>{
 const raw=req.get('authorization');
 const m=typeof raw==='string'&&raw.length<=8192&&/^Bearer ([A-Za-z0-9_.-]+)$/i.exec(raw);
 if(!m)throw reject(401,'SCHOOL_OFFER_AUTH_REQUIRED');
 return m[1];
};
const object=req=>{
 const body=req.body;
 if(!body||Array.isArray(body)||Object.getPrototypeOf(body)!==Object.prototype)throw reject(400,'SCHOOL_OFFER_BODY_INVALID');
 return body;
};
function status(error){
 if(error?.type==='entity.too.large')return [413,'SCHOOL_OFFER_BODY_TOO_LARGE'];
 if(error?.type==='entity.parse.failed')return [400,'SCHOOL_OFFER_BODY_INVALID'];
 if(error?.status===415)return [415,'SCHOOL_OFFER_JSON_REQUIRED'];
 if(error?.status===400)return [400,'SCHOOL_OFFER_BODY_INVALID'];
 if(error?.status===401)return [401,'SCHOOL_OFFER_AUTH_REQUIRED'];
 if(error?.status===403)return [403,'SCHOOL_OFFER_ACCESS_DENIED'];
 if(error?.status===404||error?.status===409)return [409,'SCHOOL_OFFER_NOT_AVAILABLE'];
 return [503,'SCHOOL_OFFER_UNAVAILABLE'];
}
// The caller must select exactly one reviewed runtime mode. It installs
// no workers or payment adapter, and does not replace the legacy response shape.
export function createSchoolOfferHttp(pool,options={}){
 if((options.testOnly===true)===(options.productionEnabled===true)||options.productionEnabled===true&&(options.includeDetails!==false||options.requireSuperAdminDispatch!==true))throw TypeError('Explicit scoped School offer HTTP required');
 const list=createSchoolOfferList(pool,options).list,accept=createSchoolOfferAcceptance(pool,options).accept,
  decline=createSchoolOfferTerminal(pool,options).decline,dispatch=createSchoolOfferDispatch(pool,options).issue,eligible=createSchoolNomineeRead(pool,options).list;
 const router=express.Router({strict:true,caseSensitive:true});
 const parse=express.json({limit:1024,strict:true,inflate:false,type:'application/json'});
 const respond=fn=>async(req,res,next)=>{
  try{
   if(req.originalUrl.includes('?'))throw reject(400,'SCHOOL_OFFER_BODY_INVALID');
   if(req.params.id!==undefined&&!id(req.params.id))throw reject(400,'SCHOOL_OFFER_BODY_INVALID');
   res.json({success:true,data:await fn(req,token(req))});
  }catch(e){next(e);}
 };
 const json=(req,_res,next)=>req.is('application/json')?parse(req,_res,next):next(reject(415,'SCHOOL_OFFER_JSON_REQUIRED'));
 router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
 router.get('/offers',respond((_req,bearer)=>list(bearer)));
 router.get('/:id/eligible-drivers',respond((req,bearer)=>eligible(bearer,req.params.id)));
 const act=fn=>respond(async(req,bearer)=>{
  const body=object(req);
  if(Object.keys(body).length!==1||!generation(body.generation))throw reject(400,'SCHOOL_OFFER_BODY_INVALID');
  return {...await fn(bearer,req.params.id,body.generation),generation:body.generation};
 });
 router.put('/:id/accept',json,act(accept));
 router.put('/:id/decline',json,act(decline));
 router.put('/:id/dispatch',json,respond((req,bearer)=>{
  const body=object(req);
  if(Object.keys(body).some(k=>k!=='driverId'&&k!=='previousGeneration')||!isSchoolNomineeRef(body.driverId)||
     (Object.hasOwn(body,'previousGeneration')&&!generation(body.previousGeneration)))throw reject(400,'SCHOOL_OFFER_BODY_INVALID');
  return dispatch(bearer,{requestId:req.params.id,driverRef:body.driverId,previousGeneration:body.previousGeneration});
 }));
 router.use((_req,res)=>res.status(404).json({success:false,code:'SCHOOL_OFFER_ROUTE_NOT_FOUND'}));
 router.use((error,_req,res,_next)=>{
  const [http,code]=status(error);
  res.status(http).json({success:false,code});
 });
 return router;
}
