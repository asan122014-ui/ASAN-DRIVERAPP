-- Task 5 candidate. Apply after operational-schema.sql and 004-worker-runtime.sql.
-- Only the operational schema is affected. Do not import historic auth state
-- from migration_backup; users sign in again only at the approved cutover.
BEGIN;

ALTER TABLE asan_app.institute_users
  ADD COLUMN "isActive" boolean NOT NULL DEFAULT true,
  ADD COLUMN "deletedAt" timestamptz,
  ADD CONSTRAINT institute_staff_deleted_inactive CHECK ("deletedAt" IS NULL OR NOT "isActive");

ALTER TABLE asan_app.drivers
  ADD COLUMN "sessionVersion" numeric NOT NULL DEFAULT 0
  CHECK ("sessionVersion" >= 0 AND trunc("sessionVersion") = "sessionVersion");

-- Existing mobile sessions without an SQL-issued expiry must require sign-in.
ALTER TABLE asan_app.authsessions
  DROP CONSTRAINT authsessions_kind_check1,
  ADD CONSTRAINT authsessions_supported_kinds CHECK (kind IN ('parent','driver','admin','institute')),
  ADD COLUMN "expiresAt" timestamptz,
  ADD COLUMN "instituteId" text;
CREATE INDEX auth_session_absolute_expiry ON asan_app.authsessions ("expiresAt") WHERE "expiresAt" IS NOT NULL;

-- Fail on normalized identity collisions rather than pick an imported account.
-- Preflight collisions before applying to populated operational tables.
CREATE UNIQUE INDEX auth_parent_email_normalized ON asan_app.parents (lower(btrim(email)));
CREATE UNIQUE INDEX auth_driver_email_normalized ON asan_app.drivers (lower(btrim(email)));
CREATE UNIQUE INDEX auth_admin_email_normalized ON asan_app.admins (lower(btrim(email)));
CREATE UNIQUE INDEX auth_institute_email_normalized ON asan_app.institute_users (lower(btrim(email)));

CREATE UNIQUE INDEX auth_institute_reset_token ON asan_app.institute_users ("passwordResetTokenHash")
WHERE "passwordResetTokenHash" IS NOT NULL AND "passwordResetTokenHash" <> '';

CREATE TABLE asan_app.auth_otp_limits (
  target_key text PRIMARY KEY CHECK (length(target_key)=64),
  window_started_at timestamptz NOT NULL,
  issue_count integer NOT NULL DEFAULT 0 CHECK (issue_count>=0),
  verify_count integer NOT NULL DEFAULT 0 CHECK (verify_count>=0),
  last_requested_at timestamptz,
  updated_at timestamptz NOT NULL
);
CREATE INDEX auth_otp_limits_cleanup ON asan_app.auth_otp_limits (updated_at);

CREATE TABLE asan_app.auth_otp_challenges (
  id text PRIMARY KEY,
  target_key text NOT NULL UNIQUE REFERENCES asan_app.auth_otp_limits(target_key) ON DELETE CASCADE,
  context_hash text NOT NULL CHECK (length(context_hash)=64),
  code_hash text CHECK (code_hash IS NULL OR length(code_hash)=64),
  status text NOT NULL CHECK (status IN ('pending','ready','used','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX auth_otp_challenges_cleanup ON asan_app.auth_otp_challenges (expires_at);

-- Keep durable budgets longer than challenges; challenge expiry must not
-- reset request/verification windows. No new security-definer functions.
CREATE OR REPLACE FUNCTION asan_app.cleanup_expired(batch_size integer DEFAULT 500) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE removed bigint; total bigint := 0;
BEGIN
 IF batch_size < 1 OR batch_size > 10000 THEN RAISE EXCEPTION 'Invalid cleanup batch size'; END IF;
DELETE FROM asan_app."loginbudgets" WHERE "_id" IN (SELECT "_id" FROM asan_app."loginbudgets" WHERE "expiresAt" <= statement_timestamp() - interval '0 seconds' ORDER BY "expiresAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app."notifications" WHERE "_id" IN (SELECT "_id" FROM asan_app."notifications" WHERE "createdAt" <= statement_timestamp() - interval '345600 seconds' ORDER BY "createdAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app."otps" WHERE "_id" IN (SELECT "_id" FROM asan_app."otps" WHERE "expiresAt" <= statement_timestamp() - interval '0 seconds' ORDER BY "expiresAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app."pushdeliveries" WHERE "_id" IN (SELECT "_id" FROM asan_app."pushdeliveries" WHERE "expiresAt" <= statement_timestamp() - interval '0 seconds' ORDER BY "expiresAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app."securitychallenges" WHERE "_id" IN (SELECT "_id" FROM asan_app."securitychallenges" WHERE "expiresAt" <= statement_timestamp() - interval '0 seconds' ORDER BY "expiresAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app.auth_otp_challenges WHERE id IN
  (SELECT id FROM asan_app.auth_otp_challenges WHERE expires_at <= statement_timestamp()
   ORDER BY expires_at, id LIMIT batch_size FOR UPDATE SKIP LOCKED);
GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app.auth_otp_limits WHERE target_key IN
  (SELECT target_key FROM asan_app.auth_otp_limits WHERE updated_at <= statement_timestamp() - interval '24 hours'
   ORDER BY updated_at, target_key LIMIT batch_size FOR UPDATE SKIP LOCKED);
GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app.authsessions WHERE "_id" IN
  (SELECT "_id" FROM asan_app.authsessions WHERE "expiresAt" <= statement_timestamp()
   ORDER BY "expiresAt", "_id" LIMIT batch_size FOR UPDATE SKIP LOCKED);
GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
RETURN total; END $$;
REVOKE ALL ON FUNCTION asan_app.cleanup_expired(integer) FROM PUBLIC;

COMMIT;
