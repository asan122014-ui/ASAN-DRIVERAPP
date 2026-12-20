import express from 'express';
import {createSchoolOfferQueue} from './schoolOfferQueue.js';
import {createSchoolOfferHttp} from './schoolOfferHttp.js';

export const SCHOOL_OFFER_V1_PATH='/api/school-offers/v1';

// Private verification assembly only; do not import it from shipping startup.
// Mount with an owned SQL pool and the same production authentication services,
// on loopback and before the global JSON parser. There is no Mongo or legacy
// route fallback, provider call, or timer.
export function createPrivateSchoolOfferV1(pool,{config,auth}={}){
 if(config?.purpose!=='production'||config.host!=='127.0.0.1'||
    config.deploymentTarget!==undefined||config.database?.expectedDatabase!=='asanrides_prod'||
    !auth?.sessions||!auth?.driver)
  throw TypeError('Private PostgreSQL School offer verification required');
 const router=express.Router({strict:true,caseSensitive:true});
 router.use('/admin-queue',createSchoolOfferQueue(pool,{sessions:auth.sessions}));
 router.use(createSchoolOfferHttp(pool,{testOnly:true,sessions:auth.sessions,driverAuth:auth.driver,includeDetails:false,requireSuperAdminDispatch:true}));
 return router;
}
