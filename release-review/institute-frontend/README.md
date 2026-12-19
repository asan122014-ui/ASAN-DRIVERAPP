# School self-registration release draft
Pinned Institute custom frontend source: aa612673f0aa2f4c7247956c45f3e0a2e226e7aa.
The AuthScreen and Dashboard files are review-only and not live.
- PostgreSQL can issue a fictional owner's email challenge, create school and account atomically, and serve the authenticated dashboard. Tests use a fresh in-memory SQL database and fake delivery.
- Directory accepts only a pinned, independently reviewed school authority snapshot with an explicit expiry. It is not wired into production and an authoritative school-to-official-admin dataset is still required. A map pin, school identifier, or user-supplied inbox cannot authorize account creation.
- Dashboard returns verified scoped summary metrics and labels unavailable live tracking, attendance, payment totals and trip details; no stale or cross-school data. The school access code is only shown to its own Institute Admin.
- Before release: identify the trusted authority source, review privileges and the schema migration, wire the approved snapshot into production startup behind a default-off setting, and verify the exact website build and all critical school dashboard modules privately. Existing schools, households and live traffic are untouched.
