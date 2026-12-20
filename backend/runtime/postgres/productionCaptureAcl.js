// Intended for the production app role. This reads PostgreSQL ACLs only.
const table = (privileges, names) => names.flatMap(name => privileges.map(privilege => ({name,privilege})));
const columns = (name,privileges,names) => names.flatMap(column => privileges.map(privilege=>({name,column,privilege})));
export const productionCapturePermissions=Object.freeze([
 ...table(['SELECT'],['bookings','bookingpayments','booking_checkout_intents','invoices','invoice_checkout_intents',
  'children','driverpayouts','active_drivers','childlocationchangerequests','parents','drivers','institutes','live_payment_webhook_inbox','loginbudgets']),
 ...table(['INSERT'],['bookingpayments','booking_checkout_intents','invoice_checkout_intents','notifications','pushdeliveries','live_payment_webhook_inbox','loginbudgets','admin_activity_events']),
 ...table(['UPDATE'],['live_payment_webhook_inbox','loginbudgets']),
 ...columns('notifications',['SELECT'],['_id']),
 ...columns('driverpayouts',['INSERT'],['_id','bookingId','invoiceId','driverId','installment','amount','sourceHash','createdAt','updatedAt']),
 ...columns('bookings',['UPDATE'],['paymentId','paidAt','serviceStartsAt','serviceEndsAt','status','updatedAt']),
 ...columns('bookingpayments',['UPDATE'],['orderId','status','paymentId','paidAt','updatedAt']),
 ...columns('booking_checkout_intents',['UPDATE'],['state','updated_at','provider_order_id','provider_payment_id']),
 ...columns('invoice_checkout_intents',['UPDATE'],['state','updated_at','provider_order_id','provider_payment_id']),
 ...columns('invoices',['UPDATE'],['status','paymentStatus','paymentMethod','paidAt','razorpayPaymentId','razorpaySignature','razorpayOrderId','razorpayOrderLockToken','razorpayOrderLockExpiresAt','updatedAt']),
 ...columns('children',['UPDATE'],['driverId','activeBookingId','updatedAt']),
 ...columns('parents',['UPDATE'],['driverId','driverIds','updatedAt']),
].map(Object.freeze));

export async function productionCaptureAcl(client){
 const result=await client.query(`WITH required AS (
   SELECT entry.*,to_regclass(format('asan_app.%I',entry.name)) AS oid
   FROM jsonb_to_recordset($1::jsonb) AS entry(name text, "column" text, privilege text)
 ), checks AS (
   SELECT CASE WHEN oid IS NULL THEN false
    WHEN "column" IS NULL THEN has_table_privilege(current_user,oid,privilege)
    ELSE has_column_privilege(current_user,oid,"column",privilege) END AS present
   FROM required
 ) SELECT count(*)::int AS checked,
   count(*) FILTER (WHERE present IS NOT TRUE)::int AS missing,
   current_database()='asanrides_prod' AND current_user='asanrides_prod_app' AS expected_role,
   NOT has_any_column_privilege(current_user,'asan_app.driverpayouts','UPDATE')
   AND NOT has_table_privilege(current_user,'asan_app.driverpayouts','DELETE')
   AND NOT has_column_privilege(current_user,'asan_app.driverpayouts','status','INSERT')
   AND NOT has_column_privilege(current_user,'asan_app.driverpayouts','proof','INSERT')
   AND has_function_privilege(current_user,'asan_app.geo_point(jsonb)','EXECUTE')
   AND NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['lock_checkout_booking_driver','lock_checkout_invoice_institute','lock_checkout_invoice_driver']) AS f(name)
    LEFT JOIN pg_proc fn ON fn.oid=to_regprocedure(format('asan_app.%I(text,text)',f.name))
    WHERE fn.oid IS NULL OR fn.prosecdef IS NOT TRUE OR fn.proowner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
      OR has_function_privilege(current_user,fn.oid,'EXECUTE') IS NOT TRUE
      OR EXISTS (SELECT 1 FROM aclexplode(coalesce(fn.proacl,acldefault('f',fn.proowner))) acl
                 WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE')
   )
   AND EXISTS (
    SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
    WHERE d.adrelid='asan_app.driverpayouts'::regclass AND a.attname='status'
      AND pg_get_expr(d.adbin,d.adrelid)=quote_literal('Pending')||'::text'
   )
   AND NOT has_table_privilege(current_user,'asan_app.live_payment_webhook_inbox','DELETE') AS restricted
 FROM checks`,[JSON.stringify(productionCapturePermissions)]);
 const row=result.rows[0];
 if(row?.checked!==productionCapturePermissions.length||row.expected_role!==true||row.restricted!==true)return {ready:false,missing:null};
 return {ready:row.missing===0,missing:row.missing};
}
