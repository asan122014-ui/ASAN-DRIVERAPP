# Group 4: School ride payments and billing on PostgreSQL

The test loads the application's existing Express payment routes, Parent authorization, School booking list handler, and payment reconciliation service. A fixture SQL adapter replaces MongoDB only in the test process. The six automated cases use a deterministic Razorpay stand-in and no real accounts. This is not a PostgreSQL production implementation.

Run from the backend repository with Node 22 and the existing dependencies in backend and backend/rehearsals/postgres-booking-read:

    node --experimental-test-module-mocks --test backend/rehearsals/postgres-booking-read/actualRoutes/paymentRoutes.test.js

Covered: order amount and duplicate creation; decline and authorization without capture; invalid settlement amount or currency; rollback after a downstream persistence failure; concurrent polling recovery without a checkout callback; and one owner-scoped paid booking and receipt data set. The test asserts payout records only, with no transfers. The delivery stub sends no email, OTP, or push message.

The companion paymentRoutesNeon.test.js runs the same checks against the disposable ASAN Renewal QA database. Provision only the schema in paymentPg.js and a newly created, expiring table-only login. The runner refuses other databases and roles, requires empty scratch data, verifies distinct PostgreSQL connections, and clears the fixture rows afterward. Remove the scratch schema and role once finished. Do not run against the archive or production. Do not supply live Razorpay credentials.

An external Razorpay Test Mode checkout through these same routes is a separate check. This suite does not claim to validate institute invoice payments, location-change charging, the invoice PDF UI, real payouts, or production deployment.
