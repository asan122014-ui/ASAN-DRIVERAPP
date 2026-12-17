export async function postgresAdminOperation(req,res,operation){
 const repository=req.app.locals.adminRecords;
 try{
  let body;
  if(operation==='dashboard'||operation==='analytics')body={success:true,data:await repository[operation](req.admin)};
  if(operation==='drivers'||operation==='logs'){const data=await repository[operation](req.admin,req.query);body={success:true,count:data.length,data};}
  if(operation==='byId')body={success:true,data:await repository.byId(req.admin,req.params.id)};
  if(operation==='approve'||operation==='reject'){
   body=await repository[operation](req.admin,req.params.id,req.body?.reason);
   const driver=body.data,approved=operation==='approve';
   const payload={driverMongoId:approved?String(driver._id):driver.originalDriverMongoId,driverId:driver.driverId??null,status:approved?'approved':'rejected',...(approved?{approvedAt:driver.approvedAt}:{rejectionId:String(driver._id),reason:driver.rejectionReason,rejectionReason:driver.rejectionReason,rejectedAt:driver.rejectedAt,code:'DRIVER_REJECTED'})};
   const io=req.app.locals.postgresAuth?null:req.app.get('io');if(io){if(payload.driverId)io.to(payload.driverId).emit(approved?'driver_approved':'driver_rejected',payload);if(!approved)io.to('driver:'+payload.driverMongoId).emit('driver_rejected',payload);io.to('admin').emit('driver_status_changed',payload);}
  }
  return res.status(200).json(body);
 }catch(error){return res.status(error.status??500).json({success:false,message:error.status?error.message:'Unable to complete the admin operation.'});}
}
