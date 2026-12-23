// Boot-time assembly only. The owner supplies an Express app and SQL-only
// routers before any shipping routes are mounted. This never opens a connection
// or listener, or enables the shipping PostgreSQL startup gate.
export function mountPostgresAuthRoutes(app, {
 parentRouter, parentEmailRouter, parentProfileRouter, parentChildRouter, parentDeviceRouter, driverRouter, adminRouter, instituteRouter,
 authenticateAdmin, authenticateInstitute, ingress
}) {
 if (!app?.locals || typeof app.use !== 'function') throw new TypeError('Express app required');
 if (app.locals.postgresAuth) throw new TypeError('PostgreSQL auth is already mounted');
 const mounts = [
  ['/api/parent-auth', parentRouter], ['/api/parent/email', parentEmailRouter],
  ['/api/driver-auth', driverRouter], ['/api/admin-auth', adminRouter],
  ['/api/parent', parentProfileRouter]
 ];
 if ([...mounts.map(([, router]) => router), instituteRouter, authenticateAdmin, authenticateInstitute].some(handler => typeof handler !== 'function')) {
  throw new TypeError('Complete PostgreSQL authentication adapters required');
 }
 // Prevent unsupported methods/routes from falling through to a legacy Mongo
 // auth handler. Other feature namespaces are not enabled by this function.
 const held = (_req, res) => res.status(501).json({success:false, code:'POSTGRES_AUTH_ROUTE_HOLD', message:'This route is not part of PostgreSQL authentication.'});
 if(parentChildRouter)mounts.push(['/api/child',parentChildRouter]);
 if(parentDeviceRouter)mounts.push(['/api/auth',parentDeviceRouter]);
 const layers=path=>ingress?[ingress(path)]:[];
 const noStore=(_req,res,next)=>{res.set('Cache-Control','no-store');next();};
 for (const [path, router] of mounts) app.use(path, noStore, ...layers(path), router, held);
 // Legacy Parent list and remove-profile URLs use the same owner-checked
 // routes as /api/child. No add, edit or Captain routes are aliased.
 if(parentChildRouter)app.use('/api/children',(req,res,next)=>{
  const list=req.method==='GET'&&/^\/parent\/[^/]+\/?$/.test(req.path);
  const remove=req.method==='DELETE'&&/^\/[a-f0-9]{24}\/?$/.test(req.path);
  if(!list&&!remove)return next();
  res.set('Cache-Control','private, no-store');
  return parentChildRouter(req,res,next);
 });
 app.use('/api/institute/auth', noStore);
 app.use('/api/institute', ...layers('/api/institute'), instituteRouter);
 app.use('/api/institute/auth', held);
 app.use('/api/institute/institutes', held);
 app.locals.postgresAuth = Object.freeze({authenticateAdmin, authenticateInstitute});
 return app.locals.postgresAuth;
}
