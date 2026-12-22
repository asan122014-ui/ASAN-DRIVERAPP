const fail=()=>Object.assign(Error('Captain registration database permissions are incomplete'),{code:'SQL_CAPTAIN_REGISTRATION_ACL_REQUIRED'});
export async function assertCaptainRegistrationAcl(pool){
 const columns={
  drivers:{INSERT:['_id','name','email','phone','address','vehicleNumber','vehicleType','vehicleModel','licenseNumber','homeLocation','location','driverId','status','accountSource','isActive','isOnline','currentStatus','sessionVersion','createdAt','updatedAt','licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack','profilePhoto','profilePhotoPublicId']},
  driver_registration_attempts:{SELECT:['id','email','phone','vehicle_number','license_number','status','driver_id','expires_at','created_at','updated_at'],INSERT:['id','email','phone','vehicle_number','license_number','status','expires_at'],UPDATE:['status','driver_id','email','phone','vehicle_number','license_number','updated_at','expires_at']},
  driver_registration_assets:{SELECT:['id','attempt_id','field','reference','state'],INSERT:['id','attempt_id','field','reference','state'],UPDATE:['state']}
 };
 const expected=Object.entries(columns).flatMap(([table,ops])=>Object.entries(ops).flatMap(([op,cols])=>cols.map(column=>({table,op,column}))));
 const q=await pool.query("SELECT coalesce(bool_and(has_column_privilege(current_user,format('asan_app.%I',x.\"table\"),x.\"column\",x.op)),false) AS ready FROM jsonb_to_recordset($1::jsonb) x(\"table\" text,op text,\"column\" text)",[JSON.stringify(expected)]);
 if(q.rows[0]?.ready!==true)throw fail();
 const functions=await pool.query("SELECT has_function_privilege(current_user,'asan_app.geo_point(jsonb)','EXECUTE') AS ready");
 if(functions.rows[0]?.ready!==true)throw fail();
}
export function createCaptainRegistrationCleanup(registration,{schedule=setTimeout,cancel=clearTimeout,onError=()=>process.stderr.write('SQL_CAPTAIN_REGISTRATION_CLEANUP_FAILED\\n')}={}){
 let active,timer,closed=false,started=false;
 const queue=()=>{if(!closed){timer=schedule(tick,60000);timer?.unref?.();}};
 function tick(){timer=undefined;if(closed||active)return;active=Promise.resolve().then(()=>registration.cleanup({batchSize:4})).catch(()=>onError()).finally(()=>{active=undefined;queue();});return active;}
 return Object.freeze({start(){if(!started&&!closed){started=true;queue();}},async stop(){closed=true;if(timer!==undefined)cancel(timer);await active;}});
}
