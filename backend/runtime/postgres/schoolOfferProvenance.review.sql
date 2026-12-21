-- Prospective local candidate only. Do not apply to native stage or production
-- until the migration ledger and role grants are explicitly reviewed.
CREATE TABLE asan_app.school_offer_issuance (
 request_id text NOT NULL REFERENCES asan_app.driverrequests("_id"),
 generation integer NOT NULL CHECK (generation BETWEEN 1 AND 3),
 PRIMARY KEY (request_id,generation),
 booking_id text NOT NULL REFERENCES asan_app.bookings("_id"),
 parent_id text NOT NULL REFERENCES asan_app.parents("_id"),
 driver_id text NOT NULL REFERENCES asan_app.drivers("_id"),
 issuer_id text NOT NULL REFERENCES asan_app.admins("_id"),
 driver_ref text NOT NULL,
 UNIQUE (request_id,driver_id),
 UNIQUE (request_id,driver_ref),
 booking_scope jsonb NOT NULL,
 issued_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 accepted_at timestamptz,
 CHECK (expires_at>issued_at AND expires_at<=issued_at+interval '30 minutes'),
 CHECK (accepted_at IS NULL OR accepted_at>=issued_at AND accepted_at<expires_at)
);
CREATE TABLE asan_app.school_offer_terminal (
 request_id text NOT NULL,
 generation integer NOT NULL,
 PRIMARY KEY (request_id,generation),
 FOREIGN KEY (request_id,generation) REFERENCES asan_app.school_offer_issuance(request_id,generation),
 disposition text NOT NULL CHECK (disposition IN ('declined','expired')),
 recorded_at timestamptz NOT NULL
);
CREATE INDEX school_offer_issuance_due ON asan_app.school_offer_issuance (expires_at,request_id) WHERE accepted_at IS NULL;
