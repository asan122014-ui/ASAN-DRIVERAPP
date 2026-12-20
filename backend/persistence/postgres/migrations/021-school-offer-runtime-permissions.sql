-- Candidate after checkout migration 020; apply only in a guarded transaction.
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
REVOKE ALL ON asan_app.school_offer_issuance,asan_app.school_offer_terminal FROM PUBLIC;
GRANT SELECT (request_id,generation,booking_id,parent_id,driver_id,issuer_id,driver_ref,booking_scope,issued_at,expires_at,accepted_at),
 INSERT (request_id,generation,booking_id,parent_id,driver_id,issuer_id,driver_ref,booking_scope,issued_at,expires_at),
 UPDATE (accepted_at) ON asan_app.school_offer_issuance TO asanrides_prod_app;
GRANT SELECT (request_id,generation,disposition,recorded_at),
 INSERT (request_id,generation,disposition,recorded_at) ON asan_app.school_offer_terminal TO asanrides_prod_app;
GRANT UPDATE ("assignedDriverId") ON asan_app.bookings TO asanrides_prod_app;
GRANT UPDATE (status,"matchingStatus","assignedDriverId","assignedAt","respondedAt","offerExpiresAt","currentOfferDriverIds","rejectionReason","updatedAt","offeredDriverIds","rejectedDriverIds","delayedDriverIds") ON asan_app.driverrequests TO asanrides_prod_app;
