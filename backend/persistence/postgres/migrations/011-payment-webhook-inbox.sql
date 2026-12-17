-- Private staging migration: minimal sandbox webhook receipts and bounded recovery leases.
-- Intake only. A pending event is never evidence that service has been activated.
CREATE TABLE asan_app.payment_webhook_inbox (
 event_id text PRIMARY KEY CHECK(event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
 payload_hash text NOT NULL UNIQUE CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 environment text NOT NULL CHECK(environment='sandbox'),
 account_id text NOT NULL CHECK(account_id ~ '^acc_[A-Za-z0-9]{1,80}$'),
 event_type text NOT NULL CHECK(event_type IN ('payment.captured','payment.failed','order.paid')),
 order_id text NOT NULL CHECK(order_id ~ '^order_[A-Za-z0-9]{1,80}$'),
 payment_id text CHECK(payment_id ~ '^pay_[A-Za-z0-9]{1,80}$'),
 amount_paise bigint NOT NULL CHECK(amount_paise>=100 AND amount_paise<=9007199254740991),
 currency text NOT NULL CHECK(currency='INR'),
 provider_created_at timestamptz NOT NULL,
 received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','processed','held')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 lease_token text,
 lease_expires_at timestamptz,
 completed_at timestamptz,
 last_code text CHECK(last_code IS NULL OR last_code ~ '^[A-Z_]{1,80}$'),
 CHECK ((state='processing')=(lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
CREATE INDEX payment_webhook_pending ON asan_app.payment_webhook_inbox(received_at,event_id) WHERE state='pending';
REVOKE ALL ON asan_app.payment_webhook_inbox FROM PUBLIC;
