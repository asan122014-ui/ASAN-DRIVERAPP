-- Captain self-registration only: exact 65 missing column privileges observed on live asanrides_prod_app.
-- No table-level grant, delete, truncate, DDL, other role or row changes. Apply only to asanrides_prod after approval.
GRANT INSERT ("attempt_id", "field", "id", "reference", "state") ON TABLE asan_app.driver_registration_assets TO asanrides_prod_app;
GRANT SELECT ("attempt_id", "field", "id", "reference", "state") ON TABLE asan_app.driver_registration_assets TO asanrides_prod_app;
GRANT UPDATE ("state") ON TABLE asan_app.driver_registration_assets TO asanrides_prod_app;
GRANT INSERT ("email", "expires_at", "id", "license_number", "phone", "status", "vehicle_number") ON TABLE asan_app.driver_registration_attempts TO asanrides_prod_app;
GRANT SELECT ("created_at", "driver_id", "email", "expires_at", "id", "license_number", "phone", "status", "updated_at", "vehicle_number") ON TABLE asan_app.driver_registration_attempts TO asanrides_prod_app;
GRANT UPDATE ("driver_id", "email", "expires_at", "license_number", "phone", "status", "updated_at", "vehicle_number") ON TABLE asan_app.driver_registration_attempts TO asanrides_prod_app;
GRANT INSERT ("accountSource", "address", "createdAt", "currentStatus", "driverId", "email", "homeLocation", "_id", "idBack", "idFront", "insurance", "isActive", "isOnline", "licenseBack", "licenseFront", "licenseNumber", "location", "name", "phone", "profilePhoto", "profilePhotoPublicId", "rcBack", "rcFront", "sessionVersion", "status", "updatedAt", "vehicleModel", "vehicleNumber", "vehicleType") ON TABLE asan_app.drivers TO asanrides_prod_app;
