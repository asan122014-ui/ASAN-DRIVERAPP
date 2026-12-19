-- Owner-only rehearsal, not an application migration. No permissions persist.
BEGIN;
DO $$
BEGIN
 IF current_database() <> 'asanrides_prod'
 OR current_user <> 'postgres'
 OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
 OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='asanrides_prod_app'
  AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls)
 THEN RAISE EXCEPTION 'Unexpected Parent feed review context';
 END IF;
END $$;
GRANT SELECT ("_id","parent","child","recipientType","title","message","type","priority","read","readAt","createdAt")
 ON asan_app.notifications TO asanrides_prod_app;
SET LOCAL ROLE asanrides_prod_app;
SELECT has_column_privilege(current_user,'asan_app.notifications','message','SELECT') AS notification_read_present;
ROLLBACK;