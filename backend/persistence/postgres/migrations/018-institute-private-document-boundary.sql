-- Feature-off schema only. Run with the migration ledger append in the same transaction.
-- Requires the exact reviewed successor-aware runtime before production execution.
BEGIN;
DO $preflight$ BEGIN
 IF current_database()<>'asanrides_prod' OR current_user<>'postgres'
 OR NOT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false)
 OR to_regnamespace('asan_private_docs') IS NOT NULL
 OR to_regclass('asan_app.institute_enrollment_upload_reservations') IS NOT NULL
 OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('asanrides_doc_definer','asanrides_doc_exec','asanrides_prod_doc_login'))
 THEN RAISE EXCEPTION 'Unexpected Institute document migration context'; END IF;
END $preflight$;
CREATE ROLE asanrides_doc_definer NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE asanrides_doc_exec NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT asanrides_doc_definer TO postgres;
-- SOURCE: asan-institute-upload-reservations.review.sql; SHA256: 804965934507d478e46d3c7ba66c09427905aa573aa29a9581eabda19086d68c
-- REVIEW CANDIDATE ONLY: not in any migration manifest. No runtime grants.
-- This table contains upload intents, never the readable document record.
-- Server generates IDs and retains the exact object key; no client path inputs.
-- State transitions must use compare-and-swap on state + token in transactions.
CREATE TABLE asan_app.institute_enrollment_upload_reservations (
 asset_id text PRIMARY KEY CHECK (asset_id ~ '^[0-9a-f]{24}$'),
 institute_id text NOT NULL REFERENCES asan_app.institutes("_id") ON DELETE RESTRICT
   CHECK (institute_id ~ '^[0-9a-f]{24}$'),
 actor_id text NOT NULL REFERENCES asan_app.institute_users("_id") ON DELETE RESTRICT
   CHECK (actor_id ~ '^[0-9a-f]{24}$'),
 reservation_id uuid NOT NULL UNIQUE,
 field text NOT NULL CHECK (field IN ('licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack')),
 state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','upload-claimed','available','cleanup-pending','cleanup-claimed','cleaned')),
 fence_token uuid,
 lease_until timestamptz,
 cleanup_after timestamptz,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 expires_at timestamptz NOT NULL,
 CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
 CHECK (updated_at >= created_at),
 CHECK ((state IN ('upload-claimed','cleanup-claimed')) = (fence_token IS NOT NULL)),
 CHECK ((state IN ('upload-claimed','cleanup-claimed')) = (lease_until IS NOT NULL)),
 CHECK (lease_until IS NULL OR (lease_until > updated_at AND lease_until <= updated_at + interval '5 minutes')),
 CHECK (state <> 'upload-claimed' OR lease_until <= expires_at),
 CHECK ((state IN ('cleanup-pending','cleanup-claimed')) = (cleanup_after IS NOT NULL)),
 CHECK (cleanup_after IS NULL OR cleanup_after >= created_at),
 CHECK (state <> 'cleanup-claimed' OR cleanup_after <= updated_at)
);

-- Run state-specific ordered LIMIT queries; never scan terminal rows to find work.
CREATE INDEX institute_enrollment_upload_expiry_idx
 ON asan_app.institute_enrollment_upload_reservations (expires_at, asset_id)
 WHERE state = 'reserved';
CREATE INDEX institute_enrollment_upload_claim_expiry_idx
 ON asan_app.institute_enrollment_upload_reservations (lease_until, asset_id)
 WHERE state = 'upload-claimed';
CREATE INDEX institute_enrollment_upload_cleanup_idx
 ON asan_app.institute_enrollment_upload_reservations (cleanup_after, asset_id)
 WHERE state = 'cleanup-pending';
CREATE INDEX institute_enrollment_cleanup_claim_expiry_idx
 ON asan_app.institute_enrollment_upload_reservations (lease_until, asset_id)
 WHERE state = 'cleanup-claimed';
CREATE INDEX institute_enrollment_upload_institute_idx
 ON asan_app.institute_enrollment_upload_reservations (institute_id, asset_id);
CREATE INDEX institute_enrollment_upload_actor_idx
 ON asan_app.institute_enrollment_upload_reservations (actor_id, asset_id);

REVOKE ALL ON TABLE asan_app.institute_enrollment_upload_reservations FROM PUBLIC;

