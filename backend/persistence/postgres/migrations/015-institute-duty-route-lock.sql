-- Local candidate only. Do not apply outside reviewed production migration.
BEGIN;
CREATE FUNCTION asan_app.lock_institute_duty_routes(p_institute_id text, p_driver_account_id text, p_driver_id text)
RETURNS TABLE ("_id" text,id text,"routeDriverId" text,"assignmentRevision" numeric,data jsonb,stops jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
 SELECT r."_id",r.id,r."routeDriverId",r."assignmentRevision",
        pg_catalog.jsonb_build_object(
           'Assigned driver ID',r.data->'Assigned driver ID',
           'Assigned vehicle',r.data->'Assigned vehicle',
           'Route name',r.data->'Route name',
           'Pickup mode',r.data->'Pickup mode'),
        r.stops
 FROM asan_app.institute_records AS r
 JOIN asan_app.institutes AS i ON i.name=r."instituteName"
 JOIN asan_app.drivers AS d ON d."instituteId"=i."_id"
 WHERE i."_id"=p_institute_id AND d."_id"=p_driver_account_id
   AND d."driverId"=p_driver_id AND length(d."driverId") BETWEEN 1 AND 100
   AND d."accountSource"='institute' AND d."isActive" AND d."deletedAt" IS NULL
   AND d.status='approved'
   AND r.module='Routes' AND (r."routeDriverId"=p_driver_id OR r.data->>'Assigned driver ID'=p_driver_id)
 ORDER BY r."_id"
 LIMIT 2
 FOR SHARE OF r
$function$;
REVOKE ALL ON FUNCTION asan_app.lock_institute_duty_routes(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asan_app.lock_institute_duty_routes(text,text,text) TO asanrides_prod_app;
COMMIT;
