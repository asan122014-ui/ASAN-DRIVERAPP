-- Opt-in production schema. Append the exact reviewed ledger entry in the same transaction.
-- The live database role must not be able to log in while this owner operation runs.
BEGIN;
DO $school_review_gate$
BEGIN
 IF current_database() <> 'asanrides_prod' OR current_user <> 'postgres'
 OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
 OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='asanrides_prod_app' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls)
 OR NOT EXISTS(SELECT 1 FROM asan_app.runtime_migrations WHERE ordinal=13 AND name='018-institute-private-document-boundary' AND digest='f937fb95635243dbab69f8cf8b354c1d70447229c497815bc5dded4ab853bb16')
 OR (SELECT count(*) FROM asan_app.runtime_migrations)<>13
 THEN RAISE EXCEPTION 'Unexpected school review migration context'; END IF;
END
$school_review_gate$;
CREATE TABLE asan_app.institute_self_signup_claims (
 school_reference text PRIMARY KEY,
 school_name_key text NOT NULL UNIQUE,
 owner_email text NOT NULL UNIQUE,
 institute_id text NOT NULL UNIQUE REFERENCES asan_app.institutes("_id") ON DELETE RESTRICT,
 created_at timestamptz NOT NULL
);
REVOKE ALL ON asan_app.institute_self_signup_claims FROM PUBLIC;
CREATE TABLE asan_app.institute_registration_requests (
 id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{24}$'),
 school_reference text NOT NULL,
 school_name text NOT NULL,
 school_name_key text NOT NULL,
 contact_name text NOT NULL,
 email text NOT NULL,
 campus jsonb NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected')),
 created_at timestamptz NOT NULL,
 decided_by text REFERENCES asan_app.admins("_id"),
 decided_at timestamptz,
 decision_note text,
 approved_until timestamptz,
 UNIQUE(school_reference,email),
 CHECK ((state='pending' AND decided_by IS NULL AND decided_at IS NULL AND decision_note IS NULL)
 OR (state<>'pending' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_note IS NOT NULL)),
 CHECK ((state='approved')=(approved_until IS NOT NULL))
);
CREATE UNIQUE INDEX institute_registration_one_approved_ref ON asan_app.institute_registration_requests(school_reference) WHERE state='approved';
CREATE UNIQUE INDEX institute_registration_one_approved_name ON asan_app.institute_registration_requests(school_name_key) WHERE state='approved';
CREATE INDEX institute_registration_pending_review ON asan_app.institute_registration_requests(created_at,id) WHERE state='pending';
CREATE TABLE asan_app.institute_registration_mail_outbox (
 request_id text PRIMARY KEY REFERENCES asan_app.institute_registration_requests(id) ON DELETE RESTRICT,
 status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','uncertain')),
 created_at timestamptz NOT NULL,
 claimed_at timestamptz,
 provider_id text
);
CREATE INDEX institute_registration_mail_queued ON asan_app.institute_registration_mail_outbox(created_at,request_id) WHERE status='queued';
REVOKE ALL ON asan_app.institute_registration_requests,asan_app.institute_registration_mail_outbox FROM PUBLIC;
GRANT SELECT (school_reference,school_name_key,owner_email,institute_id),
 INSERT (school_reference,school_name_key,owner_email,institute_id,created_at)
 ON asan_app.institute_self_signup_claims TO asanrides_prod_app;
GRANT SELECT (id,school_reference,school_name,school_name_key,contact_name,email,campus,state,created_at,decided_at,approved_until),
 INSERT (id,school_reference,school_name,school_name_key,contact_name,email,campus,created_at),
 UPDATE (state,decided_by,decided_at,decision_note,approved_until)
 ON asan_app.institute_registration_requests TO asanrides_prod_app;
GRANT SELECT (request_id,status,created_at),
 INSERT (request_id,created_at),
 UPDATE (status,claimed_at,provider_id)
 ON asan_app.institute_registration_mail_outbox TO asanrides_prod_app;
COMMIT;
