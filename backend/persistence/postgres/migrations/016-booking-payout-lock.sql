-- Candidate production-only migration. Locks existing installments; never marks them paid.
BEGIN;
CREATE FUNCTION asan_app.lock_booking_payout_installments(p_booking_id text)
RETURNS TABLE ("_id" text,"invoiceId" text,"driverId" text,"sourceHash" text,amount numeric,installment text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
AS $function$
 SELECT dp."_id",dp."invoiceId",dp."driverId",dp."sourceHash",dp.amount,dp.installment
 FROM asan_app.driverpayouts AS dp
 JOIN asan_app.bookings AS b ON b."_id"=dp."bookingId"
 JOIN asan_app.bookingpayments AS p ON p."_id"=b."paymentId" AND p."bookingId"=b."_id" AND p."parentId"=b."parentId"
 WHERE b."_id"=p_booking_id AND p_booking_id ~ '^[a-f0-9]{24}$'
   AND b.status IN ('active','expired')
   AND p.status='PAID' AND p.environment='production' AND p.provider='razorpay'
 ORDER BY dp.installment,dp."_id"
 LIMIT 3
 FOR UPDATE OF dp
$function$;
REVOKE ALL ON FUNCTION asan_app.lock_booking_payout_installments(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asan_app.lock_booking_payout_installments(text) TO asanrides_prod_app;
COMMIT;
