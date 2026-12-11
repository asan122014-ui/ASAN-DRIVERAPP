-- Synthetic test tables only. Never apply to the ASAN archive or live databases.
CREATE SCHEMA auth_tracking_probe;
CREATE TABLE auth_tracking_probe.accounts (
  id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{24}$'),
  kind text NOT NULL CHECK (kind IN ('parent','driver')),
  email text UNIQUE NOT NULL CHECK (email LIKE '%@example.test'),
  active boolean NOT NULL DEFAULT true,
  session_version integer NOT NULL DEFAULT 0,
  driver_id text UNIQUE,
  driver_status text,
  institute_id text,
  CHECK ((kind = 'driver') = (driver_id IS NOT NULL))
);
CREATE TABLE auth_tracking_probe.challenges (
  account_id text PRIMARY KEY REFERENCES auth_tracking_probe.accounts,
  nonce text NOT NULL,
  digest text NOT NULL,
  expires_ms bigint NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  used boolean NOT NULL DEFAULT false
);
CREATE TABLE auth_tracking_probe.sessions (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES auth_tracking_probe.accounts,
  account_version integer NOT NULL,
  current_hash text NOT NULL,
  previous_hash text,
  previous_until_ms bigint,
  rotation_hash text,
  revoked boolean NOT NULL DEFAULT false
);
CREATE TABLE auth_tracking_probe.children (
  id text PRIMARY KEY,
  parent_id text NOT NULL REFERENCES auth_tracking_probe.accounts,
  driver_id text NOT NULL REFERENCES auth_tracking_probe.accounts(driver_id),
  institute_id text,
  route_name text,
  booking_id text
);
CREATE TABLE auth_tracking_probe.bookings (
  id text NOT NULL,
  child_id text NOT NULL REFERENCES auth_tracking_probe.children,
  parent_id text NOT NULL REFERENCES auth_tracking_probe.accounts,
  driver_id text NOT NULL REFERENCES auth_tracking_probe.accounts(driver_id),
  status text NOT NULL,
  paid_at timestamptz,
  coupon_at timestamptz,
  starts_at timestamptz,
  ends_at timestamptz,
  PRIMARY KEY(id,child_id)
);
CREATE TABLE auth_tracking_probe.invoices (
  child_id text NOT NULL REFERENCES auth_tracking_probe.children,
  parent_id text NOT NULL REFERENCES auth_tracking_probe.accounts,
  driver_id text NOT NULL REFERENCES auth_tracking_probe.accounts(driver_id),
  institute_id text,
  billing_source text NOT NULL,
  month text NOT NULL,
  status text NOT NULL,
  payment_status text NOT NULL,
  PRIMARY KEY(child_id,month)
);
CREATE TABLE auth_tracking_probe.trips (
  child_id text PRIMARY KEY REFERENCES auth_tracking_probe.children,
  parent_id text NOT NULL REFERENCES auth_tracking_probe.accounts,
  driver_id text NOT NULL REFERENCES auth_tracking_probe.accounts(driver_id),
  status text NOT NULL,
  start_time timestamptz,
  end_time timestamptz
);
CREATE TABLE auth_tracking_probe.locations (
  driver_id text PRIMARY KEY REFERENCES auth_tracking_probe.accounts(driver_id),
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  eta text NOT NULL,
  speed double precision,
  heading double precision,
  accuracy double precision,
  updated_at timestamptz NOT NULL
);
CREATE INDEX children_parent_driver ON auth_tracking_probe.children(parent_id,driver_id);
