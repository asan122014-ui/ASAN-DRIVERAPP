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
- Keep trust proxy disabled until a specific trusted ingress path is
  demonstrated. Local tests show arbitrary X-Forwarded-For values do not
  rotate the peer-IP budget. Behind a shared edge, that budget may be shared
  by multiple users, so verify real Render ingress/rate-limit behavior on
  an isolated surface before enabling. Do not blindly trust CF-Connecting-IP
  or X-Forwarded-For or loosen the budget to mask this verification gap.
- Original site submissions remain handled in the existing workflow.
  Do not send old or synthetic enquiries to real inboxes without approval.

## Isolated verification

With local backend dependencies and ASAN_REHEARSAL_PGLITE set to an
installed local PGlite entrypoint, run:

    node --test backend/tests/cp4WebsiteEnquiries.smoke.mjs backend/tests/websiteEnquiryEmail.test.js

The production-runtime fixture constrains HTTP to loopback and uses actual
PostgreSQL SQL via PGlite plus a fake provider. It executes all 17 reviewed
migration bodies, adapting only the RDS name and TLS preconditions to the
embedded fixture, and checks the exact migration ledger. It verifies the
accepted origin and browser preflight, rejected origin/input, both existing
201 response contracts, atomic enquiry/notification/audit persistence,
rollback if the outbox write fails, fixed email recipients, one delivery
per fixture ID, unrelated job isolation, PII clearing after acceptance,
and forwarded-header-resistant rate limiting. This is not evidence of a
live AWS permission check, hosted Render startup, or real email delivery.
