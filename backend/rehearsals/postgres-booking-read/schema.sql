-- Scratch schema for the read-path experiment. Never run this against a live database.
CREATE SCHEMA booking_probe;
CREATE DOMAIN booking_probe.object_id AS text CHECK (VALUE ~ '^[a-f0-9]{24}$');

CREATE TABLE booking_probe.bookings (
  id booking_probe.object_id PRIMARY KEY,
  parent_id booking_probe.object_id NOT NULL,
  created_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('quoted','awaiting_driver','driver_searching','driver_accepted','awaiting_payment','active','cancelled','expired')),
  child_id booking_probe.object_id,
  request_id booking_probe.object_id,
  payment_id booking_probe.object_id,
  -- Preserve existing fields as-is until they are explicitly remodelled; core query keys are typed.
  body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object')
);
CREATE INDEX bookings_by_parent_date ON booking_probe.bookings (parent_id, created_at DESC, id DESC);

CREATE TABLE booking_probe.children (
  id booking_probe.object_id PRIMARY KEY,
  parent_id booking_probe.object_id NOT NULL,
  visible_projection jsonb NOT NULL CHECK (jsonb_typeof(visible_projection) = 'object')
);
CREATE TABLE booking_probe.driver_requests (
  id booking_probe.object_id PRIMARY KEY,
  parent_id booking_probe.object_id NOT NULL,
  booking_id booking_probe.object_id,
  visible_projection jsonb NOT NULL CHECK (jsonb_typeof(visible_projection) = 'object')
);
CREATE TABLE booking_probe.payments (
  id booking_probe.object_id PRIMARY KEY,
  parent_id booking_probe.object_id NOT NULL,
  booking_id booking_probe.object_id NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  visible_projection jsonb NOT NULL CHECK (jsonb_typeof(visible_projection) = 'object')
);
