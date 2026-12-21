-- Review only. Apply only via a separately approved versioned migration.
-- Prerequisite: schoolOfferProvenance.review.sql, trusted migration owner.
-- These grants are for new offer tables only. Shared-row ACL is verified but
-- is not changed here. Do not grant UPDATE on unrelated tables for row locks.
REVOKE ALL ON asan_app.school_offer_issuance,asan_app.school_offer_terminal FROM PUBLIC;
GRANT SELECT (request_id,generation,booking_id,parent_id,driver_id,issuer_id,driver_ref,booking_scope,issued_at,expires_at,accepted_at),
 INSERT (request_id,generation,booking_id,parent_id,driver_id,issuer_id,driver_ref,booking_scope,issued_at,expires_at),
 UPDATE (accepted_at) ON asan_app.school_offer_issuance TO asanrides_prod_app;
GRANT SELECT (request_id,generation,disposition,recorded_at),
 INSERT (request_id,generation,disposition,recorded_at) ON asan_app.school_offer_terminal TO asanrides_prod_app;
