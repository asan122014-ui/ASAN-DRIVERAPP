# ASAN test group 5: School ride and pickup rush

Run locally using Node 22 and the existing backend, postgres-booking-read and postgres-auth-tracking dependencies:

    node --experimental-test-module-mocks --test backend/rehearsals/postgres-booking-read/actualRoutes/pickupRush.test.js

The managed Neon test, pickupRushNeon.test.js, must use the dedicated ASAN Renewal QA database, a new empty scratch schema from pickupRushPg.js, and a newly created expiring table-only login. It refuses the production database, uses a loopback-only local app server, clears the synthetic rows, and leaves infrastructure cleanup to the operator. Do not deploy or run this fixture against production. Role and scratch schema must be removed after confirming they are empty.

The full ride uses one synthetic School booking: Parent request, fixture offer, authenticated Captain acceptance, simulated captured payment, ride start, pickup, authorised live GPS, synthetic drop-proof metadata, drop-off, ride end, and the owning Parent's completed-trip history. A second Parent does not see that trip or its location, and tracking stops after ride end. External offer dispatch, payment-provider fulfilment, cloud media uploads and push delivery are mocked, not sent to real services. Authentication sessions are seeded fixtures; the real guards and socket authorisation use the scratch database. The ride clock is fixed to 07:35 IST on a fictional school day.

For the pickup simulation the test opens the tracking sockets, then sends six waves per load level spaced five seconds apart, three Parent watchers per vehicle, with staggered booking or history reads every second wave. It records HTTP errors, GPS delivery, duplicates, cross-ride deliveries, order and p95 latency. The laptop runs the API and socket server; Neon hosts the isolated PostgreSQL database. This is not a production, Render same-region, sustained, multi-instance or 1,000-user result. Under 100 samples, percentiles are indicative, not an SLA.

## 2026-12-12 results

The full School ride passed. The two smaller traffic stages fulfilled every expected delivery. The biggest stage did not meet the test's delivery cutoff: 51 deliveries had not arrived when the window closed. This does not establish that those events were permanently lost. No wrong-ride deliveries, duplicate deliveries, or out-of-order deliveries were observed before the cutoff. All 117 traffic HTTP requests returned their single expected record with no HTTP error, but latency rose under load.

| Active vehicles | Tracking parents | GPS deliveries observed | HTTP errors/requests | GPS p95 (arrived only) | HTTP p95 |
|---:|---:|---:|---:|---:|---:|
| 1 | 3 | 18/18 | 0/9 | 4.8 s | 3.0 s |
| 4 | 12 | 72/72 | 0/36 | 6.3 s | 3.1 s |
| 8 | 24 | 93/144 | 0/72 | 27.5 s | 8.9 s |

The highest-load observations include the network path from the Windows test runner to hosted Neon plus application and connection-pool queueing. They do not isolate the bottleneck. Retest with the backend hosted beside Neon and measure query count, round-trip time, and pool wait before setting a capacity target. The pinned delivery path serially repeats session and ride checks per watcher; it is a candidate for optimisation if the same-region run is also slow. Do not treat the cutover as ready on these results. The fixture rows, tables and expiring role were removed and unrelated QA data remained intact.
