# School booking and cancellation staging checks

These checks use fictional data and a private Express process with the normal Parent sign-in verifier. The create and cancel handlers are copied from `backend/routes/bookingRoutes.js` at the test branch base; only dependency injection, diagnostic logging, and the test admission hook differ. The original MongoDB route is not changed by this branch.

Use `node --test rehearsals/postgres-booking-read/actualRoutes/schoolMutation.test.js` from the backend folder for the local PostgreSQL run. Use `schoolMutationNeon.test.js` for the hosted run, with the short-lived `asan_school_booking_qa_run` role on the dedicated, empty `booking_routes_qa` schema. See README.md in this folder for the isolated schema setup and cleanup pattern. Never reuse a live database or credential.

The suite proves the current new-driver handler accepts two identical submissions when used alone. With the PostgreSQL staging adapter, an atomic per-parent lock plus a matching submission check returns the existing request, while changed ride details or rebooking after cancellation remain possible. It also proves that failed writes do not leave a child, booking or request partially changed; only the owning parent can cancel; cancelling twice is safe; shared child profiles survive; and the cancellation handler refuses once the provider reports capture.

Payment status, driver offers, and notifications are stubs. This does not verify a real charge/refund, acceptance-vs-cancellation across services, delivery to a real driver, or the whole backend. Do not deploy this harness or claim the live duplicate-booking risk has been fixed.
