# Renewal payment recovery across a database switch

This is an isolated local staging rehearsal, not the deployed ASAN server.
It starts disposable loopback MongoDB and embedded PostgreSQL using
fictional booking data. It never reads live data, changes Render, calls
a real booking route, or dispatches notifications or payouts.

The pinned ASAN booking payment API recovers interrupted checkout through
GET /:id/status. It checks the order and payment attempts with the
provider. This rehearsal reuses the production pricing and captured-payment
rules; the HTTP routes, storage adapters, single-process write pause, and
receipt record are test implementations, not a port of the live app. It is
not a hosted Neon, real handset or webhook validation.

## Local automated tests

Use Node 22, then npm ci --ignore-scripts. Set ASAN_TEST_MONGOD to an
absolute path to the trusted local mongod binary and run npm test.
The tests simulate a successful gateway response after the switch,
exercise repeated status checks, verify exactly one paid booking and
one receipt survive rollback, and reject inconsistent payments or an
independently changed rollback database. They make no Razorpay requests.

## Razorpay Test Mode rehearsal

Use a dedicated ASAN Test Mode API key, never a live key; do not rotate an
existing key. Set the trusted local mongod binary as above, then run
node sandbox-rehearsal.js. Open the single-use loopback address printed by
the runner. Enter the authorized test key pair in that private form only.
It is retained in memory, not a command argument, file, browser page, or log.
Do not use real email, phone or payment card details. Abort if Checkout
is not visibly in Test Mode. No actual money should move.

1. Create one Razorpay test order while the sample booking is on MongoDB.
2. Switch to PostgreSQL while the order remains unpaid.
3. Open the test checkout in another tab and complete the mock payment.
   The browser handler deliberately does not confirm payment to the server.
4. In the rehearsal, check the provider status and verify a captured INR
   payment of exactly the original fare was used to activate the booking.
5. Reconcile the paid state into MongoDB before switching back. Verify
   exactly one renewal, one payment and one receipt, then close the runner.
   The scratch databases are discarded. The Test Mode provider transaction
   remains in Razorpay's test history.

A real migration still needs integrated app testing, a write pause or
change-capture mechanism, verified database reconciliation and rollback,
and explicit approval. Code rollback alone cannot move recent data.
