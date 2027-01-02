-- UNAPPLIED SANDBOX CHECKOUT REVIEW. Not a numbered production migration.
-- Existing Razorpay checkout intents and payments remain unchanged.
BEGIN;
CREATE TABLE asan_app.cashfree_sandbox_checkout_refs (
 intent_id text PRIMARY KEY CHECK(intent_id ~ '^[a-f0-9]{24}$'),
 booking_intent_id text UNIQUE REFERENCES asan_app.booking_checkout_intents(intent_id),
 invoice_intent_id text UNIQUE REFERENCES asan_app.invoice_checkout_intents(intent_id),
 account_ref text NOT NULL CHECK(account_ref ~ '^cf_test_[a-f0-9]{64}$'),
 provider_order_id text NOT NULL UNIQUE CHECK(provider_order_id ~ '^asan_[bi]_[a-f0-9]{24}$'),
 provider_cf_order_id text UNIQUE CHECK(provider_cf_order_id ~ '^[0-9]{1,40}$'),
 idempotency_key uuid NOT NULL UNIQUE,
 amount_paise bigint NOT NULL CHECK(amount_paise BETWEEN 100 AND 100000000),
 currency text NOT NULL DEFAULT 'INR' CHECK(currency='INR'),
 environment text NOT NULL DEFAULT 'sandbox' CHECK(environment='sandbox'),
 created_at timestamptz NOT NULL,
 CHECK((booking_intent_id=intent_id AND invoice_intent_id IS NULL) IS TRUE
    OR (invoice_intent_id=intent_id AND booking_intent_id IS NULL) IS TRUE),
 UNIQUE(intent_id,account_ref,provider_order_id,amount_paise)
);
-- One provider payment may fulfil at most one obligation across both checkout types.
CREATE TABLE asan_app.cashfree_sandbox_capture_claims (
 account_ref text NOT NULL,
 provider_payment_id text NOT NULL CHECK(provider_payment_id ~ '^[0-9]{1,40}$'),
 intent_id text NOT NULL UNIQUE,
 provider_order_id text NOT NULL UNIQUE,
 amount_paise bigint NOT NULL CHECK(amount_paise BETWEEN 100 AND 100000000),
 captured_at timestamptz NOT NULL,
 PRIMARY KEY(account_ref,provider_payment_id),
 FOREIGN KEY(intent_id,account_ref,provider_order_id,amount_paise)
 REFERENCES asan_app.cashfree_sandbox_checkout_refs(intent_id,account_ref,provider_order_id,amount_paise)
);
ALTER TABLE asan_app.invoices
 ADD COLUMN "cashfreeOrderId" text UNIQUE,
 ADD COLUMN "cashfreePaymentId" text UNIQUE,
 DROP CONSTRAINT "invoices_paymentMethod_check",
 ADD CONSTRAINT "invoices_paymentMethod_check" CHECK ("paymentMethod" IN ('Razorpay','Cash','UPI','Card','Net Banking','Manual','Coupon','Cashfree')),
 ADD CONSTRAINT invoice_cashfree_reference_boundary CHECK(
   ("paymentMethod"='Cashfree' AND "razorpayOrderId" IS NULL AND "razorpayPaymentId" IS NULL AND "razorpaySignature" IS NULL AND "razorpayOrderLockToken" IS NULL AND "razorpayOrderLockExpiresAt" IS NULL) IS TRUE
   OR ("paymentMethod" IS DISTINCT FROM 'Cashfree' AND "cashfreeOrderId" IS NULL AND "cashfreePaymentId" IS NULL)
 );
REVOKE ALL ON asan_app.cashfree_sandbox_checkout_refs,asan_app.cashfree_sandbox_capture_claims FROM PUBLIC;
COMMIT;
