-- Task 4 additive migration. Apply AFTER operational-schema.sql, once, in a transaction.
CREATE TABLE asan_app.worker_jobs (
  key text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('email','push','storage','rejection')),
  target text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','failed','uncertain','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  first_attempt_at timestamptz,
  lease text,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX worker_jobs_due ON asan_app.worker_jobs(kind,status,available_at);
CREATE UNIQUE INDEX worker_jobs_lease ON asan_app.worker_jobs(lease) WHERE lease IS NOT NULL;
-- A committed account deletion cancels both fresh and in-flight sidecars. Dispatch
-- also rechecks source records; fencing prevents stale acknowledgments reviving jobs.
CREATE FUNCTION asan_app.worker_cancel_deleted_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW."deletedAt" IS NOT NULL AND OLD."deletedAt" IS NULL THEN
  UPDATE asan_app.admin_email_outbox SET status='cancelled',message='{}',lease=NULL,"leaseUntil"=NULL
   WHERE status IN ('pending','processing','failed','uncertain') AND "_id" IN
   (SELECT 'activity-'||"_id" FROM asan_app.admin_activity_events WHERE collection=TG_TABLE_NAME AND "recordId"=NEW."_id");
  UPDATE asan_app.worker_jobs SET status='cancelled',lease=NULL,lease_until=NULL,updated_at=CURRENT_TIMESTAMP
   WHERE status IN ('pending','processing','uncertain') AND kind='email' AND target IN
   (SELECT 'activity-'||"_id" FROM asan_app.admin_activity_events WHERE collection=TG_TABLE_NAME AND "recordId"=NEW."_id");
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER worker_cancel_parent AFTER UPDATE ON asan_app.parents FOR EACH ROW EXECUTE FUNCTION asan_app.worker_cancel_deleted_account();
CREATE TRIGGER worker_cancel_driver AFTER UPDATE ON asan_app.drivers FOR EACH ROW EXECUTE FUNCTION asan_app.worker_cancel_deleted_account();
CREATE TRIGGER worker_cancel_child AFTER UPDATE ON asan_app.children FOR EACH ROW EXECUTE FUNCTION asan_app.worker_cancel_deleted_account();
REVOKE ALL ON FUNCTION asan_app.worker_cancel_deleted_account() FROM PUBLIC;
-- Capture business changes in the SAME PostgreSQL transaction as the write.
-- No MongoDB change stream/checkpoint is opened by the SQL runtime.
CREATE FUNCTION asan_app.capture_worker_activity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source jsonb; before_row jsonb; details jsonb; changed jsonb; event_id text;
 safe_fields text[] := ARRAY['name','email','phone','driverId','parentId','childId','childIds','bookingId','instituteName','instituteId','module','id','status','paymentStatus','amount','totalAmount','paidAt','provider','currency','assignedDriverId','requestedDriverId','routeDriverId','routeId','renewalDecision','serviceStartsAt','serviceEndsAt','startDate','action','adminId','admin','parent','driver','title','vehicleNumber','vehicleType','isActive','pickupStatus','dropStatus','paymentReceived','paymentMethod','paymentReceivedAt','matchingStatus','rejectionReason','type','school','area','preferredTransport','schoolName','contactName'];
