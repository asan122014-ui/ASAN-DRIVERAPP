-- Staged only. One latest fix per Captain, not a location history.
CREATE TABLE asan_app.captain_dispatch_availability (
 driver_id text PRIMARY KEY REFERENCES asan_app.drivers("_id"),
 session_id text CHECK(session_id IS NULL OR session_id ~ '^[0-9a-f]{24}$'),
 lease_hash text UNIQUE CHECK(lease_hash IS NULL OR lease_hash ~ '^[0-9a-f]{64}$'),
 on_duty boolean NOT NULL DEFAULT false,
 latitude double precision,
 longitude double precision,
 accuracy_m double precision,
 sampled_at timestamptz,
 lease_until timestamptz,
 changed_at timestamptz NOT NULL,
 CHECK ((on_duty AND session_id IS NOT NULL AND lease_hash IS NOT NULL AND latitude IS NOT NULL AND longitude IS NOT NULL AND accuracy_m IS NOT NULL AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND accuracy_m BETWEEN 0 AND 500 AND sampled_at IS NOT NULL AND lease_until IS NOT NULL)
 OR (NOT on_duty AND session_id IS NULL AND lease_hash IS NULL AND latitude IS NULL AND longitude IS NULL AND accuracy_m IS NULL AND sampled_at IS NULL AND lease_until IS NULL))
);
CREATE INDEX captain_dispatch_availability_fresh ON asan_app.captain_dispatch_availability(sampled_at) WHERE on_duty;
CREATE TABLE asan_app.nearby_dispatch_batches (
 request_id text PRIMARY KEY REFERENCES asan_app.driverrequests("_id"),
 booking_id text NOT NULL UNIQUE REFERENCES asan_app.bookings("_id"),
 parent_id text NOT NULL REFERENCES asan_app.parents("_id"),
 booking_scope jsonb NOT NULL,
 issued_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL CHECK(expires_at>issued_at AND expires_at<=issued_at+interval '15 minutes'),
 state text NOT NULL CHECK(state IN ('open','accepted','closed')),
 winner_id text REFERENCES asan_app.drivers("_id"),
 CHECK((state='accepted' AND winner_id IS NOT NULL) OR (state<>'accepted' AND winner_id IS NULL))
);
CREATE TABLE asan_app.nearby_dispatch_recipients (
 offer_id text PRIMARY KEY CHECK(offer_id ~ '^[0-9a-f]{24}$'),
 request_id text NOT NULL REFERENCES asan_app.nearby_dispatch_batches(request_id),
 driver_id text NOT NULL REFERENCES asan_app.drivers("_id"),
 driver_ref text NOT NULL,
 declined_at timestamptz,
 UNIQUE(request_id,driver_id),UNIQUE(request_id,driver_ref)
);
CREATE INDEX nearby_dispatch_recipient_driver ON asan_app.nearby_dispatch_recipients(driver_id,request_id);
CREATE INDEX nearby_dispatch_batch_expiry ON asan_app.nearby_dispatch_batches(expires_at) WHERE state='open';
REVOKE ALL ON asan_app.captain_dispatch_availability,asan_app.nearby_dispatch_batches,asan_app.nearby_dispatch_recipients FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON asan_app.captain_dispatch_availability TO asanrides_prod_app;
GRANT SELECT,INSERT,UPDATE(state,winner_id) ON asan_app.nearby_dispatch_batches TO asanrides_prod_app;
GRANT SELECT,INSERT,UPDATE(declined_at) ON asan_app.nearby_dispatch_recipients TO asanrides_prod_app;
