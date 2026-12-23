-- Candidate only. Scoped removal; no table-level privileges are added to the app role.
BEGIN;
CREATE FUNCTION asan_app.remove_parent_child_profile(p_parent text, p_session text, p_child text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
AS $function$
DECLARE
  parent_row asan_app.parents%ROWTYPE;
  child_row asan_app.children%ROWTYPE;
  at_time timestamptz := statement_timestamp();
BEGIN
  IF p_parent IS NULL OR p_session IS NULL OR p_child IS NULL OR
     p_parent !~ '^[a-f0-9]{24}$' OR p_session !~ '^[a-f0-9]{24}$' OR p_child !~ '^[a-f0-9]{24}$' THEN
    RETURN 'INVALID';
  END IF;
  -- Lock in the same parent-first order as booking/offer acceptance.
  SELECT * INTO parent_row FROM asan_app.parents p WHERE p."_id"=p_parent FOR UPDATE;
  IF NOT FOUND OR parent_row."isActive" IS DISTINCT FROM true OR parent_row."deletedAt" IS NOT NULL THEN RETURN 'SESSION_INVALID'; END IF;
  PERFORM 1 FROM asan_app.authsessions s WHERE s."_id"=p_session AND s."accountId"=p_parent AND s.kind='parent'
    AND s."accountVersion"=parent_row."sessionVersion" AND s."revokedAt" IS NULL
    AND s."expiresAt">at_time AND s."lastRenewedAt">at_time-interval '7 days'
    AND s."instituteId" IS NOT DISTINCT FROM parent_row."instituteId" FOR SHARE;
  IF NOT FOUND THEN RETURN 'SESSION_INVALID'; END IF;
  IF parent_row."accountSource" IS DISTINCT FROM 'individual' OR parent_row."instituteId" IS NOT NULL THEN RETURN 'INSTITUTE_MANAGED'; END IF;
  SELECT * INTO child_row FROM asan_app.children c WHERE c."_id"=p_child AND c."parentId"=p_parent
    AND c."isActive"=true AND c."deletedAt" IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
  IF child_row."accountSource" IS DISTINCT FROM 'individual' OR child_row."instituteId" IS NOT NULL THEN RETURN 'INSTITUTE_MANAGED'; END IF;
  -- Lock related journey and finance rows before checking any terminal state.
  PERFORM 1 FROM asan_app.trips t WHERE t.parent=p_parent AND (t.child=p_child OR t.students ? p_child) FOR UPDATE;
  IF EXISTS(SELECT 1 FROM asan_app.trips t WHERE t.parent=p_parent AND (t.child=p_child OR t.students ? p_child)
      AND (t.status='in_transit' OR (t.status='waiting' AND t.students IS NOT NULL AND t.students<>'[]'::jsonb))) THEN RETURN 'ACTIVE_RIDE'; END IF;
  PERFORM 1 FROM asan_app.bookings b WHERE b."parentId"=p_parent AND (b."childId"=p_child OR b."childIds" ? p_child) FOR UPDATE;
  IF EXISTS(SELECT 1 FROM asan_app.bookings b WHERE b."parentId"=p_parent AND (b."childId"=p_child OR b."childIds" ? p_child)
       AND (b.status IN ('cancelled','expired') OR (b.status='active' AND b."serviceEndsAt" IS NOT NULL AND b."serviceEndsAt"<=at_time)) IS NOT TRUE) THEN RETURN 'ACTIVE_SERVICE'; END IF;
  IF EXISTS(SELECT 1 FROM asan_app.driverrequests r WHERE r."parentId"=p_parent AND r."childId"=p_child
       AND (r.status='Pending' OR (r.status='Assigned' AND NOT EXISTS(SELECT 1 FROM asan_app.bookings b
         WHERE b."_id"=r."bookingId" AND b."parentId"=p_parent AND (b.status IN ('cancelled','expired') OR (b.status='active' AND b."serviceEndsAt"<=at_time)))))) THEN RETURN 'OPEN_REQUEST'; END IF;
  PERFORM 1 FROM asan_app.invoices i WHERE i."parentId"=p_parent AND i."childId"=p_child FOR UPDATE;
  IF child_row."depositBalance">0 OR EXISTS(SELECT 1 FROM asan_app.invoices i WHERE i."parentId"=p_parent AND i."childId"=p_child
      AND (i.status IN ('Paid','Cancelled')) IS NOT TRUE AND i."paymentStatus" IS DISTINCT FROM 'Success')
      OR EXISTS(SELECT 1 FROM asan_app.booking_checkout_intents i WHERE i.parent_id=p_parent AND i.state<>'captured')
      OR EXISTS(SELECT 1 FROM asan_app.invoice_checkout_intents i WHERE i.parent_id=p_parent AND i.state<>'captured')
      OR EXISTS(SELECT 1 FROM asan_app.bookingpayments b WHERE b."parentId"=p_parent AND b.status IN ('CREATING','CREATED','ACTIVE','PENDING','REFUNDING','REFUND_FAILED')) THEN RETURN 'FINANCE_REVIEW'; END IF;
  IF EXISTS(SELECT 1 FROM asan_app.childlocationchangerequests r WHERE r."parentId"=p_parent AND r.status IN ('pending','approved','awaiting_payment')) THEN RETURN 'LOCATION_REVIEW'; END IF;
  -- Explicit column allowlist. Keep historical references and financial values; do not change payments or bookings.
  UPDATE asan_app.children SET "deletedAt"=at_time,"updatedAt"=at_time,"isActive"=false,
    "instituteReference"='DELETED-'||p_child,"monthlyTransportFee"=NULL,"pickupMode"=NULL,
    "pickupStopId"=NULL,"pickupStopName"=NULL,"assignedRouteId"=NULL,"assignedRouteName"=NULL,"assignedVehicleNumber"=NULL,
    "activeBookingId"=NULL,name='Deleted account',age=NULL,school=NULL,grade=NULL,status='absent',
    location=NULL,"dropLocationCoords"=NULL,"pickupTime"=NULL,"dropoffTime"=NULL,"eveningPickup"=NULL,"eveningDrop"=NULL,
    "pickupLocation"=NULL,"dropoffLocation"=NULL,"routeDistance"=NULL,"estimatedDuration"=NULL,"__v"=NULL
    WHERE "_id"=p_child AND "parentId"=p_parent AND "deletedAt" IS NULL;
  IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
  UPDATE asan_app.trips SET status='cancelled' WHERE parent=p_parent AND child=p_child AND status='waiting' AND (students IS NULL OR students='[]'::jsonb);
  UPDATE asan_app.trips SET "childName"='Deleted student',route=NULL,
    "morningDrop"=CASE WHEN "morningDrop"->>'publicId' IS NOT NULL THEN jsonb_build_object('publicId',"morningDrop"->>'publicId','expiresAt',at_time,'uploadStatus','uploaded') ELSE NULL END,
    "afternoonPickup"=CASE WHEN "afternoonPickup"->>'publicId' IS NOT NULL THEN jsonb_build_object('publicId',"afternoonPickup"->>'publicId','expiresAt',at_time,'uploadStatus','uploaded') ELSE NULL END
    WHERE parent=p_parent AND child=p_child;
  UPDATE asan_app.childlocationchangerequests SET "parentName"='Deleted account',"parentPhone"='',"childName"='Deleted student',reason='Child profile removed',
    "proposedAddress"='',"proposedCoordinates"=NULL,"proposedSchoolAddress"='',"proposedSchoolCoordinates"=NULL,"nextQuote"=NULL
    WHERE "parentId"=p_parent AND "childId"=p_child;
  DELETE FROM asan_app.pushdeliveries d WHERE d.data->>'notificationId' IN (SELECT n."_id" FROM asan_app.notifications n WHERE n.child=p_child);
  DELETE FROM asan_app.notifications WHERE child=p_child;
  UPDATE asan_app.admin_activity_events SET details=details-ARRAY['name','email','phone','address','parentName','parentPhone','childName']::text[]
    WHERE "recordId"=p_child AND collection='children';
  -- Child deletion trigger fences pending/in-flight jobs; scrub any remaining eligible outbox payload.
  UPDATE asan_app.admin_email_outbox SET status='cancelled',message='{}'::jsonb
    WHERE status IN ('pending','failed') AND "_id" IN (SELECT 'activity-'||e."_id" FROM asan_app.admin_activity_events e WHERE e."recordId"=p_child AND e.collection='children');
  RETURN 'REMOVED';
END;
$function$;
REVOKE ALL ON FUNCTION asan_app.remove_parent_child_profile(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asan_app.remove_parent_child_profile(text,text,text) TO asanrides_prod_app;
COMMIT;