BEGIN
 source := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
 before_row := CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END;
 SELECT coalesce(jsonb_object_agg(key,left(value#>>'{}',250)),'{}'::jsonb) INTO details FROM jsonb_each(source) WHERE key=ANY(safe_fields) AND value<>'null'::jsonb;
 SELECT coalesce(jsonb_agg(key),'[]'::jsonb) INTO changed FROM jsonb_each(source) WHERE (key=ANY(safe_fields) OR (TG_TABLE_NAME='institute_records' AND key=ANY(ARRAY['data','stops','homePickupOrder','homeDropOrder','assignmentRevision']))) AND source->key IS DISTINCT FROM before_row->key;
 IF TG_OP='UPDATE' AND changed='[]'::jsonb THEN RETURN NEW; END IF;
 IF source->>'deletedAt' IS NOT NULL THEN details:='{}'::jsonb; END IF;
 event_id:=md5(txid_current()::text||clock_timestamp()::text||random()::text);
 INSERT INTO asan_app.admin_activity_events("_id",collection,entity,operation,"recordId",details,"changedFields","occurredAt") VALUES(event_id,TG_TABLE_NAME,TG_ARGV[0],lower(TG_OP),source->>'_id',details,changed,CURRENT_TIMESTAMP);
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
REVOKE ALL ON FUNCTION asan_app.capture_worker_activity() FROM PUBLIC;
DO $$
DECLARE entry record;
BEGIN
 FOR entry IN SELECT * FROM (VALUES ('drivers','Driver'),('parents','Parent'),('children','Child'),('students','Student'),('bookings','Booking'),('bookingpayments','Booking payment'),('driverrequests','Driver request'),('trips','Trip'),('invoices','Invoice'),('driverpayouts','Driver payout'),('childlocationchangerequests','Location change request'),('announcements','Announcement'),('adminlogs','Admin action'),('logs','Admin activity'),('rejecteddrivers','Rejected driver'),('securitydeposits','Security deposit'),('institutes','Institute'),('institute_records','Institute record'),('institute_users','Institute staff'),('institute_demo_enquiries','Institute enquiry'),('websiteenquiries','Website enquiry'),('billingsettings','Billing settings')) AS v(tab,label)
 LOOP
  IF to_regclass('asan_app.'||entry.tab) IS NOT NULL THEN
   EXECUTE format('CREATE TRIGGER worker_activity_capture AFTER INSERT OR UPDATE OR DELETE ON asan_app.%I FOR EACH ROW EXECUTE FUNCTION asan_app.capture_worker_activity(%L)',entry.tab,entry.label);
  END IF;
 END LOOP;
 INSERT INTO asan_app.admin_email_state("_id","coverageStartedAt") VALUES('postgres-capture',CURRENT_TIMESTAMP) ON CONFLICT("_id") DO NOTHING;
END $$;

CREATE FUNCTION asan_app.worker_photo_due(photo jsonb, at_time timestamptz) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
 IF photo->>'expiresAt' IS NULL THEN RETURN false; END IF;
 BEGIN RETURN (photo->>'expiresAt')::timestamptz<=at_time; EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false; END;
END $$;
REVOKE ALL ON FUNCTION asan_app.worker_photo_due(jsonb,timestamptz) FROM PUBLIC;
-- Before anonymization erases document references, preserve cleanup intent. Old
-- public URLs / opaque legacy values are retained as uncertain (manual mapping),
-- never guessed or sent to a provider deletion API.
CREATE FUNCTION asan_app.worker_capture_driver_documents() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE entry record; source jsonb; ref text; state text; asset_id text;
BEGIN
 IF NEW."deletedAt" IS NOT NULL AND OLD."deletedAt" IS NULL THEN
  source:=to_jsonb(OLD);
  FOR entry IN SELECT key,value FROM jsonb_each_text(source) WHERE key=ANY(ARRAY['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack','profilePhotoPublicId']) AND coalesce(value,'')<>'' LOOP
   ref:=entry.value;
   asset_id:=substring(ref from '/enrollment-assets/([a-fA-F0-9]{24})$');
   IF asset_id IS NOT NULL THEN
    UPDATE asan_app.instituteenrollmentassets SET "deletedAt"=coalesce("deletedAt",CURRENT_TIMESTAMP),"cleanupPending"=true WHERE "_id"=asset_id AND "instituteId"=OLD."instituteId";
   ELSE
    state:=CASE WHEN ref ~ '^r2://asan/[a-z-]+/[a-f0-9-]{36}[.]jpg$' OR ref ~ '^clda://[A-Za-z0-9_%~.!''()*-]+/(jpg|jpeg|png|webp)$' THEN 'pending' ELSE 'uncertain' END;
    INSERT INTO asan_app.worker_jobs(key,kind,target,payload,status,last_error) VALUES('driver-document/'||md5(OLD."_id"||entry.key||ref),'storage',OLD."_id",jsonb_build_object('table','driver_documents','field',entry.key,'ref',ref),state,CASE WHEN state='uncertain' THEN 'STORAGE_LEGACY_REFERENCE_NEEDS_REVIEW' ELSE NULL END) ON CONFLICT(key) DO NOTHING;
   END IF;
  END LOOP;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER worker_preserve_driver_documents BEFORE UPDATE ON asan_app.drivers FOR EACH ROW EXECUTE FUNCTION asan_app.worker_capture_driver_documents();
REVOKE ALL ON FUNCTION asan_app.worker_capture_driver_documents() FROM PUBLIC;
