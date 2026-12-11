# Hosted renewal payment rehearsal

Keep the local baseline and rollback in a disposable MongoDB process. The same process uses the existing private Render test copy for the PostgreSQL leg, with a dedicated Neon QA database and an expiring table-only role. The operator uses the local Test Mode checkout helper; the Razorpay secret never goes to Render or GitHub.

The hosted code is disabled by default. The API should accept only the existing fictional Parent One session from the Render test copy, across the existing signed proxy bridge. Store only the fixed synthetic booking and its sandbox payment/receipt. Do not point any service at the live database or run this test on production.

## Before enabling a hosted check

- Use the existing Render test API and web app. Keep the previous test deployment available and leave the public ASAN parent and backend deployments alone. Deploy code with the test gate closed first and verify that it stays closed without the proper fictional session.
- Use only the standalone Neon QA database and the exact host, database, and non-owner role pinned in hostedNeonStore.js. Create a separate renewal_payment_probe schema with one table called snapshots (run_id text primary key, rev integer not null, snapshot jsonb not null). The administrator owns the table. Grant the run role schema USAGE and SELECT, INSERT, UPDATE, DELETE on that table only. Give it a fresh secret and a short validity window. Use TLS certificate validation. Temporary Render environment variables belong to the test API service only, not a shared environment group.
- Use a separate, temporary Razorpay Test Mode secret with a key ID starting rzp_test_. The local helper accepts it in a private in-memory form. Do not log or send credentials in chat.

## Test and cleanup

Start sandbox-rehearsal.js with --hosted-neon and the pinned scratch MongoDB executable. Confirm the private hosted status before creating a fictional order. Move the unpaid renewal into Neon, capture with the official mock checkout, close checkout, then have the helper recover capture without a browser callback. Verify one paid booking, one payment, and one receipt in Neon. Reconcile and switch back to scratch MongoDB; verify the same results there. The fictional records must be removed from Neon before calling the run complete. Remove both temporary Render variables, revoke the temporary credential, drop the exact QA schema/table and the QA role, and revoke only the temporary Razorpay Test Mode secret. Keep the existing staging access, Razorpay Primary secret, and production unaffected.

This is a hybrid staging rehearsal. It does not use the full live backend, prove multi-instance production cutover safety, or validate real payment, notifications, payouts, or customer data.
