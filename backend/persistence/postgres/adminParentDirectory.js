/**
 * Admin's existing individual-parent directory. Institute accounts belong to
 * their separate tenant directory and never appear here. Explicit fields
 * prevent accidental exposure of session data, notification tokens or GPS.
 */
export function mountAdminParentDirectory(router,database,requireAdmin){
 if(typeof router?.get!=='function'||typeof database?.query!=='function'||typeof requireAdmin!=='function')throw new TypeError('Admin parent directory requires SQL and staff authentication');
 router.get('/',requireAdmin,async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  if(!['superadmin','reviewer'].includes(req.admin?.role)||req.admin?.isActive!==true)return res.status(403).json({success:false,message:'Admin access is restricted.'});
  try{
   const {rows}=await database.query(
    'SELECT p."_id",p.name,p.email,p.phone,p.address,p."createdAt",p."driverId",p."driverIds",p."accountSource",p."isActive",'+
    ' coalesce(k.children,\'[]\'::jsonb) children,d.driver'+
    ' FROM asan_app.active_parents p'+
    ' LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object(\'_id\',c."_id",\'name\',c.name,\'school\',c.school,\'grade\',c.grade,\'age\',c.age,\'status\',c.status) ORDER BY c.name,c."_id") children'+
    ' FROM asan_app.active_children c WHERE c."parentId"=p."_id" AND c."isActive"=true AND coalesce(c."accountSource",\'individual\')=\'individual\' AND c."instituteId" IS NULL) k ON true'+
    ' LEFT JOIN LATERAL (SELECT jsonb_build_object(\'driverId\',v."driverId",\'name\',v.name,\'phone\',v.phone,\'vehicleNumber\',v."vehicleNumber",\'vehicleType\',v."vehicleType",\'status\',v.status) driver'+
    ' FROM asan_app.active_drivers v WHERE v."driverId"=p."driverId" AND v."isActive"=true AND coalesce(v."accountSource",\'individual\')=\'individual\' AND v."instituteId" IS NULL ORDER BY v."_id" LIMIT 1) d ON true'+
    ' WHERE p."isActive"=true AND coalesce(p."accountSource",\'individual\')=\'individual\' AND p."instituteId" IS NULL ORDER BY p."createdAt" DESC NULLS LAST,p."_id"'
   );
   return res.json({success:true,data:rows});
  }catch(error){
   return res.status(503).json({success:false,code:'POSTGRES_ADMIN_PARENT_DIRECTORY_UNAVAILABLE',message:'Unable to load parent accounts. Please retry.'});
  }
 });
}
