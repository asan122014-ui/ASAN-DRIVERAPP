# CP4 website enquiry continuity (local candidate)

This change preserves the live site's existing JSON POST contract at
/api/enquiries/parent and /api/enquiries/driver. There is no frontend change.
It saves the lead and its email queue row atomically in PostgreSQL. The
mail worker handles only IDs of the form website-enquiry-<24 hex digits>
and sends through the existing configured Resend credential, using the
existing notification sender and fixed internal recipients. The general
worker cannot discover these rows; its activity capture skips their
already-queued insert events. Payments, school mail, invitations, push,
monthly reports, rejects, and storage workers are not enabled by this
feature. No old enquiries are imported or replayed.

## Before enabling

- Launch the reviewed Render PostgreSQL entrypoint on the exact reviewed
  artifact, not the legacy MongoDB entrypoint. The website feature is
  off by default. Enable ASAN_PRODUCTION_WEBSITE_ENQUIRIES only after these
  checks and a separate rollout decision.
- Include https://asanrides.com in ASAN_PRODUCTION_ORIGINS. Add a www origin
  only if the production form actually runs there without redirecting.
- The existing ASAN_PRODUCTION_RESEND_API_KEY must allow the existing
  notifications sender. OTP's ASAN_PRODUCTION_EMAIL_FROM remains unchanged.
  Verify provider acceptance and actual team-inbox delivery separately,
  with approved fictional data, before calling production mail verified.
- No new table/column/migration is required. Expected effective column
  permissions are in assertWebsiteEnquiryAcl. Required: INSERT for the
  enquiry fields and the existing audit trigger's fields; INSERT, SELECT
  and UPDATE for the exact named existing outbox fields. This is a readback
  check, not a grant, and it was not executed against AWS. The worker's
  row filter is an application boundary, not a PostgreSQL row ACL. Do not
  casually add broad table/object grants to an existing shared role; check
  effective ACLs and review any missing access separately.
- Keep trust proxy disabled. The SQL intake does not use peer IP or any
  forwarded header for budgets, so unrelated contacts behind a shared proxy
  do not share an individual cap. In a rolling 15-minute window per process:
  at most 240 public form attempts (before the 64 KiB JSON parser), at most
  60 validated submissions admitted for database/outbox work, and at most
  3 of those per normalized mobile number across both forms. These values
  are review defaults, not a claim about actual provider quotas or capacity.
- A random process-only key pseudonymizes normalized contacts in memory;
  only admissions allocate contact state, bounded by the 60 intake slots.
  Rejected repeat contacts do not consume the validated global budget, while
  each request still consumes the early attempt budget. Accepted budget
  slots include requests that later fail in the database. HTTP 429 carries
  Retry-After. There is no raw contact in limiter logs or state. The form's
  normal enquiry and email payloads remain unchanged.
- Contact is not identity: someone can submit another valid-looking number,
  and enough total requests can still exhaust the deliberate aggregate cap.
  Each process has separate budgets that reset on restart; scaling multiplies
  effective limits. Review these limits for the launch traffic, actual
  Resend plan, and instance count. If quotas must be shared and survive
  restarts, design a separate durable limiter; do not increase existing
  production database permissions or trust arbitrary forwarding headers.
  Verify real CORS and form behavior on a separately approved isolated
  Render preview before enabling. A local/hosted loopback test is not that.
- Original site submissions remain handled in the existing workflow.
  Do not send old or synthetic enquiries to real inboxes without approval.

## Isolated verification

With local backend dependencies and ASAN_REHEARSAL_PGLITE set to an
installed local PGlite entrypoint, run:

    node --test backend/tests/cp4WebsiteEnquiries.smoke.mjs backend/tests/cp4WebsiteEnquiryBudgets.test.mjs backend/tests/websiteEnquiryEmail.test.js backend/tests/cp4RenderDocumentsRelease.test.mjs

The production-runtime fixture constrains HTTP to loopback and uses actual
PostgreSQL SQL via PGlite plus a fake provider. It executes all 17 reviewed
migration bodies, adapting only the RDS name and TLS preconditions to the
embedded fixture, and checks the exact migration ledger. It verifies the
accepted origin and browser preflight, rejected origin/input, both existing
201 response contracts, atomic enquiry/notification/audit persistence,
rollback if the outbox write fails, fixed email recipients, one delivery
per fixture ID, unrelated job isolation, PII clearing after acceptance,
and separate normalized-contact limits for visitors using the same peer. The unit tests also cover rolling expiry, aggregate limits, and process-local reset. This is not evidence of a
live AWS permission check, hosted Render startup, or real email delivery.
