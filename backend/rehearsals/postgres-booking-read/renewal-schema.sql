-- Install only after schema.sql in a fresh scratch database.
-- The unique source constraint mirrors the partial MongoDB renewal index.
ALTER TABLE booking_probe.bookings
  ADD COLUMN renewed_from_id booking_probe.object_id
    REFERENCES booking_probe.bookings(id),
  ADD CONSTRAINT one_renewal_per_source UNIQUE (renewed_from_id);

-- A per-parent lock also serializes two different renewal sources for an
-- overlapping child (not only repeated requests for the same old booking).
CREATE TABLE booking_probe.renewal_parent_locks (
  parent_id booking_probe.object_id PRIMARY KEY
);

CREATE TABLE booking_probe.renewal_drivers (
  driver_id text PRIMARY KEY,
  approval text NOT NULL,
  account_source text NOT NULL
);

ALTER TABLE booking_probe.children
  ADD COLUMN renewal_profile jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(renewal_profile) = 'object');