-- Required service contract, not enforced by the shape constraints above:
-- Claim only unexpired reserved rows after checking the actor's live tenant and role.
-- Refresh neither an expired upload claim nor its token. Enforce a bounded provider
-- write, and quarantine expired/ambiguous claims long enough for in-flight writes.
-- Finalize only with an unexpired upload lease and matching actor/tenant/token;
-- atomically insert canonical asset metadata and set available (clear lease/token).
-- Cleanup claims use fresh tokens. Verify no canonical asset references the exact
-- deterministic key before delete; retry failures with bounded scheduling/backoff.
-- Clear token/lease on completion. An expired cleanup lease is reclaimed, not
-- assumed successful. Keep available/cleaned states non-claimable; revoke further
-- writes at the service boundary. Institute and actor FKs do not authorize scope.

-- SOURCE: asan-institute-reserve-execute-boundary.review.sql; SHA256: e8e4ea9906ac4ca9b594a58721921ea5271f7969a7cc839f64b5e36bf0380b90
-- REVIEW ONLY / NOT A DEPLOYABLE MIGRATION. NO MANIFEST ENTRY. Ends in ROLLBACK.
-- Native read-only checklist (no data rows or role secrets):
-- 1. Private TLS/CA + exact asanrides_prod, bootstrap/migration identity and expected ledger.
--    SELECT current_database(),current_user,ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid();
-- 2. Compare information_schema.columns and pg_constraint to 001/005 + reviewed reservation DDL;
--    use pg_attribute/pg_class metadata only. Confirm no unexpected asset trigger or existing function.
-- 3. Inspect pg_roles/pg_auth_members transitively: two dedicated NOLOGIN NOINHERIT roles
--    below; neither PUBLIC nor shared app may be a member of the caller or definer.
--    The only future caller should be a dedicated service DB login restricted to this DB.
-- 4. Probe has_schema_privilege/has_column_privilege/has_function_privilege as both roles
--    and PUBLIC via ACL expansion. No caller table rights; only this signature's EXECUTE.
--    Definer's single UPDATE column on each lock target permits FOR SHARE; never grant
--    those UPDATEs to the app/caller login. No future runtime role is created here.
-- 5. On an independently approved native rehearsal: concurrent revoke/config changes,
--    rollback and cross-role deny cases. Keep feature disabled pending review.
-- Trust boundary: the dedicated caller must derive these inputs only from the existing
-- verified claims bridge. SQL revalidates current rows; it does not verify a JWT/HMAC.
-- Compromising the caller can bypass this app-level signature boundary; session IDs are not
-- a replacement for a bearer token. Never expose this path to a generic shared DB role.
-- The 7-day idle limit is the shipping core/Render default; config must pin equality.


DO $gate$
BEGIN
 IF current_database()<>'asanrides_prod' OR current_user<>'postgres'
    OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
    OR to_regclass('asan_app.institute_enrollment_upload_reservations') IS NULL
    OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='asanrides_doc_definer'
       AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication))
    OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='asanrides_doc_exec'
       AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication))
 THEN RAISE EXCEPTION 'Unexpected Institute document boundary context'; END IF;
 IF pg_has_role('asanrides_prod_app','asanrides_doc_exec','MEMBER')
    OR pg_has_role('asanrides_prod_app','asanrides_doc_definer','MEMBER')
    OR pg_has_role('asanrides_doc_exec','asanrides_doc_definer','MEMBER')
    OR pg_has_role('asanrides_doc_definer','asanrides_doc_exec','MEMBER')
 THEN RAISE EXCEPTION 'Unexpected Institute document role inheritance'; END IF;
END
$gate$;

CREATE SCHEMA asan_private_docs AUTHORIZATION asanrides_doc_definer;
REVOKE ALL ON SCHEMA asan_private_docs FROM PUBLIC;
GRANT USAGE ON SCHEMA asan_private_docs TO asanrides_doc_exec;
GRANT USAGE ON SCHEMA asan_app TO asanrides_doc_definer;
GRANT SELECT ("_id","instituteName","instituteCode","sessionVersion",role,"isActive","deletedAt"),
 UPDATE ("updatedAt") ON asan_app.institute_users TO asanrides_doc_definer;
