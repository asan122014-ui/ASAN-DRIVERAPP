-- SANDBOX ONLY REVIEW DRAFT — not in migrations; no execution or grants.
-- Production migration numbering must not collide with pending renewal migration 029.
-- Run only in a disposable PostgreSQL database after explicit test approval.
-- Both checkout routers must coordinate with the existing obligation locks;
-- the following is a private receipt boundary, not permission to fulfil orders.

BEGIN;
CREATE TABLE asan_app.cashfree_sandbox_webhook_inbox (
 event_key text PRIMARY KEY CHECK(event_key ~ '^[a-f0-9]{64}$'),
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 account_ref text NOT NULL CHECK(account_ref ~ '^cf_test_[a-f0-9]{64}$'),
 event_type text NOT NULL CHECK(event_type IN ('PAYMENT_SUCCESS_WEBHOOK','PAYMENT_FAILED_WEBHOOK','PAYMENT_USER_DROPPED_WEBHOOK')),
 order_id text NOT NULL CHECK(order_id ~ '^[A-Za-z0-9_-]{3,45}$'),
 payment_id text NOT NULL CHECK(payment_id ~ '^[0-9]{1,40}$'),
 order_amount_paise bigint NOT NULL CHECK(order_amount_paise BETWEEN 100 AND 100000000),
 payment_amount_paise bigint NOT NULL CHECK(payment_amount_paise BETWEEN 0 AND 100000000),
 currency text NOT NULL DEFAULT 'INR' CHECK(currency='INR'),
 environment text NOT NULL DEFAULT 'sandbox' CHECK(environment='sandbox'),
 provider_created_at timestamptz NOT NULL,
 received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','processed','held')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 lease_token text,
 lease_expires_at timestamptz,
 completed_at timestamptz,
 last_code text CHECK(last_code IS NULL OR last_code ~ '^[A-Z_]{1,80}$'),
 CHECK((state='processing')=(lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
 UNIQUE(account_ref,payload_hash)
);
CREATE INDEX cashfree_sandbox_webhook_pending ON asan_app.cashfree_sandbox_webhook_inbox(available_at,event_key) WHERE state='pending';
REVOKE ALL ON asan_app.cashfree_sandbox_webhook_inbox FROM PUBLIC;

-- No change to existing Razorpay/coupon rows, grants, data or table constraints.
-- Intent and cross-obligation uniqueness design must be rehearsed alongside
-- booking_checkout_intents and invoice_checkout_intents before a numbered migration.
COMMIT;
