-- Additive: stores availability only, never modifies trips/bookings/payments.
BEGIN;
CREATE TABLE asan_app.daily_ride_attendance (
 ride_day date NOT NULL,
 child_id text NOT NULL CHECK(child_id ~ '^[0-9a-f]{24}$'),
 parent_id text NOT NULL CHECK(parent_id ~ '^[0-9a-f]{24}$'),
 driver_account_id text NOT NULL CHECK(driver_account_id ~ '^[0-9a-f]{24}$'),
 driver_ref text NOT NULL CHECK(driver_ref ~ '^[A-Z0-9][A-Z0-9-]{2,49}$'),
 parent_response text CHECK(parent_response IN ('coming','not_coming')),
 captain_response text CHECK(captain_response IN ('coming','not_coming')),
 parent_revision integer NOT NULL DEFAULT 0 CHECK(parent_revision>=0),
 captain_revision integer NOT NULL DEFAULT 0 CHECK(captain_revision>=0),
 parent_responded_at timestamptz,
 captain_responded_at timestamptz,
 reminded_at timestamptz,
 PRIMARY KEY(ride_day,child_id,parent_id,driver_account_id,driver_ref)
);
CREATE INDEX daily_ride_attendance_parent ON asan_app.daily_ride_attendance(parent_id,ride_day);
CREATE INDEX daily_ride_attendance_driver ON asan_app.daily_ride_attendance(driver_account_id,ride_day);
-- No public privileges. Production grants are applied separately after review.
REVOKE ALL ON asan_app.daily_ride_attendance FROM PUBLIC;
COMMIT;
