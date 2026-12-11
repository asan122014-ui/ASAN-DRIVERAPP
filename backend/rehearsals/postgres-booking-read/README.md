# PostgreSQL Parent booking read rehearsal

This isolated experiment compares the live MongoDB contract for `GET /api/bookings/mine` with a PostgreSQL reader. It is not imported by the production server. Use fictional records only.

- Production comparison baseline: `2fa5e44e58934af095cd539d52c8369b0255a503`. The test reads the actual model and institute guard source from this Git commit, so local edits cannot skew the comparison.
- The test boots an independent MongoDB process on loopback with a fresh temporary directory, then runs the production list query against that process. It sends the same fictional rows into a fresh in-memory PostgreSQL engine (PGlite) and compares complete JSON responses over a scratch HTTP route.
- PostgreSQL uses typed IDs, timestamps, a numeric payment amount and an indexed parent filter. It preserves fields not yet remodelled in JSONB. Related rows are scoped to the authenticated parent. This scratch schema is not a production migration.
- It does not use cloud credentials, environment files, the real archive, payments, or any production server route. The local HTTP fixture injects known fictional identities; it does not validate production sign-in or session migration.
- The test does not establish live Neon latency or readiness for writes. Booking/renewal writes, payment callbacks, authentication, trips, and a final dated migration and rollback remain separate work.

From the repository root in PowerShell, install the locked backend dependencies if absent; retain their package lock.
Then run:
```powershell
Push-Location -LiteralPath 'backend/rehearsals/postgres-booking-read'
npm.cmd ci --ignore-scripts
Pop-Location
$env:ASAN_TEST_MONGOD = 'C:\path\to\mongod.exe'
node --test backend/rehearsals/postgres-booking-read/bookingRead.test.js
```
Use a trusted MongoDB 8 binary for the local test only. Do not supply a production MongoDB URL or run the scratch SQL against an application database.

## Pending renewal test
The next scratch-only slice adds `renewal-schema.sql` and a transactional prototype for
`POST /api/bookings/mine/:id/renew`. It runs the pinned production eligibility, pricing,
and overlapping-child rules on fictional bookings. The prototype creates one pending
booking and its existing-driver request in the same database transaction. There is no
payment provider, payment write, notification, or real account login in this test.

A database uniqueness rule protects the old booking ID. A per-parent database lock
also serializes two old bookings for the same child. Tests submit parallel HTTP calls
to one embedded PostgreSQL engine and check rollback after a forced fixture save
failure. These results do not prove behavior across separately connected Neon
clients; that needs a dedicated sample-only Neon test before any release.

From the repo root, after the install above:

```powershell
node --test backend/rehearsals/postgres-booking-read/renewalWrite.test.js
```

## Managed Neon renewal rehearsal (optional)

The normal test command still uses its local fixture. For managed testing, use a separate empty free QA project, not a copy or branch of an archive or production database. On the new `asan_renewal_qa` database, a QA administrator prepares `schema.sql` and `renewal-schema.sql`, in that order. Use a short-lived `asan_renewal_qa_run` login with CONNECT, USAGE on `booking_probe` and the necessary data permissions on only its six synthetic tables. No CREATE privileges are required by the runner. Do not reuse the QA administrator's login.

Set `ASAN_NEON_QA=1` and `ASAN_NEON_QA_HOST` to the direct (unpooled) QA endpoint. Inject `ASAN_NEON_QA_PASSWORD` from a short-lived secret in memory; never store it in Git, an env file, command history, or logs. Then run `node --test renewalWrite.test.js`. The runner checks the target is the dedicated, empty QA database and uses certificate-verified TLS. It starts 16 physical PostgreSQL transactions before releasing them together, checks the IDs and record counts, and separately exercises overlapping bookings and rollback. It uses only fictional data and never calls a payment provider. After running, verify fixture rows are gone and remove the temporary login.

## Isolated School booking and renewal rehearsal

Run `node --test bookingFlow.test.js hostedBookingFlow.test.js renewalWrite.test.js`. This covers fictional School quote, driver assignment, first payment, expiry, retry-safe renewal, second payment, and both receipts. It also checks a declined, mismatched, or unverified payment cannot activate service, a different Parent cannot see the booking, and fixture data rolls back. The rules under `neon-flow-rules/` are copied from production source `2fa5e44`; the lifecycle module intentionally keeps only its pure helpers.

The payment gateway is an in-process simulator using real price, signature and confirmation helpers, not Razorpay Test Mode. Nothing contacts billing, email, push or live/production services. Office/Tuition, live ride tracking and provider-side behavior are outside this rehearsal. The staging handler is restricted to the existing Oregon Render split test API and a signed-in fictional Parent. Never attach real database or gateway credentials. Render staging additionally needs a fresh approved login on the isolated Neon QA project; leave the handler off unless actively rehearsing.

The scoped hosted login needs database CONNECT, schema USAGE, SELECT/INSERT/UPDATE/DELETE on bookings, children, renewal drivers and parent locks, SELECT/INSERT/DELETE on driver requests and payments, and UPDATE on only the driver request `visible_projection` column. The hosted role fixture now exercises those exact table/column grants, without CREATE. Remove the column grant and the temporary role after the run; remove all one-time Render test variables and redeploy that test service without them.

## Office and Tuition driver-request rehearsal

Run `node --test commuteFlow.test.js` locally. For a separately approved run on the exact private Neon QA project, use the existing direct QA adapter, without modifying the live application or any customer data. For this test the scoped login has CONNECT and schema USAGE, SELECT on the six named scratch tables, INSERT on children, renewal drivers and driver requests, DELETE on driver requests, and UPDATE only on the request projection column. It does not require CREATE.

This verifies weekly/monthly Office, monthly-only Tuition and School-equivalent fare math, the supported rider/contact options, matching a confirmed fictional driver, per-account/ride-type request trackers, safe cancellation, and no School booking or payment side effects. Managed mode checks eight actual PostgreSQL connections at the same time and verifies cleanup of every synthetic record. Local mode checks the same duplicate rule with sequential retries. The Maps distance, identities, and admin assignment are fixtures. No live GPS, notifications, actual payment gateway, app UI or hosted Render deployment is exercised by this suite. The pricing, submission and tracker rules in neon-flow-rules are copied verbatim from production source 2fa5e44, with the PostgreSQL adapter confined to this rehearsal.
