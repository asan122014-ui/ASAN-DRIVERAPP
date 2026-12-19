-- Rehearsal only: not part of the active PostgreSQL migration manifest.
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
