# School application and approval rehearsal

A school verifies its own email, submits a request and gets a pending receipt. No institute, user, or school invite is created during intake. A verified submission queues one internal email with only an Admin link and reference, not the applicant’s contact details. There is no email or invite to the school after an Admin decision; they can finish signup with their approved email after ASAN confirms directly.

Only a current Super Admin can list requests or approve/reject. Approval requires a direct contact attestation and private decision note. Approval expires after seven days. Rejection and any unmatched email keep signup locked. Do not automatically convert outreach spreadsheets or contacts into approvals.

This local branch leaves all live services and flags alone. Before release, review database grants and migration, wire only the approved ASAN email recipient and reviewed outbox worker with monitoring for uncertain delivery, and verify both full browser builds privately. Never start an external mail provider merely because these tests pass.


Recipient setting when approved for release: ASAN_SCHOOL_REVIEW_NOTIFY_EMAILS (exactly two distinct internal inboxes, comma-separated). The worker sends one internal notification to both addresses and exposes no applicant contact details from the outbox email. The selected inboxes are kept out of source control.

## Release gates

- Defaults: ASAN_SCHOOL_REVIEW=disabled and ASAN_SCHOOL_REVIEW_MAIL=disabled. They are independent: the queue can be enabled without the internal notification worker. Mail cannot run when school review is off.
- The 019 schema change is reviewed-local only. A separately approved owner must apply it and record its pinned ordinal 14 in one PostgreSQL transaction on the exact private target. The previous 12/13 histories remain compatible only with school review held off. Before enabling the feature, startup verifies the pinned migration and exact column privilege set, and rejects whole-table grants.
- Use approved internal inboxes only. No real school, document, invitation, or charge belongs in a rehearsal. Never activate school approval or provider delivery as part of a read-only check.
