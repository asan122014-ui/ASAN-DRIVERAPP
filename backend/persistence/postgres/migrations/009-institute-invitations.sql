-- Joining never relies on possession of the old short shared institute code.
CREATE UNIQUE INDEX institute_name_normalized_unique ON asan_app.institutes(lower(btrim(name)));
CREATE UNIQUE INDEX institute_staff_email_normalized_unique ON asan_app.institute_users(lower(btrim(email)));
CREATE TABLE asan_app.institute_invitations (
 id text PRIMARY KEY CHECK(id ~ '^[a-f0-9]{24}$'),
 token_hash text NOT NULL UNIQUE CHECK(token_hash ~ '^[a-f0-9]{64}$'),
 email text NOT NULL CHECK(email=lower(btrim(email))),
 role text NOT NULL CHECK(role IN ('Institute Admin','Transport Manager','Accounts/Admin Staff','Viewer')),
 institute_id text REFERENCES asan_app.institutes("_id"),
 institute_name text NOT NULL,
 location jsonb,
 issuer_kind text NOT NULL CHECK(issuer_kind IN ('admin','institute')),
 issuer_id text NOT NULL,
 issuer_version numeric NOT NULL,
 status text NOT NULL CHECK(status IN ('pending','ready','used','revoked','failed','expired')),
 expires_at timestamptz NOT NULL,
 used_by text REFERENCES asan_app.institute_users("_id"),
 provider_id text,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CHECK((role='Institute Admin' AND institute_id IS NULL AND issuer_kind='admin') OR (role<>'Institute Admin' AND institute_id IS NOT NULL AND issuer_kind='institute')),
 CHECK((status='used')=(used_by IS NOT NULL))
);
CREATE UNIQUE INDEX institute_owner_invitation_active ON asan_app.institute_invitations(lower(btrim(institute_name))) WHERE role='Institute Admin' AND status IN ('pending','ready');
CREATE UNIQUE INDEX institute_staff_invitation_active ON asan_app.institute_invitations(institute_id,email) WHERE role<>'Institute Admin' AND status IN ('pending','ready');
CREATE INDEX institute_invitations_expiry ON asan_app.institute_invitations(status,expires_at);
REVOKE ALL ON asan_app.institute_invitations FROM PUBLIC;
