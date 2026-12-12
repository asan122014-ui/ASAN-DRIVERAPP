# One Razorpay Test Mode checkout on managed Neon

The optional provider check in paymentRoutesNeon.test.js uses the same School booking-payment and billing-read handlers as the six simulated checks. It creates one order under a newly approved Test Mode key and a separate disposable PostgreSQL login. It tests a fictional monthly renewal only. No production database or payment system should be connected.

In the isolated QA worktree, set ASAN_PAYMENT_PROVIDER_QA to 1, then run:

    node --experimental-test-module-mocks --test backend/rehearsals/postgres-booking-read/actualRoutes/paymentRoutesNeon.test.js

Provision only the empty test schema specified by paymentPg.js, and a short-lived table-only login. Use the private loopback form for the temporary credentials and the official mock bank checkout. The browser callback is local and never forwards a payment confirmation to the app; after closing the checkout, select Recover test payment. The booking route must discover the captured payment, and the billing and receipt APIs must show it once with the original amount. Live keys, refunds, and payouts are refused. No key or actual customer data belongs in this repository.

On 2026-12-12, all seven functional checks passed on managed Neon, including a ₹1,599 Test Mode mock bank payment, recovery after checkout closed, and a single receipt. The temporary test key was revoked and the Neon fixture tables and login removed. This does not test production, invoice PDFs, institute invoices, or location-change charges.
