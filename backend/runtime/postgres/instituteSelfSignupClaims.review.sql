-- Isolated rehearsal only; not part of the production migration manifest.
CREATE TABLE asan_app.institute_self_signup_claims (
 school_reference text PRIMARY KEY,
 school_name_key text NOT NULL UNIQUE,
 owner_email text NOT NULL UNIQUE,
 institute_id text NOT NULL UNIQUE REFERENCES asan_app.institutes("_id") ON DELETE RESTRICT,
 created_at timestamptz NOT NULL
);
REVOKE ALL ON asan_app.institute_self_signup_claims FROM PUBLIC;
