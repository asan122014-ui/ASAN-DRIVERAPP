-- Phase 1 only; mutually exclusive with automatic payout migration.
CREATE TABLE asan_app.captain_manual_wallet_locks (
 driver_id text PRIMARY KEY REFERENCES asan_app.drivers("_id")
);
CREATE TABLE asan_app.captain_manual_withdrawals (
 id uuid PRIMARY KEY,
 driver_id text NOT NULL REFERENCES asan_app.drivers("_id"),
 request_key uuid NOT NULL,
 amount_paise bigint NOT NULL CHECK(amount_paise BETWEEN 1 AND 9007199254740991),
 status text NOT NULL CHECK(status IN ('requested','processing','done','declined')),
 created_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL,
 claimed_by text,
 bank_reference text UNIQUE CHECK(bank_reference IS NULL OR bank_reference ~ '^[A-Z0-9-]{8,64}$'),
 confirmation_note text CHECK(confirmation_note IS NULL OR length(confirmation_note)<=300),
 UNIQUE(driver_id,request_key),
 CHECK((status IN ('processing','done'))=(claimed_by IS NOT NULL)),
 CHECK((status='done')=(bank_reference IS NOT NULL))
);
CREATE UNIQUE INDEX captain_manual_one_open ON asan_app.captain_manual_withdrawals(driver_id) WHERE status IN ('requested','processing');
CREATE INDEX captain_manual_status ON asan_app.captain_manual_withdrawals(status,created_at);
CREATE TABLE asan_app.captain_manual_allocations(
 request_id uuid NOT NULL REFERENCES asan_app.captain_manual_withdrawals(id),
 payout_id text NOT NULL REFERENCES asan_app.driverpayouts("_id"),
 amount_paise bigint NOT NULL CHECK(amount_paise BETWEEN 1 AND 9007199254740991),
 source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(request_id,payout_id)
);
REVOKE ALL ON asan_app.captain_manual_wallet_locks,asan_app.captain_manual_withdrawals,asan_app.captain_manual_allocations FROM PUBLIC;
-- Narrow owner-only locking routine; runtime role cannot edit the lock table.
CREATE FUNCTION asan_app.lock_captain_manual_wallet(p_driver_id text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
BEGIN
 IF p_driver_id IS NULL OR p_driver_id !~ '^[a-f0-9]{24}$' OR NOT EXISTS
  (SELECT 1 FROM asan_app.drivers d WHERE d."_id"=p_driver_id) THEN
  RAISE EXCEPTION 'Invalid wallet lock owner';
 END IF;
 INSERT INTO asan_app.captain_manual_wallet_locks(driver_id) VALUES(p_driver_id) ON CONFLICT DO NOTHING;
 PERFORM driver_id FROM asan_app.captain_manual_wallet_locks WHERE driver_id=p_driver_id FOR UPDATE;
 RETURN FOUND;
END
$fn$;
REVOKE ALL ON FUNCTION asan_app.lock_captain_manual_wallet(text) FROM PUBLIC;
-- No privileges on existing payment/booking/payout tables added or expanded.
REVOKE ALL ON asan_app.captain_manual_wallet_locks,asan_app.captain_manual_withdrawals,asan_app.captain_manual_allocations FROM asanrides_prod_app;
GRANT EXECUTE ON FUNCTION asan_app.lock_captain_manual_wallet(text) TO asanrides_prod_app;
GRANT SELECT ON asan_app.captain_manual_withdrawals,asan_app.captain_manual_allocations TO asanrides_prod_app;
GRANT INSERT(id,driver_id,request_key,amount_paise,status,created_at,updated_at) ON asan_app.captain_manual_withdrawals TO asanrides_prod_app;
GRANT UPDATE(status,claimed_by,bank_reference,confirmation_note,updated_at) ON asan_app.captain_manual_withdrawals TO asanrides_prod_app;
GRANT INSERT(request_id,payout_id,amount_paise,source_hash) ON asan_app.captain_manual_allocations TO asanrides_prod_app;