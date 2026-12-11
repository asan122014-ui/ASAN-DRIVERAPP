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
