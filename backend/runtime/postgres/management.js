import express from 'express';
import {canWritePath,canWriteModule} from '../../institute/permissions.js';
import {postgresAdminOperation} from '../../persistence/postgres/adminHttp.js';
import {mountSqlInstituteDocuments,instituteDocumentBearer} from './instituteDocumentsHttp.js';

const respond=work=>async(req,res)=>{try{const value=await work(req);res.json(value);}catch(error){const status=[400,401,403,404,409,429,502,503].includes(error?.status)?error.status:503;res.status(status).json({success:false,message:status===503?'This operation is temporarily unavailable.':error.message});}};

// SQL-only management routes. No legacy routers, provider SDK initialization,
// cached-GPS replay, Mongo models as repositories, or database fallback.
export function mountStagingManagement(app,bundle,{instituteDocuments={}}={}){
 const admin=express.Router();admin.use(bundle.auth.staff.requireAdmin);
 admin.get('/drivers/:id/documents/:field',respond(req=>{
  if(!bundle.auth.driver.registration)throw Object.assign(new Error('Protected registration storage is unavailable.'),{status:503});
  return bundle.auth.driver.registration.readDocument(req.params.id,req.params.field);
 }));
 for(const [path,operation] of [['/dashboard','dashboard'],['/analytics','analytics'],['/drivers','drivers'],['/drivers/:id','byId'],['/logs','logs']])admin.get(path,(req,res)=>postgresAdminOperation(req,res,operation,{registration:bundle.auth.driver.registration}));
 admin.put('/drivers/:id/approve',(req,res)=>postgresAdminOperation(req,res,'approve'));
 admin.put('/drivers/:id/reject',(req,res)=>postgresAdminOperation(req,res,'reject'));
 app.use('/api/admin',admin);

 const directory=express.Router();directory.use(bundle.auth.staff.requireAdmin);
 directory.get('/',respond(async req=>({data:await bundle.instituteRecords.adminInstitutes(req.admin)})));
 directory.get('/:id/:kind',respond(req=>bundle.instituteRecords.adminMembers(req.params.id,req.params.kind,Math.max(1,Number.parseInt(req.query.page,10)||1),req.admin)));
 // Protected file signing needs its independently verified storage adapter.
 app.use('/api/institute-admin',directory);

 const panel=express.Router();panel.use(bundle.auth.staff.requireInstitute);
 panel.use((req,res,next)=>{if(!['GET','HEAD'].includes(req.method)&&!canWritePath(req.user.role,req.path))return res.status(403).json({message:'Your role cannot perform this action.'});return next();});
 mountSqlInstituteDocuments(panel,instituteDocuments);
 const records=bundle.instituteRecords;
 panel.get('/dashboard',(_req,res,next)=>{res.set('Cache-Control','private, no-store');next();},respond(req=>records.dashboard(req.user)));
 const moduleWrite=(req,res,next)=>canWriteModule(req.user.role,req.params.module)?next():res.status(403).json({message:'Your role cannot modify this module.'});
 panel.get('/records/:module',respond(async req=>{
  if(['Live tracking','Attendance'].includes(req.params.module))throw Object.assign(new Error('Current-run tracking evidence is required.'),{status:503});
  return records.list(req.user,req.params.module);
 }));
 panel.post('/records/:module',moduleWrite,respond(req=>records.save(req.user,req.params.module,{data:req.body?.data,...(req.body?.stops!==undefined?{stops:req.body.stops}:{})})));
 panel.put('/records/:module/:id',moduleWrite,respond(req=>records.save(req.user,req.params.module,{data:req.body?.data},{id:req.params.id,expectedUpdatedAt:req.body?.updatedAt})));
 panel.delete('/records/:module/:id',moduleWrite,respond(req=>records.deleteRecord(req.user,req.params.module,req.params.id,req.body?.deleteLinkedAccount===true)));
 panel.get('/enrollment/status',respond(async req=>{const institute=await records.enrollmentInstitute(req.user);return {enabled:true,driverPrefix:institute.driverPrefix};}));

 const enrollmentOptions=(req,preview)=>{
  const token=instituteDocumentBearer(req);
  const service=instituteDocuments.service;
  return {preview,...(instituteDocuments.enabled===true&&typeof service?.verifyEnrollment==='function'&&token
   ?{verifyDocuments:input=>service.verifyEnrollment({...input,token})}:{})};
 };
 panel.post('/enrollment/preview',respond(async req=>({rows:await records.enrollBatch(req.user,req.body?.rows,enrollmentOptions(req,true)),message:'Preview only. No records saved.'})));
 panel.post('/enrollment/commit',respond(async req=>({rows:await records.enrollBatch(req.user,req.body?.rows,enrollmentOptions(req,false)),message:'Accounts and assignments saved.'})));
 panel.get('/routes/:id/families',respond(req=>records.routeFamilies(req.user,req.params.id)));
 panel.put('/routes/:id/families',respond(req=>records.assignRouteFamilies(req.user,req.params.id,req.body?.students)));
 panel.get('/routes/:id/home-pickups',respond(req=>records.homePickupPlan(req.user,req.params.id)));
 panel.put('/routes/:id/home-pickups',respond(req=>records.saveHomePickupPlan(req.user,req.params.id,req.body??{})));
 panel.post('/routes/:id/stops',respond(req=>records.saveRouteStops(req.user,req.params.id,req.body?.stops,req.body?.pickupMode)));
 panel.get('/transport-policy',respond(req=>records.transportPolicy(req.user)));
 panel.put('/transport-policy',respond(req=>records.transportPolicy(req.user,req.body?.pickupMode)));
 app.use('/api/institute',panel);
}
