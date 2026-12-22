import {createPostgresAuthIngress} from './authIngress.js';
import {createMobileSessionHttp} from './authSessionHttp.js';
import {mountPostgresAuthRoutes} from './authMount.js';
import {createPostgresOtp} from './authOtp.js';
import {createPostgresStaffAuth} from './staffAuth.js';
import {mountAdminParentDirectory} from './adminParentDirectory.js';

/** Build the guarded local composition from concrete SQL role/session services.
 * Constructors must be side-effect free and share the runtime's owned pool. */
export function preparePostgresAuth(pool,options,{createSessions,createParent,createDriver,createDriverRouter}){
 if(!options||typeof options!=='object')throw new TypeError('Explicit PostgreSQL auth configuration required');
 if([createSessions,createParent,createDriver,createDriverRouter].some(factory=>typeof factory!=='function'))throw new TypeError('Complete PostgreSQL auth factories required');
 const sessions=createSessions(pool,options.sessions);
 const otp=createPostgresOtp(pool,options.otp);
 if(Buffer.from(options.sessions.secret).equals(Buffer.from(options.otp.secret)))throw new TypeError('Separate SQL session and OTP keys are required');
 const parent=createParent(pool,{...options.parent,sessions,otp});
 const driver=createDriver(pool,{...options.driver,sessions,otp});
 if(options.driver?.rejectionSecret!==undefined){
  const rejectionKey=Buffer.from(options.driver.rejectionSecret);
  if([options.sessions.secret,options.otp.secret].some(key=>rejectionKey.equals(Buffer.from(key))))throw new TypeError('A separate Captain rejection key is required');
 }
 const staff=createPostgresStaffAuth(pool,{...options.staff,sessions,otp});
 mountAdminParentDirectory(parent.profileRouter,pool,staff.requireAdmin);
 const withMobileSessions=(kind,roleRouter)=>{
  const router=createMobileSessionHttp({
   refresh:credential=>sessions.refreshSession({...credential,kind}),
   logout:credential=>sessions.revokeSession({...credential,kind})
  });
  router.use(roleRouter);
  return router;
 };
 const parentRouter=withMobileSessions('parent',parent.authRouter);
 const driverRouter=withMobileSessions('driver',createDriverRouter(driver));
 const ingress=createPostgresAuthIngress(pool,{...options.ingress,secret:options.otp.secret});
 const mount=app=>mountPostgresAuthRoutes(app,{
  parentRouter,parentEmailRouter:parent.emailRouter,parentProfileRouter:parent.profileRouter,parentChildRouter:parent.childRouter,parentDeviceRouter:parent.deviceRouter,
  driverRouter,adminRouter:staff.adminRouter,instituteRouter:staff.instituteRouter,
  authenticateAdmin:staff.authenticateAdmin,authenticateInstitute:staff.authenticateInstitute,ingress
 });
 return Object.freeze({sessions,otp,parent,driver,staff,mount});
}
