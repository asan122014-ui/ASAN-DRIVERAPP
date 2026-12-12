# Same-region pickup retest: 12 December 2026

Ran the same School ride and bounded pickup waves with the test API and Neon both in Oregon. The full fictional ride passed. All 117 HTTP requests succeeded, and all 234 expected GPS deliveries reached the assigned Parent trackers. No late cutoff misses, wrong-ride deliveries, duplicates, or out-of-order deliveries were observed in this run.

| Active vehicles | Parent trackers | GPS deliveries | HTTP errors / requests | GPS p95 | HTTP p95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 3 | 18/18 | 0/9 | 0.54 s | 0.41 s |
| 4 | 12 | 72/72 | 0/36 | 1.47 s | 1.20 s |
| 8 | 24 | 144/144 | 0/72 | 1.67 s | 0.50 s |

At the largest stage the laptop-to-Neon run delivered 93/144 within the cutoff; the p95 of those that arrived was 27.53 s. The new test's 16 warm SELECT 1 probes from Render to Neon gave a median of 1.9 ms and p95 of 2.4 ms. The changed topology greatly improved the result, but the comparison does not isolate every cause and does not prove production capacity, sustained peak capacity, or 1,000 concurrent users.

This is a synthetic single-instance staging benchmark. Public clients did not send load; the generator and tested app routes ran on the private fixture with a firewall-scoped loopback server. No production data, charge, notification, upload, or deploy was involved. Use only the disposable ASAN Renewal QA schema and a short-lived, table-only credential. The staging wrapper must never be added to production server startup. The marker in parent_locks prevents repeat execution against the same scratch fixture; after the worker exits, clear the staging-only setting and remove precisely the marker and scratch objects. No secret belongs in source control.

Packed fixture revision: private ASAN-PARENT-TEST-COPY 07cefe13c8af11d490f061a6afe19512a394988d. The original Windows backend contains the equivalent launcher and runner next to the Group 5 fixture.
