-- Candidate: the app already has owner-scoped notification title/message read access.
-- Add event classification for claimed push jobs and reference metadata for the authenticated notification API. No UPDATE or table-wide grant.
BEGIN;
GRANT SELECT ("notificationKey",meta) ON TABLE asan_app.notifications TO asanrides_prod_app;
COMMIT;
