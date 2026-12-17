-- Task 6 local operational candidate. Apply after 005; never mutate migration_backup.
BEGIN;

CREATE TABLE asan_app.booking_checkout_intents (
  booking_id text PRIMARY KEY REFERENCES asan_app.bookings("_id"),
  payment_id text NOT NULL UNIQUE REFERENCES asan_app.bookingpayments("_id"),
  intent_id text NOT NULL UNIQUE,
  parent_id text NOT NULL REFERENCES asan_app.parents("_id"),
  driver_id text NOT NULL,
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 100 AND 9007199254740991),
  currency text NOT NULL CHECK (currency = 'INR'),
  environment text NOT NULL CHECK (environment IN ('sandbox','production')),
  snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('creating','order_known','unknown','captured','blocked')),
  provider_order_id text UNIQUE,
  provider_payment_id text UNIQUE,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX booking_checkout_intents_reconcile
  ON asan_app.booking_checkout_intents (state,updated_at,booking_id);

-- A capture may be attached to only one booking per gateway environment.
-- Any collision found during a future operational import must block readiness.
CREATE UNIQUE INDEX booking_payment_razorpay_capture_once
  ON asan_app.bookingpayments ("environment","paymentId")
  WHERE provider='razorpay' AND "paymentId" IS NOT NULL AND "paymentId"<>'';

ALTER TABLE asan_app.driverpayouts
  ADD COLUMN "sourceHash" text CHECK ("sourceHash" ~ '^[0-9a-f]{64}$'),
  ADD COLUMN "recordingKey" text CHECK ("recordingKey" ~ '^[a-zA-Z0-9_-]{16,128}$');
CREATE UNIQUE INDEX payout_recording_key_once ON asan_app.driverpayouts ("recordingKey")
  WHERE "recordingKey" IS NOT NULL;

-- Shared driver request shapes from canonical source 2fa5e44e, not a backfill.
ALTER TABLE asan_app.driverrequests
  ADD COLUMN "commute" jsonb,
  DROP CONSTRAINT "driverrequests_requestType_check",
  ADD CONSTRAINT driverrequests_request_types CHECK ("requestType" IN ('existing_driver','new_driver','legacy','commute')),
  ADD CONSTRAINT driverrequests_commute_shape CHECK (
    CASE WHEN "requestType"='commute' THEN
      ("bookingId" IS NULL AND jsonb_typeof("commute")='object'
       AND ("commute"->>'mode' IN ('office','tuition')) AND "createdAt" IS NOT NULL) IS TRUE
    ELSE "commute" IS NULL END
  );
CREATE INDEX driverrequests_commute_tracker ON asan_app.driverrequests ("parentId", ("commute"->>'mode'), "createdAt" DESC, "_id" DESC)
  WHERE "requestType"='commute';
CREATE TABLE asan_app.commute_request_generations (
  request_id text PRIMARY KEY CHECK (request_id ~ '^[0-9a-f]{24}$'),
  last_created_at timestamptz(3) NOT NULL
);

CREATE TABLE asan_app.invoice_checkout_intents (
  invoice_id text PRIMARY KEY REFERENCES asan_app.invoices("_id"),
  intent_id text NOT NULL UNIQUE,
  parent_id text NOT NULL REFERENCES asan_app.parents("_id"),
  institute_id text NOT NULL REFERENCES asan_app.institutes("_id"),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 100 AND 9007199254740991),
  currency text NOT NULL CHECK (currency='INR'),
  environment text NOT NULL CHECK (environment IN ('sandbox','production')),
  snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  receipt text NOT NULL UNIQUE CHECK (length(receipt) BETWEEN 1 AND 40),
  state text NOT NULL CHECK (state IN ('creating','order_known','unknown','captured','blocked')),
  provider_order_id text UNIQUE,
  provider_payment_id text UNIQUE,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX invoice_checkout_intents_reconcile
  ON asan_app.invoice_checkout_intents (state,updated_at,invoice_id);

COMMIT;
