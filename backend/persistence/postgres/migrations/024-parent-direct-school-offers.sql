ALTER TABLE asan_app.school_offer_issuance
 ALTER COLUMN issuer_id DROP NOT NULL,
 ADD COLUMN parent_issuer_id text REFERENCES asan_app.parents("_id"),
 ADD CONSTRAINT school_offer_single_issuer CHECK (
  (issuer_id IS NOT NULL AND parent_issuer_id IS NULL) OR
  (issuer_id IS NULL AND parent_issuer_id IS NOT NULL AND parent_issuer_id = parent_id AND generation = 1)
 );
GRANT INSERT (parent_issuer_id) ON asan_app.school_offer_issuance TO asanrides_prod_app;