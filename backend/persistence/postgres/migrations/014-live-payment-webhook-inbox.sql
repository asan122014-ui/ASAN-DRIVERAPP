-- Candidate migration. Keep live receipts out of the sandbox worker's queue.
CREATE TABLE asan_app.live_payment_webhook_inbox
 (LIKE asan_app.payment_webhook_inbox INCLUDING ALL);
ALTER TABLE asan_app.live_payment_webhook_inbox
 DROP CONSTRAINT payment_webhook_inbox_environment_check,
 ADD CONSTRAINT live_webhook_environment_check CHECK (environment='production');
REVOKE ALL ON asan_app.live_payment_webhook_inbox FROM PUBLIC;
