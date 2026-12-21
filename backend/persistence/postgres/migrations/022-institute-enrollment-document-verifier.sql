-- Apply only inside the exact guarded transaction that appends entry 17.
GRANT asanrides_doc_definer TO postgres;

CREATE FUNCTION asan_private_docs.verify_institute_driver_documents(
 p_actor text,p_tenant text,p_sid text,p_version bigint,p_exp bigint,p_documents jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp SET lock_timeout='2s'
AS $verify$
DECLARE
 fields constant text[] := ARRAY['licenseFront','licenseBack','rcFront','rcBack','insurance','idFront','idBack'];
 entry record;
 allowed_until timestamptz;
BEGIN
 IF jsonb_typeof(p_documents) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 IF (SELECT count(*) FROM jsonb_each(p_documents))<>7
 OR (SELECT count(DISTINCT value) FROM jsonb_each(p_documents))<>7
 OR EXISTS(SELECT 1 FROM jsonb_each(p_documents)
   WHERE NOT(key=ANY(fields)) OR jsonb_typeof(value)<>'string'
      OR p_documents->>key !~ '^[a-f0-9]{24}$')
 THEN RETURN false; END IF;
 allowed_until:=asan_private_docs.lock_institute_document_writer(p_actor,p_tenant,p_sid,p_version,p_exp);
 IF allowed_until IS NULL THEN RETURN false; END IF;
 FOR entry IN SELECT key,value FROM jsonb_each_text(p_documents) ORDER BY value LOOP
  -- Existing function verifies tenant, active session, canonical private R2
  -- key, format, available reservation and non-deleted asset. It locks both
  -- rows until the caller's enrollment transaction completes.
  IF asan_private_docs.read_institute_document_key(p_actor,p_tenant,p_sid,p_version,p_exp,'Institute Admin',entry.value) IS NULL
  OR NOT EXISTS(SELECT 1 FROM asan_app.institute_enrollment_upload_reservations r
    WHERE r.asset_id=entry.value AND r.institute_id=p_tenant AND r.field=entry.key)
  THEN RETURN false; END IF;
 END LOOP;
 RETURN clock_timestamp()<allowed_until AND extract(epoch FROM clock_timestamp())<p_exp;
END
$verify$;
ALTER FUNCTION asan_private_docs.verify_institute_driver_documents(text,text,text,bigint,bigint,jsonb) OWNER TO asanrides_doc_definer;
REVOKE ALL ON FUNCTION asan_private_docs.verify_institute_driver_documents(text,text,text,bigint,bigint,jsonb) FROM PUBLIC;
GRANT USAGE ON SCHEMA asan_private_docs TO asanrides_prod_app;
GRANT EXECUTE ON FUNCTION asan_private_docs.verify_institute_driver_documents(text,text,text,bigint,bigint,jsonb) TO asanrides_prod_app;
REVOKE asanrides_doc_definer FROM postgres;
