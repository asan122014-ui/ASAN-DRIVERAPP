CREATE TABLE asan_app.parent_device_registrations (
 session_id text NOT NULL REFERENCES asan_app.authsessions("_id") ON DELETE CASCADE,
 parent_id text NOT NULL REFERENCES asan_app.parents("_id"),
 token_hash text NOT NULL CHECK(token_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(session_id,token_hash)
);
CREATE INDEX parent_device_token_owner ON asan_app.parent_device_registrations(token_hash,parent_id);
CREATE FUNCTION asan_app.parent_device_session_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM asan_app.authsessions WHERE "_id"=NEW.session_id AND kind='parent' AND "accountId"=NEW.parent_id AND "revokedAt" IS NULL AND "expiresAt">CURRENT_TIMESTAMP FOR SHARE) THEN
  RAISE EXCEPTION 'Parent device requires a current parent session' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION asan_app.parent_device_session_guard() FROM PUBLIC;
CREATE TRIGGER parent_device_session_guard BEFORE INSERT OR UPDATE ON asan_app.parent_device_registrations FOR EACH ROW EXECUTE FUNCTION asan_app.parent_device_session_guard();
CREATE FUNCTION asan_app.parent_device_session_closed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor text; hashes text[];
BEGIN
 IF OLD.kind='parent' AND (TG_OP='DELETE' OR NEW."revokedAt" IS NOT NULL) THEN
  actor:=OLD."accountId";
  SELECT array_agg(token_hash) INTO hashes FROM asan_app.parent_device_registrations WHERE session_id=OLD."_id";
  DELETE FROM asan_app.parent_device_registrations WHERE session_id=OLD."_id";
  IF hashes IS NOT NULL THEN
   UPDATE asan_app.parents SET "fcmTokens"=coalesce((SELECT jsonb_agg(t.value) FROM jsonb_array_elements_text(coalesce("fcmTokens",'[]'::jsonb)) t(value)
    WHERE NOT(encode(sha256(convert_to(t.value,'UTF8')),'hex')=ANY(hashes)) OR EXISTS(SELECT 1 FROM asan_app.parent_device_registrations d WHERE d.parent_id=actor AND d.token_hash=encode(sha256(convert_to(t.value,'UTF8')),'hex'))),'[]'::jsonb) WHERE "_id"=actor;
  END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION asan_app.parent_device_session_closed() FROM PUBLIC;
CREATE TRIGGER parent_device_session_revoked AFTER UPDATE OF "revokedAt" ON asan_app.authsessions FOR EACH ROW EXECUTE FUNCTION asan_app.parent_device_session_closed();
CREATE TRIGGER parent_device_session_removed BEFORE DELETE ON asan_app.authsessions FOR EACH ROW EXECUTE FUNCTION asan_app.parent_device_session_closed();
REVOKE ALL ON asan_app.parent_device_registrations FROM PUBLIC;
