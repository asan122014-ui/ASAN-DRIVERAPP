-- Local Task 7 operational tracking, after 006-finance.sql.
-- Existing trip history keeps a NULL tracking_run_id: never infer a live run.
BEGIN;
CREATE TABLE asan_app.tracking_runs (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{24}$'),
  driver_account_id text NOT NULL REFERENCES asan_app.drivers("_id"),
  driver_id text NOT NULL CHECK (length(driver_id) BETWEEN 1 AND 100),
  institute_id text REFERENCES asan_app.institutes("_id"),
  route_id text,
  route_record_id text REFERENCES asan_app.institute_records("_id"),
  route_revision bigint CHECK (route_revision >= 0),
  trip_type text NOT NULL CHECK (trip_type IN ('morning','afternoon')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz CHECK (ended_at >= started_at),
  CHECK (
    (institute_id IS NULL AND route_id IS NULL AND route_record_id IS NULL AND route_revision IS NULL)
    OR (institute_id IS NOT NULL AND route_id IS NOT NULL AND length(route_id) BETWEEN 1 AND 128
        AND route_record_id IS NOT NULL AND route_revision IS NOT NULL)
  )
);
CREATE UNIQUE INDEX tracking_one_open_run_per_captain ON asan_app.tracking_runs(driver_account_id) WHERE ended_at IS NULL;
CREATE INDEX tracking_institute_run_history ON asan_app.tracking_runs(institute_id,started_at DESC,id DESC) WHERE institute_id IS NOT NULL;

ALTER TABLE asan_app.trips ADD COLUMN tracking_run_id text REFERENCES asan_app.tracking_runs(id);
CREATE UNIQUE INDEX tracking_one_trip_per_run_child ON asan_app.trips(tracking_run_id,child) WHERE tracking_run_id IS NOT NULL;
CREATE INDEX tracking_parent_child_run ON asan_app.trips(parent,child,tracking_run_id) WHERE tracking_run_id IS NOT NULL AND status='in_transit';
CREATE INDEX trip_driver_history_cursor ON asan_app.trips("driverId","createdAt" DESC,"_id" DESC);
CREATE INDEX trip_parent_history_cursor ON asan_app.trips(parent,"createdAt" DESC,"_id" DESC);

CREATE TABLE asan_app.tracking_connections (
  connection_id text PRIMARY KEY CHECK (length(connection_id) BETWEEN 1 AND 256),
  instance_id text NOT NULL CHECK (length(instance_id) BETWEEN 1 AND 128),
  actor_kind text NOT NULL CHECK (actor_kind IN ('parent','driver')),
  account_id text NOT NULL CHECK (account_id ~ '^[0-9a-f]{24}$'),
  session_id text NOT NULL CHECK (session_id ~ '^[0-9a-f]{24}$'),
  driver_id text,
  lease_until timestamptz NOT NULL,
  access_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK ((actor_kind='driver' AND driver_id IS NOT NULL) OR (actor_kind='parent' AND driver_id IS NULL)),
  CHECK (lease_until <= access_expires_at)
);
CREATE INDEX tracking_presence_by_captain ON asan_app.tracking_connections(account_id,lease_until) WHERE actor_kind='driver' AND revoked_at IS NULL;
CREATE INDEX tracking_presence_expiry ON asan_app.tracking_connections(lease_until,connection_id);

-- Only the latest run-scoped sample, never a GPS trail or driver profile cache.
CREATE TABLE asan_app.tracking_latest (
  run_id text PRIMARY KEY REFERENCES asan_app.tracking_runs(id),
  observed_at_ms bigint NOT NULL CHECK (observed_at_ms > 0),
  received_at timestamptz NOT NULL,
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy double precision NOT NULL CHECK (accuracy BETWEEN 0 AND 150),
  speed double precision CHECK (speed BETWEEN 0 AND 100),
  heading double precision CHECK (heading >= 0 AND heading < 360)
);
CREATE INDEX tracking_latest_expiry ON asan_app.tracking_latest(received_at,run_id);
CREATE FUNCTION asan_app.clear_finished_tracking_point() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ended_at IS NOT NULL AND OLD.ended_at IS NULL THEN
    DELETE FROM asan_app.tracking_latest WHERE run_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER clear_finished_tracking_point AFTER UPDATE OF ended_at ON asan_app.tracking_runs
  FOR EACH ROW EXECUTE FUNCTION asan_app.clear_finished_tracking_point();
REVOKE ALL ON FUNCTION asan_app.clear_finished_tracking_point() FROM PUBLIC;
COMMIT;
