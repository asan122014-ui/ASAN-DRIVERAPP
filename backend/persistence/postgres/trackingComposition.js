import express from 'express';
import {createTrackingLocation,createTrackingSnapshotRouter} from './trackingLocation.js';
import {createPostgresTrackingSockets} from './trackingSockets.js';
import {createTripReadsRouter} from './tripReads.js';
import {createPostgresInstituteDutyTrips} from './instituteDutyTrips.js';
import {createPostgresInstituteDutyViews} from './instituteDutyViews.js';
import {createInstituteDutyReports} from './instituteDutyReports.js';

const noStore=(_req,res,next)=>{res.set('Cache-Control','private, no-store');next();};
const held=(_req,res)=>res.status(501).json({success:false,code:'POSTGRES_TRACKING_ROUTE_HOLD',message:'This operation is not enabled in the PostgreSQL tracking checkpoint.'});

function holdLegacyInstituteTelemetry(req,res,next){
 // No fallback to Mongo or to profile-cached coordinates / guessed legacy trips.
 let path;
 try{path=decodeURIComponent(req.path).replace(/\/+$/,'').toLowerCase();}
 catch{return res.status(400).json({success:false,message:'Invalid request path.'});}
 // Let only the scoped management summary reach the authenticated route.
 // Live telemetry and legacy dashboard descendants remain blocked.
 if(path==='/dashboard'&&['GET','HEAD'].includes(req.method))return next();
 if(/^\/(dashboard|live-map|map-points|live-tracking)(?:\/|$)/.test(path)||
    /^\/records\/(?:trips|live tracking|attendance)(?:\/|$)/.test(path)||
    /^\/duty(?:\/|$)/.test(path))return held(req,res);
 return next();
}

export function preparePostgresTracking(pool,{auth,config}){
 if(!auth?.sessions||((config?.testOnly===true)===(config?.productionEnabled===true)))throw new TypeError('Tracking requires authentication and one explicit runtime mode');
 if(config.productionEnabled===true&&['read','upload','remove'].some(key=>typeof config.photoStorage?.[key]!=='function'))throw new TypeError('Production tracking requires protected trip photos');
 const {sessions}=auth,clock=config.clock??Date.now;
 const location=createTrackingLocation(pool,{sessions,clock});
 const duty=createPostgresInstituteDutyTrips(pool,{sessions,clock,photoStorage:config.photoStorage,productionRouteLock:config.productionEnabled===true});
 const views=createPostgresInstituteDutyViews(pool,{sessions,clock,trackingAccess:location.trackingAccess});
 const reports=createInstituteDutyReports(pool,{sessions,clock});
 const tripReads=createTripReadsRouter(pool,{authenticate:sessions.verifyAccess,clock});
 const snapshot=createTrackingSnapshotRouter(location);
 let installed=null;
 function mount(app){
  if(app.locals.postgresTracking)throw new TypeError('PostgreSQL tracking is already mounted');
  const body=express.json({limit:'32kb'});
  const parserErrors=(error,_req,res,next)=>{
   if(['entity.too.large','entity.parse.failed'].includes(error?.type))return res.status(error.status).json({success:false,message:'Invalid request body.'});
   return next(error);
  };
  app.use('/api/trip',noStore,body,duty.router,tripReads,held,parserErrors);
  app.use('/api/driver',noStore,snapshot,held);
  app.use('/api/institute-app',noStore,views.router,held);
  app.use('/api/institute',noStore,reports.router,holdLegacyInstituteTelemetry);
  app.locals.postgresTracking=true;
 }
 function prepareSockets(io){
  if(installed)throw new TypeError('Tracking socket adapter already prepared');
  installed=createPostgresTrackingSockets(io,pool,{
   sessions,clock,testOnly:config.testOnly===true,productionEnabled:config.productionEnabled===true,leaseMs:config.leaseMs,instanceId:config.instanceId,
   canSubscribe:location.canSubscribe,submitPoint:location.submitPoint,pointForParent:location.pointForParent
  });
  return installed;
 }
 // Socket registration requires the separate explicit prepare/start calls. No
 // timer, listener, live provider, mutable prod setting or legacy adapter here.
 return Object.freeze({mount,prepareSockets,location,duty,views,reports});
}
