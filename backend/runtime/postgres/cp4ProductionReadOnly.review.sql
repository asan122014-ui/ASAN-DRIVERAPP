-- CP4 readback only. No credential output, writes, grants, or login changes.
BEGIN READ ONLY;
DO $$
BEGIN
 IF current_database() <> 'asanrides_prod' OR
    NOT EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl) OR
    NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='asanrides_prod_app'
     AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls)
 THEN RAISE EXCEPTION 'Unexpected CP4 production readback context';
 END IF;
END $$;
SELECT ordinal,name,digest FROM asan_app.runtime_migrations ORDER BY ordinal;
SELECT
 (SELECT count(*) FROM asan_app.admins WHERE "isActive" IS TRUE AND "deletedAt" IS NULL) AS active_admins,
 NOT EXISTS(SELECT 1 FROM asan_app.parents) AS no_parent_records,
 NOT EXISTS(SELECT 1 FROM asan_app.drivers) AS no_driver_records,
 NOT EXISTS(SELECT 1 FROM asan_app.institutes) AS no_institute_records,
 NOT EXISTS(SELECT 1 FROM asan_app.children) AS no_student_records,
 NOT EXISTS(SELECT 1 FROM asan_app.bookings) AS no_bookings,
 NOT EXISTS(SELECT 1 FROM asan_app.trips) AS no_trips,
 NOT EXISTS(SELECT 1 FROM asan_app.bookingpayments) AS no_booking_payments;
WITH needed AS (
 SELECT 'notifications' AS table_name, unnest(ARRAY['_id','parent','child','recipientType','title','message','type','priority','read','readAt','createdAt']) AS column_name
 UNION ALL SELECT 'trips', unnest(ARRAY['_id','tracking_run_id','driverId','parent','child','tripType','status','pickupStatus','pickupTime','dropStatus','dropTime','childName','route','routeDistanceKm','amount','paymentReceived','paymentMethod','paymentReceivedAt','startTime','endTime','duration','createdAt','updatedAt','instituteId','instituteRouteName'])
 UNION ALL SELECT 'children', unnest(ARRAY['_id','parentId','name','status','school','grade','instituteId','accountSource','deletedAt'])
 UNION ALL SELECT 'parents', unnest(ARRAY['_id','name','instituteId','accountSource'])
 UNION ALL SELECT 'drivers', unnest(ARRAY['driverId','instituteId','name','vehicleNumber','vehicleType'])
)
SELECT table_name, count(*) FILTER (WHERE NOT COALESCE(has_column_privilege('asanrides_prod_app',to_regclass(format('asan_app.%I',table_name)),column_name,'SELECT'),false)) AS missing_read_columns
FROM needed GROUP BY table_name ORDER BY table_name;
ROLLBACK;