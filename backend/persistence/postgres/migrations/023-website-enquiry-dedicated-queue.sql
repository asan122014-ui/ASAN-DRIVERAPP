-- Apply only inside the guarded transaction that appends exact ledger entry 18.
DO $guard$
BEGIN
 IF current_database()<>'asanrides_prod' OR current_user<>'postgres'
 OR NOT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false)
 OR (SELECT count(*) FROM asan_app.runtime_migrations)<>17
 OR NOT EXISTS(SELECT 1 FROM asan_app.runtime_migrations WHERE ordinal=17 AND name='022-institute-enrollment-document-verifier' AND digest='0a1037245e7b4cc4d1294277e4fcfedf645bc97d1f7c4fb9cc2b7c94e59e307d')
 THEN RAISE EXCEPTION 'Unexpected website enquiries migration context'; END IF;
END
$guard$;
CREATE TABLE asan_app.website_enquiry_email_queue (
 LIKE asan_app.admin_email_outbox INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
 PRIMARY KEY ("_id"),
 CHECK ("_id" ~ '^website-enquiry-[a-f0-9]{24}$')
);
CREATE INDEX website_enquiry_email_ready ON asan_app.website_enquiry_email_queue ("availableAt","_id") WHERE status IN ('pending','processing');
REVOKE ALL ON asan_app.website_enquiry_email_queue FROM PUBLIC;
GRANT INSERT ("_id",type,name,phone,area,school,"pickupLocation","dropLocation","preferredTransport","vehicleType","vehicleNumber",experience,"createdAt","updatedAt") ON asan_app.websiteenquiries TO asanrides_prod_app;
GRANT INSERT ("_id",message,"createdAt","availableAt"), SELECT ("_id",message,status,attempts,"availableAt","createdAt",lease,"leaseUntil"),
 UPDATE (status,attempts,"availableAt",lease,"leaseUntil","sentAt","providerId","lastError",message)
 ON asan_app.website_enquiry_email_queue TO asanrides_prod_app;
