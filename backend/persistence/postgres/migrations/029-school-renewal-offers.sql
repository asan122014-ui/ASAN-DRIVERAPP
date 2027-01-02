-- Additive, school renewals only. Existing paid service/payment rows remain unchanged.
CREATE TABLE asan_app.school_renewal_offers (
 source_booking_id text PRIMARY KEY REFERENCES asan_app.bookings("_id"),
 parent_id text NOT NULL REFERENCES asan_app.parents("_id"),
 driver_account_id text NOT NULL REFERENCES asan_app.drivers("_id"),
 driver_ref text NOT NULL CHECK(driver_ref ~ '^[A-Z0-9][A-Z0-9-]{2,49}$'),
 opens_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','declined','expired')),
 decided_at timestamptz,
 CHECK(expires_at=opens_at+interval '168 hours'),
 CHECK((state='pending')=(decided_at IS NULL)),
 CHECK(state NOT IN ('accepted','declined') OR (decided_at>=opens_at AND decided_at<expires_at)),
 CHECK(state<>'expired' OR decided_at>=expires_at)
);
CREATE INDEX school_renewal_driver_state_idx ON asan_app.school_renewal_offers(driver_account_id,state,expires_at);
CREATE INDEX school_renewal_parent_idx ON asan_app.school_renewal_offers(parent_id,expires_at);
CREATE INDEX school_renewal_expiry_idx ON asan_app.school_renewal_offers(expires_at) WHERE state='pending';
REVOKE ALL ON asan_app.school_renewal_offers FROM PUBLIC;
REVOKE ALL ON asan_app.school_renewal_offers FROM asanrides_prod_app;
GRANT SELECT ON asan_app.school_renewal_offers TO asanrides_prod_app;
GRANT INSERT(source_booking_id,parent_id,driver_account_id,driver_ref,opens_at,expires_at,state,decided_at) ON asan_app.school_renewal_offers TO asanrides_prod_app;
GRANT UPDATE(state,decided_at) ON asan_app.school_renewal_offers TO asanrides_prod_app;
