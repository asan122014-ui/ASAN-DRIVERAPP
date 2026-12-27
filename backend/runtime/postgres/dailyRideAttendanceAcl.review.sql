-- Reviewed candidate only: grant only required attendance state columns.
BEGIN;
GRANT SELECT (ride_day,child_id,parent_id,driver_account_id,driver_ref,parent_response,captain_response,parent_revision,captain_revision,reminded_at)
 ON asan_app.daily_ride_attendance TO asanrides_prod_app;
GRANT INSERT (ride_day,child_id,parent_id,driver_account_id,driver_ref) ON asan_app.daily_ride_attendance TO asanrides_prod_app;
GRANT UPDATE (parent_response,captain_response,parent_revision,captain_revision,parent_responded_at,captain_responded_at,reminded_at)
 ON asan_app.daily_ride_attendance TO asanrides_prod_app;
COMMIT;
