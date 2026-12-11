# ASAN PostgreSQL sign-in and live tracking rehearsal

This isolated prototype does not import production environment variables,
send real OTPs, use real location or payment data, or read MongoDB/the Neon
archive. The HTTP/socket listener binds to loopback on a random port only.

## Run locally

Use Node 22. From this directory: npm ci --ignore-scripts, then npm test.

The suite uses in-memory PostgreSQL (PGlite), a fake email inbox, signed
access tokens and real loopback Socket.IO connections. School, legacy
paid-invoice, and Institute tracking tests use verbatim authorization
helpers from backend commit 2fa5e44e58934af095cd539d52c8369b0255a503.
These HTTP handlers are not deployed routes. Real email providers, real
Captain sign-in, browser cookies, client UI, actual handsets, Office/Tuition
GPS and peak load are not verified. Stale-location coverage uses stored
receipt time, not a production capture-time protocol. No data was imported.

## Run on managed Neon only with separate approval

Use the dedicated ASAN Renewal QA PostgreSQL database, never the ASAN archive
or live service. Verify that auth_tracking_probe does not exist before
applying schema.sql. Create a plain PostgreSQL test login called
asan_auth_tracking_run with a freshly generated password, 20-minute expiry
and 12-connection limit. The login is not a Neon admin and has no CREATE
privileges. Give it database CONNECT, schema USAGE, and SELECT, INSERT,
UPDATE and DELETE only on the eight scratch tables. Give it no rights to
booking_probe or any other application tables.

Use a one-time secure handoff to supply ASAN_AUTH_TRACKING_NEON=1,
ASAN_AUTH_TRACKING_HOST, and ASAN_AUTH_TRACKING_PASSWORD to the test
process. Do not paste the password into any command, log, repo or chat.
The runner checks the exact QA host, role, database, permissions and
empty tables before writing. Its managed mode checks the OTP and refresh
writes from eight and six simultaneous physical PostgreSQL connections.

Afterward independently verify zero fixture rows, remove the temporary
login, then remove only the newly created, empty scratch tables/schema.
Verify cleanup. Leave all other roles, tables, and production untouched.

Before any production switch: wire up staging routes with real test email
delivery and Captain sign-in; test mobile reconnect and multi-instance
delivery; run peak-load and payment sandbox checks; reconcile fresh data;
rehearse rollback, and obtain approval.
