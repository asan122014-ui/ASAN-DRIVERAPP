CREATE FUNCTION asan_app.lock_checkout_booking_driver(p_booking_id text, p_parent_id text)
RETURNS TABLE ("_id" text,"driverId" text,"fcmTokens" jsonb,"accountSource" text,"instituteId" text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
 SELECT d."_id",d."driverId",d."fcmTokens",d."accountSource",d."instituteId"
 FROM asan_app.bookings b JOIN asan_app.drivers d ON d."driverId"=b."assignedDriverId"
 WHERE b."_id"=p_booking_id AND b."parentId"=p_parent_id
 AND p_booking_id ~ '^[a-f0-9]{24}$' AND p_parent_id ~ '^[a-f0-9]{24}$'
 AND b.status IN ('awaiting_payment','active','expired')
 AND d.status='approved' AND d."isActive"=true AND d."deletedAt" IS NULL
 AND d."accountSource"='individual' AND d."instituteId" IS NULL
 FOR SHARE OF d
$fn$;
CREATE FUNCTION asan_app.lock_checkout_invoice_institute(p_invoice_id text, p_parent_id text)
RETURNS TABLE ("_id" text,name text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
 SELECT i."_id",i.name
 FROM asan_app.invoices v JOIN asan_app.institutes i ON i."_id"=v."instituteId" AND i.name=v."instituteName"
 WHERE v."_id"=p_invoice_id AND v."parentId"=p_parent_id AND v."billingSource"='institute_fixed'
 AND p_invoice_id ~ '^[a-f0-9]{24}$' AND p_parent_id ~ '^[a-f0-9]{24}$'
 FOR SHARE OF i
$fn$;
CREATE FUNCTION asan_app.lock_checkout_invoice_driver(p_invoice_id text, p_parent_id text)
RETURNS TABLE ("_id" text,"driverId" text,"instituteId" text,"instituteName" text,"accountSource" text,"isActive" boolean,"deletedAt" timestamptz,status text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $fn$
 SELECT d."_id",d."driverId",d."instituteId",d."instituteName",d."accountSource",d."isActive",d."deletedAt",d.status
 FROM asan_app.invoices v JOIN asan_app.drivers d ON d."driverId"=v."driverId" AND d."instituteId"=v."instituteId" AND d."instituteName"=v."instituteName"
 WHERE v."_id"=p_invoice_id AND v."parentId"=p_parent_id AND v."billingSource"='institute_fixed'
 AND p_invoice_id ~ '^[a-f0-9]{24}$' AND p_parent_id ~ '^[a-f0-9]{24}$'
 AND d.status='approved' AND d."isActive"=true AND d."deletedAt" IS NULL AND d."accountSource"='institute'
 FOR SHARE OF d
$fn$;
REVOKE ALL ON FUNCTION asan_app.lock_checkout_booking_driver(text,text),asan_app.lock_checkout_invoice_institute(text,text),asan_app.lock_checkout_invoice_driver(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asan_app.lock_checkout_booking_driver(text,text),asan_app.lock_checkout_invoice_institute(text,text),asan_app.lock_checkout_invoice_driver(text,text) TO asanrides_prod_app;
GRANT SELECT ON TABLE asan_app."booking_checkout_intents" TO asanrides_prod_app;
GRANT INSERT ON TABLE asan_app."booking_checkout_intents" TO asanrides_prod_app;
GRANT UPDATE ("provider_order_id", "provider_payment_id", "state", "updated_at") ON TABLE asan_app."booking_checkout_intents" TO asanrides_prod_app;
GRANT INSERT ON TABLE asan_app."bookingpayments" TO asanrides_prod_app;
GRANT UPDATE ("orderId", "paidAt", "paymentId", "status", "updatedAt") ON TABLE asan_app."bookingpayments" TO asanrides_prod_app;
GRANT UPDATE ("paidAt", "paymentId", "serviceEndsAt", "serviceStartsAt", "status") ON TABLE asan_app."bookings" TO asanrides_prod_app;
GRANT SELECT ON TABLE asan_app."childlocationchangerequests" TO asanrides_prod_app;
GRANT UPDATE ("activeBookingId", "driverId") ON TABLE asan_app."children" TO asanrides_prod_app;
GRANT SELECT ON TABLE asan_app."driverpayouts" TO asanrides_prod_app;
GRANT INSERT ("_id", "amount", "bookingId", "createdAt", "driverId", "installment", "invoiceId", "sourceHash", "updatedAt") ON TABLE asan_app."driverpayouts" TO asanrides_prod_app;
GRANT SELECT ON TABLE asan_app."invoice_checkout_intents" TO asanrides_prod_app;
GRANT INSERT ON TABLE asan_app."invoice_checkout_intents" TO asanrides_prod_app;
GRANT UPDATE ("provider_order_id", "provider_payment_id", "state", "updated_at") ON TABLE asan_app."invoice_checkout_intents" TO asanrides_prod_app;
GRANT UPDATE ("paidAt", "paymentMethod", "paymentStatus", "razorpayOrderId", "razorpayOrderLockExpiresAt", "razorpayOrderLockToken", "razorpayPaymentId", "razorpaySignature", "status", "updatedAt") ON TABLE asan_app."invoices" TO asanrides_prod_app;
GRANT INSERT ON TABLE asan_app."notifications" TO asanrides_prod_app;
GRANT UPDATE ("driverId", "driverIds") ON TABLE asan_app."parents" TO asanrides_prod_app;
GRANT INSERT ON TABLE asan_app."pushdeliveries" TO asanrides_prod_app;