GRANT SELECT ("_id",name,code,"managedEnrollmentEnabled","driverPrefix"),
 UPDATE ("updatedAt") ON asan_app.institutes TO asanrides_doc_definer;
GRANT SELECT ("_id",kind,"accountId","instituteId","accountVersion","revokedAt","expiresAt","lastRenewedAt"),
 UPDATE ("updatedAt") ON asan_app.authsessions TO asanrides_doc_definer;
GRANT INSERT (asset_id,institute_id,actor_id,reservation_id,field,created_at,updated_at,expires_at)
 ON asan_app.institute_enrollment_upload_reservations TO asanrides_doc_definer;

CREATE FUNCTION asan_private_docs.reserve_institute_document(
 p_actor text,p_tenant text,p_sid text,p_version bigint,p_exp bigint,
 p_asset text,p_reservation uuid,p_field text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp
AS $body$
DECLARE
 permitted_until timestamptz;
 at_time timestamptz;
BEGIN
 IF p_actor IS NULL OR p_actor !~ '^[a-f0-9]{24}$' OR p_tenant IS NULL OR p_tenant !~ '^[a-f0-9]{24}$'
    OR p_sid IS NULL OR p_sid !~ '^[a-f0-9]{24}$' OR p_asset IS NULL OR p_asset !~ '^[a-f0-9]{24}$'
    OR p_version IS NULL OR p_version<0 OR p_version>9007199254740991 OR p_exp IS NULL OR p_exp<1
    OR p_reservation IS NULL OR p_field IS NULL
    OR p_field NOT IN ('licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack')
 THEN RETURN false; END IF;

 PERFORM 1 FROM asan_app.institute_users u JOIN asan_app.institutes i
  ON i.name=u."instituteName" AND i.code=u."instituteCode"
  WHERE u."_id"=p_actor AND i."_id"=p_tenant AND u."sessionVersion"=p_version AND u.role='Institute Admin'
   AND u."isActive"=true AND u."deletedAt" IS NULL
   AND i."managedEnrollmentEnabled"=true AND length(btrim(i."driverPrefix"))>0
  FOR SHARE OF u,i;
 IF NOT FOUND THEN RETURN false; END IF;

 SELECT least(s."expiresAt",s."lastRenewedAt"+interval '7 days') INTO permitted_until
  FROM asan_app.authsessions s
  WHERE s."_id"=p_sid AND s.kind='institute' AND s."accountId"=p_actor AND s."instituteId"=p_tenant
   AND s."accountVersion"=p_version AND s."revokedAt" IS NULL AND s."expiresAt" IS NOT NULL
   AND s."lastRenewedAt" IS NOT NULL
  FOR SHARE OF s;

 at_time:=clock_timestamp();
 IF permitted_until IS NULL OR permitted_until<=at_time OR extract(epoch FROM at_time)>=p_exp THEN RETURN false; END IF;
 INSERT INTO asan_app.institute_enrollment_upload_reservations
  (asset_id,institute_id,actor_id,reservation_id,field,created_at,updated_at,expires_at)
 VALUES (p_asset,p_tenant,p_actor,p_reservation,p_field,at_time,at_time,at_time+interval '10 minutes');
 RETURN true;
END
$body$;
ALTER FUNCTION asan_private_docs.reserve_institute_document(text,text,text,bigint,bigint,text,uuid,text)
 OWNER TO asanrides_doc_definer;
REVOKE ALL ON FUNCTION asan_private_docs.reserve_institute_document(text,text,text,bigint,bigint,text,uuid,text)
 FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asan_private_docs.reserve_institute_document(text,text,text,bigint,bigint,text,uuid,text)
 TO asanrides_doc_exec;

-- Claim/finalize/read/worker deliberately absent. No caller login, no shared role grant.

-- SOURCE: asan-institute-claim-finalize-execute-boundary.review.sql; SHA256: e77f1b6ec122318c59c9b9c395436925511f74cdc77dc2b964016200cfac7880
-- REVIEW ONLY. Not a numbered migration, not deployable. Always ROLLBACK.
-- Compose with the reserve boundary in the same reviewed deployment bundle;
-- the reserve review script itself rolls back. Private schema and both audited
-- NOLOGIN roles must exist inside that review transaction or from a reviewed
-- baseline. No service login or shared app permissions are provisioned here.
-- Accept claims only from the trusted verified Institute JWT bridge, using the
-- identical 7-day idle default. No JWT signature key or hash belongs in SQL.

DO $gate$
BEGIN
 IF current_database()<>'asanrides_prod' OR current_user<>'postgres'
   OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
   OR to_regclass('asan_app.institute_enrollment_upload_reservations') IS NULL
   OR to_regprocedure('asan_private_docs.reserve_institute_document(text,text,text,bigint,bigint,text,uuid,text)') IS NULL
 THEN RAISE EXCEPTION 'Unexpected Institute document boundary context'; END IF;
 IF pg_has_role('asanrides_prod_app','asanrides_doc_exec','MEMBER')
    OR pg_has_role('asanrides_prod_app','asanrides_doc_definer','MEMBER')
    OR pg_has_role('asanrides_doc_exec','asanrides_doc_definer','MEMBER')
 THEN RAISE EXCEPTION 'Unexpected Institute document role inheritance'; END IF;
END
$gate$;

GRANT SELECT (asset_id,institute_id,actor_id,reservation_id,field,state,expires_at,lease_until,fence_token),
 UPDATE (state,fence_token,updated_at,lease_until)
 ON asan_app.institute_enrollment_upload_reservations TO asanrides_doc_definer;
GRANT INSERT ("_id","instituteId","uploadedBy",field,"publicId",format,"originalName","createdAt","updatedAt")
 ON asan_app.instituteenrollmentassets TO asanrides_doc_definer;

-- Invoker helper: only the NOLOGIN definer can invoke it; never grant EXECUTE to
-- the service caller. It inherits the enclosing operation's locks and txn.
CREATE FUNCTION asan_private_docs.lock_institute_document_writer(
 p_actor text,p_tenant text,p_sid text,p_version bigint,p_exp bigint
) RETURNS timestamptz LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp
AS $body$
DECLARE permitted_until timestamptz; at_time timestamptz;
BEGIN
 IF p_actor IS NULL OR p_actor !~ '^[a-f0-9]{24}$' OR p_tenant IS NULL OR p_tenant !~ '^[a-f0-9]{24}$'
    OR p_sid IS NULL OR p_sid !~ '^[a-f0-9]{24}$'
    OR p_version IS NULL OR p_version<0 OR p_version>9007199254740991
    OR p_exp IS NULL OR p_exp<1
 THEN RETURN NULL; END IF;

 PERFORM 1 FROM asan_app.institute_users u JOIN asan_app.institutes i
  ON i.name=u."instituteName" AND i.code=u."instituteCode"
  WHERE u."_id"=p_actor AND i."_id"=p_tenant AND u."sessionVersion"=p_version AND u.role='Institute Admin'
   AND u."isActive"=true AND u."deletedAt" IS NULL
   AND i."managedEnrollmentEnabled"=true AND length(btrim(i."driverPrefix"))>0
  FOR SHARE OF u,i;
 IF NOT FOUND THEN RETURN NULL; END IF;

 SELECT least(s."expiresAt",s."lastRenewedAt"+interval '7 days') INTO permitted_until
  FROM asan_app.authsessions s
  WHERE s."_id"=p_sid AND s.kind='institute' AND s."accountId"=p_actor AND s."instituteId"=p_tenant
   AND s."accountVersion"=p_version AND s."revokedAt" IS NULL AND s."expiresAt" IS NOT NULL
   AND s."lastRenewedAt" IS NOT NULL
  FOR SHARE OF s;
 at_time:=clock_timestamp();
 IF permitted_until IS NULL OR permitted_until<=at_time OR extract(epoch FROM at_time)>=p_exp THEN RETURN NULL; END IF;
 RETURN permitted_until;
END
$body$;

CREATE FUNCTION asan_private_docs.claim_institute_document(
 p_actor text,p_tenant text,p_sid text,p_version bigint,p_exp bigint,
 p_asset text,p_reservation uuid,p_fence uuid
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp SET lock_timeout='2s'
AS $body$
DECLARE allowed_until timestamptz; claimed_field text; claimed_lease timestamptz;
BEGIN
 IF p_asset IS NULL OR p_asset !~ '^[a-f0-9]{24}$' OR p_reservation IS NULL OR p_fence IS NULL
   OR p_reservation=p_fence THEN RETURN NULL; END IF;
 allowed_until:=asan_private_docs.lock_institute_document_writer(p_actor,p_tenant,p_sid,p_version,p_exp);
 IF allowed_until IS NULL THEN RETURN NULL; END IF;
 WITH ts AS MATERIALIZED (SELECT clock_timestamp() AS t)
 UPDATE asan_app.institute_enrollment_upload_reservations r
  SET state='upload-claimed',fence_token=p_fence,updated_at=ts.t,
   lease_until=least(ts.t+interval '2 minutes',r.expires_at)
  FROM ts WHERE r.asset_id=p_asset AND r.institute_id=p_tenant AND r.actor_id=p_actor
   AND r.reservation_id=p_reservation AND r.state='reserved' AND r.expires_at>ts.t+interval '30 seconds'
   AND ts.t<allowed_until AND extract(epoch FROM ts.t)<p_exp
  RETURNING r.field,r.lease_until INTO claimed_field,claimed_lease;
 IF claimed_field IS NOT NULL AND (clock_timestamp()>=allowed_until OR clock_timestamp()>=claimed_lease OR extract(epoch FROM clock_timestamp())>=p_exp)
 THEN RAISE EXCEPTION 'Institute document operation expired' USING ERRCODE='57014'; END IF;
 RETURN claimed_field;
END
$body$;

-- Call only after the same trusted process obtains an unambiguous one-attempt
-- conditional private PUT receipt. SQL does not contact R2 or verify its receipt.
CREATE FUNCTION asan_private_docs.finalize_institute_document(
 p_actor text,p_tenant text,p_sid text,p_version bigint,p_exp bigint,
 p_asset text,p_reservation uuid,p_fence uuid,p_name text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp SET lock_timeout='2s'
AS $body$
DECLARE allowed_until timestamptz; final_field text; existing_lease timestamptz;
BEGIN
 IF p_asset IS NULL OR p_asset !~ '^[a-f0-9]{24}$' OR p_reservation IS NULL OR p_fence IS NULL
    OR p_name IS NULL OR char_length(p_name) NOT BETWEEN 1 AND 150 OR p_name<>btrim(p_name)
    OR p_name ~ '[[:cntrl:]/]' OR position(chr(92) IN p_name)>0
    OR translate(p_name,U&'\202A\202B\202C\202D\202E\2066\2067\2068\2069','')<>p_name
 THEN RETURN NULL; END IF;

 allowed_until:=asan_private_docs.lock_institute_document_writer(p_actor,p_tenant,p_sid,p_version,p_exp);
 IF allowed_until IS NULL THEN RETURN NULL; END IF;
 SELECT r.lease_until INTO existing_lease FROM asan_app.institute_enrollment_upload_reservations r
  WHERE r.asset_id=p_asset AND r.institute_id=p_tenant AND r.actor_id=p_actor AND r.reservation_id=p_reservation
   AND r.state='upload-claimed' AND r.fence_token=p_fence
  FOR UPDATE OF r;
 IF existing_lease IS NULL OR existing_lease<=clock_timestamp() THEN RETURN NULL; END IF;
 WITH ts AS MATERIALIZED (SELECT clock_timestamp() AS t)
 UPDATE asan_app.institute_enrollment_upload_reservations r
  SET state='available',fence_token=NULL,lease_until=NULL,updated_at=ts.t
  FROM ts WHERE r.asset_id=p_asset AND r.institute_id=p_tenant AND r.actor_id=p_actor
   AND r.reservation_id=p_reservation AND r.state='upload-claimed' AND r.fence_token=p_fence
   AND r.lease_until>ts.t AND ts.t<allowed_until AND extract(epoch FROM ts.t)<p_exp
  RETURNING r.field INTO final_field;
 IF final_field IS NULL THEN RETURN NULL; END IF;
 INSERT INTO asan_app.instituteenrollmentassets
   ("_id","instituteId","uploadedBy",field,"publicId",format,"originalName","createdAt","updatedAt")
 VALUES (p_asset,p_tenant,p_actor,final_field,'r2://asan/institute-enrollment/'||p_tenant||'/'||p_asset||'.jpg',
   'jpg',p_name,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
 IF clock_timestamp()>=allowed_until OR clock_timestamp()>=existing_lease OR extract(epoch FROM clock_timestamp())>=p_exp
 THEN RAISE EXCEPTION 'Institute document operation expired' USING ERRCODE='57014'; END IF;
 RETURN final_field;
END
$body$;

ALTER FUNCTION asan_private_docs.lock_institute_document_writer(text,text,text,bigint,bigint) OWNER TO asanrides_doc_definer;
ALTER FUNCTION asan_private_docs.claim_institute_document(text,text,text,bigint,bigint,text,uuid,uuid) OWNER TO asanrides_doc_definer;
ALTER FUNCTION asan_private_docs.finalize_institute_document(text,text,text,bigint,bigint,text,uuid,uuid,text) OWNER TO asanrides_doc_definer;
REVOKE ALL ON FUNCTION asan_private_docs.lock_institute_document_writer(text,text,text,bigint,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION asan_private_docs.claim_institute_document(text,text,text,bigint,bigint,text,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION asan_private_docs.finalize_institute_document(text,text,text,bigint,bigint,text,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asan_private_docs.claim_institute_document(text,text,text,bigint,bigint,text,uuid,uuid) TO asanrides_doc_exec;
GRANT EXECUTE ON FUNCTION asan_private_docs.finalize_institute_document(text,text,text,bigint,bigint,text,uuid,uuid,text) TO asanrides_doc_exec;

-- No raw caller ACL, login, read signing, cleanup, provider, or shared app grants.

-- SOURCE: asan-institute-read-execute-boundary.review.sql; SHA256: c4319e85b2b909ccdf3d992bbd0ec6f49950fe98062d22d63e6cc4373e5deb7a
-- REVIEW ONLY. Not a numbered migration; not deployable; always rolls back.
-- Assemble the reservation table, reserve boundary, claim/finalize boundary, and
-- this exact read signature in one reviewed deployment bundle. Earlier review
-- files each roll back; a real deployment is outside this artifact's authority.
-- The dedicated caller must use the existing locally verified JWT claims
-- capability; SQL independently verifies current DB identity/revocation, not JWT
-- signature. Keep the 7-day idle limit equal to the trusted Render session config.

DO $gate$
BEGIN
 IF current_database()<>'asanrides_prod' OR current_user<>'postgres'
    OR NOT EXISTS(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
    OR to_regclass('asan_app.institute_enrollment_upload_reservations') IS NULL
    OR to_regprocedure('asan_private_docs.finalize_institute_document(text,text,text,bigint,bigint,text,uuid,uuid,text)') IS NULL
 THEN RAISE EXCEPTION 'Unexpected Institute document read-boundary context'; END IF;
 IF pg_has_role('asanrides_prod_app','asanrides_doc_exec','MEMBER')
    OR pg_has_role('asanrides_prod_app','asanrides_doc_definer','MEMBER')
    OR pg_has_role('asanrides_doc_exec','asanrides_doc_definer','MEMBER')
 THEN RAISE EXCEPTION 'Unexpected Institute document role inheritance'; END IF;
END
$gate$;

-- Prior grants already cover session/member and reservation locks. This is the
-- only extra table grant for read, exclusive to the reviewed NOLOGIN definer.
GRANT SELECT ("_id","instituteId","uploadedBy",field,"publicId",format,"deletedAt","cleanupPending"),
 UPDATE ("updatedAt") ON asan_app.instituteenrollmentassets TO asanrides_doc_definer;

CREATE FUNCTION asan_private_docs.read_institute_document_key(
 p_actor text,p_tenant text,p_sid text,p_version bigint,p_exp bigint,p_role text,p_asset text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp SET lock_timeout='2s'
AS $body$
DECLARE allowed_until timestamptz; expected_key text; matched boolean;
BEGIN
 IF p_actor IS NULL OR p_actor !~ '^[a-f0-9]{24}$' OR p_tenant IS NULL OR p_tenant !~ '^[a-f0-9]{24}$'
    OR p_sid IS NULL OR p_sid !~ '^[a-f0-9]{24}$' OR p_asset IS NULL OR p_asset !~ '^[a-f0-9]{24}$'
    OR p_version IS NULL OR p_version<0 OR p_version>9007199254740991 OR p_exp IS NULL OR p_exp<1
    OR p_role IS NULL OR p_role NOT IN ('Institute Admin','Transport Manager')
 THEN RETURN NULL; END IF;

 -- READ preserves current policy: existing final documents remain readable by
 -- authorized staff even if intake is off. Composition can disable all routes.
 PERFORM 1 FROM asan_app.institute_users u JOIN asan_app.institutes i
   ON i.name=u."instituteName" AND i.code=u."instituteCode"
  WHERE u."_id"=p_actor AND i."_id"=p_tenant AND u."sessionVersion"=p_version AND u.role=p_role
    AND u."isActive"=true AND u."deletedAt" IS NULL
  FOR SHARE OF u,i;
 IF NOT FOUND THEN RETURN NULL; END IF;

 SELECT least(s."expiresAt",s."lastRenewedAt"+interval '7 days') INTO allowed_until
   FROM asan_app.authsessions s
  WHERE s."_id"=p_sid AND s.kind='institute' AND s."accountId"=p_actor AND s."instituteId"=p_tenant
    AND s."accountVersion"=p_version AND s."revokedAt" IS NULL
    AND s."expiresAt" IS NOT NULL AND s."lastRenewedAt" IS NOT NULL
  FOR SHARE OF s;
 IF allowed_until IS NULL OR allowed_until<=clock_timestamp() OR extract(epoch FROM clock_timestamp())>=p_exp
 THEN RETURN NULL; END IF;

 expected_key:='asan/institute-enrollment/'||p_tenant||'/'||p_asset||'.jpg';
 SELECT true INTO matched FROM asan_app.institute_enrollment_upload_reservations r
  JOIN asan_app.instituteenrollmentassets a
    ON a."_id"=r.asset_id AND a."instituteId"=r.institute_id AND a."uploadedBy"=r.actor_id AND a.field=r.field
  WHERE r.asset_id=p_asset AND r.institute_id=p_tenant AND r.state='available'
    AND a."publicId"='r2://'||expected_key AND a.format='jpg'
    AND a."deletedAt" IS NULL AND a."cleanupPending" IS NOT TRUE
  FOR SHARE OF r,a;
 IF matched IS DISTINCT FROM true OR clock_timestamp()>=allowed_until OR extract(epoch FROM clock_timestamp())>=p_exp
 THEN RETURN NULL; END IF;
 RETURN expected_key;
END
$body$;
ALTER FUNCTION asan_private_docs.read_institute_document_key(text,text,text,bigint,bigint,text,text)
 OWNER TO asanrides_doc_definer;
REVOKE ALL ON FUNCTION asan_private_docs.read_institute_document_key(text,text,text,bigint,bigint,text,text)
 FROM PUBLIC;
GRANT EXECUTE ON FUNCTION asan_private_docs.read_institute_document_key(text,text,text,bigint,bigint,text,text)
 TO asanrides_doc_exec;

-- Caller must hold one dedicated-pool SQL transaction over first read,
-- bounded local signing (no GET/HEAD/network), identical second read, COMMIT.
-- Return the 60s signed URL only after same-key second read + COMMIT; otherwise
-- discard it and ROLLBACK. Never sign or forward a caller-provided path.
-- Running in autocommit is invalid for this signing workflow: locks end before
-- local signing. The SQL result is only key text, not any provider or account data.
-- No runtime or generic app role receives raw tables, signer credentials or login.

REVOKE asanrides_doc_definer FROM postgres;
DO $postflight$ DECLARE matches integer; BEGIN
 SELECT count(*) INTO matches FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='asan_private_docs'
  AND p.prosecdef AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='asanrides_doc_definer')
  AND has_function_privilege('asanrides_doc_exec',p.oid,'EXECUTE')
  AND NOT has_function_privilege('asanrides_prod_app',p.oid,'EXECUTE')
  AND NOT EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE');
 IF matches<>4 OR (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='asan_private_docs' AND has_function_privilege('asanrides_doc_exec',p.oid,'EXECUTE'))<>4
 OR EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname IN ('asan_app','asan_private_docs') AND t.relkind IN ('r','p','v','m','f') AND
 (has_table_privilege('asanrides_doc_exec',t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege('asanrides_doc_exec',t.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
 THEN RAISE EXCEPTION 'Institute document grant verification failed'; END IF;
END $postflight$;
COMMIT;
