-- REVIEW CANDIDATE: additive successor to approved 029; apply only after verified production history and separate approval.
BEGIN;
-- UNAPPLIED PRODUCTION CHECKOUT REVIEW. Not a numbered production migration.
-- Existing Razorpay checkout intents and payments remain unchanged.
ALTER TABLE asan_app.booking_checkout_intents ADD CONSTRAINT booking_intent_environment_unique UNIQUE(intent_id,environment,amount_paise);
ALTER TABLE asan_app.invoice_checkout_intents ADD CONSTRAINT invoice_intent_environment_unique UNIQUE(intent_id,environment,amount_paise);
CREATE TABLE asan_app.cashfree_live_checkout_refs (
 intent_id text PRIMARY KEY CHECK(intent_id ~ '^[a-f0-9]{24}$'),
 booking_intent_id text UNIQUE,
 invoice_intent_id text UNIQUE,
 account_ref text NOT NULL CHECK(account_ref ~ '^cf_live_[a-f0-9]{64}$'),
 provider_order_id text NOT NULL UNIQUE CHECK(provider_order_id ~ '^asan_[bi]_[a-f0-9]{24}$'),
 provider_cf_order_id text UNIQUE CHECK(provider_cf_order_id ~ '^[0-9]{1,40}$'),
 idempotency_key uuid NOT NULL UNIQUE,
 amount_paise bigint NOT NULL CHECK(amount_paise BETWEEN 100 AND 100000000),
 currency text NOT NULL DEFAULT 'INR' CHECK(currency='INR'),
 environment text NOT NULL DEFAULT 'production' CHECK(environment='production'),
 created_at timestamptz NOT NULL,
 CHECK((booking_intent_id=intent_id AND invoice_intent_id IS NULL AND provider_order_id='asan_b_'||intent_id) IS TRUE
    OR (invoice_intent_id=intent_id AND booking_intent_id IS NULL AND provider_order_id='asan_i_'||intent_id) IS TRUE),
 FOREIGN KEY(booking_intent_id,environment,amount_paise) REFERENCES asan_app.booking_checkout_intents(intent_id,environment,amount_paise),
 FOREIGN KEY(invoice_intent_id,environment,amount_paise) REFERENCES asan_app.invoice_checkout_intents(intent_id,environment,amount_paise),
 UNIQUE(intent_id,account_ref,provider_order_id,amount_paise)
);
-- One provider payment may fulfil at most one obligation across both checkout types.
CREATE TABLE asan_app.cashfree_live_capture_claims (
 account_ref text NOT NULL,
 provider_payment_id text NOT NULL CHECK(provider_payment_id ~ '^[0-9]{1,40}$'),
 intent_id text NOT NULL UNIQUE,
 provider_order_id text NOT NULL UNIQUE,
 amount_paise bigint NOT NULL CHECK(amount_paise BETWEEN 100 AND 100000000),
 captured_at timestamptz NOT NULL,
 PRIMARY KEY(account_ref,provider_payment_id),
 UNIQUE(intent_id,account_ref,provider_order_id,provider_payment_id,amount_paise),
 FOREIGN KEY(intent_id,account_ref,provider_order_id,amount_paise)
 REFERENCES asan_app.cashfree_live_checkout_refs(intent_id,account_ref,provider_order_id,amount_paise)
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
REVOKE ALL ON asan_app.cashfree_live_checkout_refs,asan_app.cashfree_live_capture_claims FROM PUBLIC;
CREATE UNIQUE INDEX cashfree_live_booking_capture_once
 ON asan_app.bookingpayments(environment,"paymentId")
 WHERE provider='cashfree' AND environment='production' AND "paymentId" IS NOT NULL AND "paymentId"<>'';
-- Runtime can reserve, bind, and claim; never delete or rewrite evidence.
GRANT SELECT, INSERT ON asan_app.cashfree_live_checkout_refs,asan_app.cashfree_live_capture_claims TO asanrides_prod_app;
GRANT UPDATE(provider_cf_order_id) ON asan_app.cashfree_live_checkout_refs TO asanrides_prod_app;
GRANT UPDATE("cashfreeOrderId","cashfreePaymentId") ON asan_app.invoices TO asanrides_prod_app;
-- Separate operator-verified bank settlement evidence. Capturing a payment
-- is not settlement; application role may only read these confirmations.
CREATE TABLE asan_app.cashfree_live_settlement_attestations (
 intent_id text PRIMARY KEY,
 account_ref text NOT NULL,
 provider_order_id text NOT NULL,
 provider_payment_id text NOT NULL,
 amount_paise bigint NOT NULL,
 net_amount_paise bigint NOT NULL CHECK(net_amount_paise>=0 AND net_amount_paise<=amount_paise),
 settled_at timestamptz NOT NULL,
 evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[a-f0-9]{64}$'),
 status text NOT NULL CHECK(status IN ('settled','reversed')),
 FOREIGN KEY(intent_id,account_ref,provider_order_id,provider_payment_id,amount_paise)
 REFERENCES asan_app.cashfree_live_capture_claims(intent_id,account_ref,provider_order_id,provider_payment_id,amount_paise)
);
REVOKE ALL ON asan_app.cashfree_live_settlement_attestations FROM PUBLIC;
GRANT SELECT ON asan_app.cashfree_live_settlement_attestations TO asanrides_prod_app;

-- SANDBOX ONLY REVIEW DRAFT — not in migrations; no execution or grants.
-- Production migration numbering must not collide with pending renewal migration 029.
-- Run only in a disposable PostgreSQL database after explicit test approval.
-- Both checkout routers must coordinate with the existing obligation locks;
-- the following is a private receipt boundary, not permission to fulfil orders.

CREATE TABLE asan_app.cashfree_live_webhook_inbox (
 event_key text PRIMARY KEY CHECK(event_key ~ '^[a-f0-9]{64}$'),
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 account_ref text NOT NULL CHECK(account_ref ~ '^cf_live_[a-f0-9]{64}$'),
 event_type text NOT NULL CHECK(event_type IN ('PAYMENT_SUCCESS_WEBHOOK','PAYMENT_FAILED_WEBHOOK','PAYMENT_USER_DROPPED_WEBHOOK')),
 order_id text NOT NULL CHECK(order_id ~ '^[A-Za-z0-9_-]{3,45}$'),
 payment_id text NOT NULL CHECK(payment_id ~ '^[0-9]{1,40}$'),
 order_amount_paise bigint NOT NULL CHECK(order_amount_paise BETWEEN 100 AND 100000000),
 payment_amount_paise bigint NOT NULL CHECK(payment_amount_paise BETWEEN 0 AND 100000000),
 currency text NOT NULL DEFAULT 'INR' CHECK(currency='INR'),
 environment text NOT NULL DEFAULT 'production' CHECK(environment='production'),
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
CREATE INDEX cashfree_live_webhook_pending ON asan_app.cashfree_live_webhook_inbox(available_at,event_key) WHERE state='pending';
REVOKE ALL ON asan_app.cashfree_live_webhook_inbox FROM PUBLIC;

-- No change to existing Razorpay/coupon rows, grants, data or table constraints.
-- Intent and cross-obligation uniqueness design must be rehearsed alongside
-- booking_checkout_intents and invoice_checkout_intents before a numbered migration.
GRANT SELECT,INSERT ON asan_app.cashfree_live_webhook_inbox TO asanrides_prod_app;
GRANT UPDATE(state,attempts,available_at,lease_token,lease_expires_at,completed_at,last_code) ON asan_app.cashfree_live_webhook_inbox TO asanrides_prod_app;
-- Bounded recovery for orders whose signed callback never arrived.
CREATE TABLE asan_app.cashfree_live_recovery_jobs (
 intent_id text PRIMARY KEY REFERENCES asan_app.cashfree_live_checkout_refs(intent_id),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','complete','held')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 48),
 available_at timestamptz NOT NULL,
 lease_token uuid,
 lease_expires_at timestamptz,
 completed_at timestamptz,
 last_code text CHECK(last_code IS NULL OR last_code ~ '^[A-Z_]{1,80}$'),
 CHECK((state='processing')=(lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
CREATE INDEX cashfree_live_recovery_due ON asan_app.cashfree_live_recovery_jobs(available_at,intent_id) WHERE state='pending';
REVOKE ALL ON asan_app.cashfree_live_recovery_jobs FROM PUBLIC;
GRANT SELECT,INSERT ON asan_app.cashfree_live_recovery_jobs TO asanrides_prod_app;
GRANT UPDATE(state,attempts,available_at,lease_token,lease_expires_at,completed_at,last_code) ON asan_app.cashfree_live_recovery_jobs TO asanrides_prod_app;

-- Candidate production-only migration. Locks existing installments; never marks them paid.
CREATE OR REPLACE FUNCTION asan_app.lock_booking_payout_installments(p_booking_id text)
RETURNS TABLE ("_id" text,"invoiceId" text,"driverId" text,"sourceHash" text,amount numeric,installment text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
AS $function$
 SELECT dp."_id",dp."invoiceId",dp."driverId",dp."sourceHash",dp.amount,dp.installment
 FROM asan_app.driverpayouts AS dp
 JOIN asan_app.bookings AS b ON b."_id"=dp."bookingId"
 JOIN asan_app.bookingpayments AS p ON p."_id"=b."paymentId" AND p."bookingId"=b."_id" AND p."parentId"=b."parentId"
 WHERE b."_id"=p_booking_id AND p_booking_id ~ '^[a-f0-9]{24}$'
   AND b.status IN ('active','expired')
   AND p.status='PAID' AND p.environment='production' AND (p.provider='razorpay' OR
     (p.provider='cashfree' AND EXISTS(
       SELECT 1 FROM asan_app.booking_checkout_intents i
       JOIN asan_app.cashfree_live_checkout_refs r ON r.booking_intent_id=i.intent_id
       JOIN asan_app.cashfree_live_capture_claims c ON c.intent_id=r.intent_id
       WHERE i.booking_id=b."_id" AND i.parent_id=b."parentId" AND i.payment_id=p."_id"
         AND i.environment='production' AND r.environment='production'
         AND i.state IN ('order_known','captured') AND i.provider_order_id=p."orderId"
         AND c.provider_order_id=p."orderId" AND c.provider_payment_id=p."paymentId"
         AND c.amount_paise=i.amount_paise AND c.amount_paise=p.amount*100
     )))
 ORDER BY dp.installment,dp."_id"
 LIMIT 3
 FOR UPDATE OF dp
$function$;
REVOKE ALL ON FUNCTION asan_app.lock_booking_payout_installments(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asan_app.lock_booking_payout_installments(text) TO asanrides_prod_app;
COMMIT;
