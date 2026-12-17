-- OTP consumption and upload intent are committed before any provider work.
CREATE TABLE asan_app.driver_registration_attempts (
 id text PRIMARY KEY CHECK(id ~ '^[a-f0-9]{24}$'),
 email text NOT NULL,
 phone text NOT NULL,
 vehicle_number text NOT NULL,
 license_number text NOT NULL,
 status text NOT NULL CHECK(status IN ('uploading','completed','cleanup','cleaned')),
 driver_id text REFERENCES asan_app.drivers("_id"),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CHECK((status='completed')=(driver_id IS NOT NULL))
);
CREATE UNIQUE INDEX driver_registration_email_active ON asan_app.driver_registration_attempts(email) WHERE status IN ('uploading','cleanup');
CREATE UNIQUE INDEX driver_registration_phone_active ON asan_app.driver_registration_attempts(phone) WHERE status IN ('uploading','cleanup');
CREATE INDEX driver_registration_expired ON asan_app.driver_registration_attempts(status,expires_at);
CREATE TABLE asan_app.driver_registration_assets (
 id text PRIMARY KEY CHECK(id ~ '^[a-f0-9-]{36}$'),
 attempt_id text NOT NULL REFERENCES asan_app.driver_registration_attempts(id),
 field text NOT NULL CHECK(field IN ('licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack','profilePhoto')),
 reference text NOT NULL UNIQUE,
 state text NOT NULL CHECK(state IN ('reserved','uploaded','retained','removed')),
 UNIQUE(attempt_id,field)
);
REVOKE ALL ON asan_app.driver_registration_attempts,asan_app.driver_registration_assets FROM PUBLIC;
-- Anonymizing a completed driver also schedules cleanup of its owned uploads.
CREATE FUNCTION asan_app.driver_registration_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW."deletedAt" IS NOT NULL AND OLD."deletedAt" IS NULL THEN
  UPDATE asan_app.driver_registration_assets SET state='uploaded' WHERE state='retained' AND attempt_id IN (SELECT id FROM asan_app.driver_registration_attempts WHERE driver_id=NEW."_id");
  UPDATE asan_app.driver_registration_attempts SET driver_id=NULL,status='cleanup',expires_at=CURRENT_TIMESTAMP+interval '20 minutes',updated_at=CURRENT_TIMESTAMP WHERE driver_id=NEW."_id";
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION asan_app.driver_registration_deleted() FROM PUBLIC;
CREATE TRIGGER driver_registration_deleted AFTER UPDATE ON asan_app.drivers FOR EACH ROW EXECUTE FUNCTION asan_app.driver_registration_deleted();
