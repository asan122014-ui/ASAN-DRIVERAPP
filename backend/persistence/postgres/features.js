import {createProductionAnnouncementRouter} from './adminAnnouncementRoutes.js';
import {mountCaptainScreenReads} from './captainScreenReads.js';
import {mountCaptainFcmRegistration} from '../../runtime/postgres/captainFcm.js';
import {mountParentNotificationActions} from './parentNotificationActions.js';
import {createDriverWorkspace,createCaptainDashboardRouter} from './driverWorkspace.js';
import {attachSimpleRecords} from './simpleRecords.js';
import {attachInstituteRecords} from './instituteRecords.js';
import {attachAdminRecords} from './adminRecords.js';
import {createPostgresWorkers} from './workerRuntime.js';
import {createWorkerActivity} from './workerActivity.js';
import {createWorkerAnnouncements} from './workerAnnouncements.js';
import {createWorkerMaintenance} from './workerMaintenance.js';
import {preparePostgresAuth} from './authComposition.js';
import {preparePostgresFinance} from './financeComposition.js';
import {preparePostgresTracking} from './trackingComposition.js';
import {createPostgresAuthSessions} from './authSessionsCore.js';
import {createParentAuth} from './parentAuth.js';
import {createPostgresDriverAuth,createPostgresDriverAuthRouter} from './driverAuth.js';
import {createParentNotificationReader,parseParentNotificationPath} from './parentNotificationReads.js';

export function mountParentNotificationReads(app,pool,{sessions}={}){
 const read=createParentNotificationReader(pool,{sessions});
 app.use('/api/notifications',(req,res,next)=>{
  if(req.method!=='GET'||!parseParentNotificationPath(req.originalUrl))return next();
  return read(req,res);
 });
}

// Called only by the reviewed PostgreSQL runtime after its owned pool/schema
// and additive migrations exist. SQL auth is explicit and requires 005.
// This never opens a listener, starts a timer, or certifies shipping startup.
export function attachPostgresFeatures(app,pool,options={}){
 if(options.finance&&(!options.auth||
   [options.finance.testOnly,options.finance.liveEnabled,options.finance.productionPaymentsDisabled].filter(v=>v===true).length!==1)){
  throw new TypeError('Finance requires authentication and exactly one payment mode');
 }
 if(options.tracking&&(!options.auth||((options.tracking.testOnly===true)===(options.tracking.productionEnabled===true))))throw new TypeError('Tracking requires authentication and one explicit runtime mode');
 const auth=options.auth?preparePostgresAuth(pool,options.auth,{
  createSessions:createPostgresAuthSessions,createParent:createParentAuth,
  createDriver:createPostgresDriverAuth,createDriverRouter:createPostgresDriverAuthRouter
 }):null;
 const tracking=options.tracking?preparePostgresTracking(pool,{auth,config:options.tracking}):null;
 const simpleRecords=attachSimpleRecords(app,pool);
 const finance=options.finance?preparePostgresFinance(pool,{auth,config:options.finance,simpleRecords}):null;
 const instituteRecords=attachInstituteRecords(app,pool);
 const maintenance={...createWorkerMaintenance(pool),...(auth?.driver.registration?{registrationCleanup:({batchSize})=>auth.driver.registration.cleanup({batchSize:Math.min(batchSize,20)})}:{})};
 const activity=options.workers?.emailConfig?createWorkerActivity(pool,options.workers):null;
 const workers=createPostgresWorkers(pool,{...options.workers,maintenance,activity});
 const adminRecords=attachAdminRecords(app,pool,{...options,rejectionCoordinator:async(pending,actor)=>{await workers.recoverRejectionNow(pending);return {success:true,message:'Driver rejected successfully. The rejection email was sent and the registration was disabled.',emailSent:true,driverRemoved:true,data:await adminRecords.byId(actor,String(pending._id))};}});
 const announcements=createWorkerAnnouncements(pool,options.workers);
 app.locals.postgresAnnouncements=announcements;
 app.locals.postgresWorkers=workers;
 if(finance)finance.mount(app);
 const driverWorkspace=options.driverWorkspace?createDriverWorkspace(pool,{...options.driverWorkspace,driverAuth:auth?.driver,sessions:auth?.sessions}):null;
 if(driverWorkspace){app.use('/api/driver',driverWorkspace.driverRouter);app.use('/api/driver-request',driverWorkspace.requestRouter);}
 if(options.tracking?.productionEnabled===true)app.use('/api/driver',createCaptainDashboardRouter(pool,{driverAuth:auth?.driver,clock:options.tracking.clock}));
 if(options.tracking?.productionEnabled===true)mountCaptainScreenReads(app,pool,{driverAuth:auth?.driver,clock:options.tracking.clock,notificationWrites:options.parentNotificationWrites===true});
 if(options.captainFcm===true){if(!auth||options.tracking?.productionEnabled!==true)throw new TypeError("Captain FCM requires production SQL authentication");mountCaptainFcmRegistration(app,pool,{sessions:auth.sessions});}
 if(tracking)tracking.mount(app);
 if(options.parentNotificationReads===true){
  if(!auth||options.tracking?.productionEnabled!==true)throw new TypeError('Parent notification reads require production PostgreSQL authentication');
  mountParentNotificationReads(app,pool,{sessions:auth.sessions});
  if(options.parentNotificationWrites===true)mountParentNotificationActions(app,pool,{sessions:auth.sessions});
 }
 if(auth&&options.tracking?.productionEnabled===true)app.use('/api/admin/announcements',createProductionAnnouncementRouter(pool,{sessions:auth.sessions}));
 if(auth)auth.mount(app);
 return Object.freeze({simpleRecords,instituteRecords,adminRecords,workers,announcements,auth,finance,tracking,driverWorkspace});
}
