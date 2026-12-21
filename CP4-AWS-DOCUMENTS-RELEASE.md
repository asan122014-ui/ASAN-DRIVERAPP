# ASAN AWS cutover candidate: documents and notifications
- Base: public release/cp4-aws-test commit 8320ae446b242723344a3612f8dc63934dea7bf3. This candidate is local only.
- Pin pg 8.23.1 in the application and lockfile; clean npm ci has no workspace-only dependency.
- Institute document mode defaults off. Explicit enable is limited to the existing Render service, the private Institute bucket, different read/write keys, TLS with the pinned RDS host and CA, exact 17-entry migration ledger, and a separate four-function document login. The shared API retains no raw asset access. Boot refuses the staging schema-owner mismatch.
- Require ASAN_PARENT_NOTIFICATION_WRITES=enabled for Parent mark-read support, with the exact two-column PostgreSQL grant. Keep live payments, payment recovery, and both invitation modes disabled.
- Driver enrollment stores only opaque document references and verifies the seven records within the same enrollment transaction.
- Before deployment: validate the actual Render relay, restricted app and document logins, current restore point, existing Krishnaveni records, separate private R2 credentials and candidate app origins. No public source push, deployment, role change, or provider configuration was performed by building this candidate.
- This package pins the backend; real device and browser sign-in validation for all four clients and an Institute route through End Trip are distinct checks. Do not infer those results from the local scope.
