const failure=()=>Object.assign(new Error('SQL_MANUAL_WALLET_ACL_REQUIRED'),{code:'SQL_MANUAL_WALLET_ACL_REQUIRED'});
export function manualWalletMode(env={}) {
 const value=env.ASAN_MANUAL_CAPTAIN_WALLET??'disabled';
 if(!['disabled','read_only','enabled'].includes(value))throw Object.assign(new Error('SQL_MANUAL_WALLET_MODE_INVALID'),{code:'SQL_MANUAL_WALLET_MODE_INVALID'});
 return value;
}
export async function assertManualWalletAcl(pool){
 const {rows:[r]}=await pool.query(`SELECT
 current_database()='asanrides_prod' AND current_user='asanrides_prod_app' AS identity_ok,
 (SELECT bool_and(has_table_privilege(current_user,format('asan_app.%I',n),'SELECT')) FROM unnest(ARRAY['driverpayouts','drivers','parents','bookings','bookingpayments','booking_checkout_intents','captain_manual_withdrawals','captain_manual_allocations']) t(n)) AS reads_ok,
 has_any_column_privilege(current_user,'asan_app.bookings','UPDATE') AND has_any_column_privilege(current_user,'asan_app.bookingpayments','UPDATE') AND has_any_column_privilege(current_user,'asan_app.booking_checkout_intents','UPDATE') AND has_table_privilege(current_user,'asan_app.notifications','INSERT') AS source_locks_ok,
 (SELECT bool_and(has_column_privilege(current_user,'asan_app.captain_manual_withdrawals',n,'INSERT')) FROM unnest(ARRAY['id','driver_id','request_key','amount_paise','status','created_at','updated_at']) t(n)) AS inserts_ok,
 (SELECT bool_and(has_column_privilege(current_user,'asan_app.captain_manual_withdrawals',n,'UPDATE')) FROM unnest(ARRAY['status','claimed_by','bank_reference','confirmation_note','updated_at']) t(n)) AS updates_ok,
 (SELECT bool_and(has_column_privilege(current_user,'asan_app.captain_manual_allocations',n,'INSERT')) FROM unnest(ARRAY['request_id','payout_id','amount_paise','source_hash']) t(n)) AS alloc_ok,
 NOT has_any_column_privilege(current_user,'asan_app.captain_manual_wallet_locks','SELECT')
 AND NOT has_any_column_privilege(current_user,'asan_app.captain_manual_wallet_locks','INSERT')
 AND NOT has_any_column_privilege(current_user,'asan_app.captain_manual_wallet_locks','UPDATE')
 AND NOT has_any_column_privilege(current_user,'asan_app.captain_manual_allocations','UPDATE')
 AND NOT has_any_column_privilege(current_user,'asan_app.driverpayouts','UPDATE')
 AND NOT has_column_privilege(current_user,'asan_app.captain_manual_withdrawals','amount_paise','UPDATE')
 AND NOT has_column_privilege(current_user,'asan_app.captain_manual_withdrawals','driver_id','UPDATE')
 AND NOT has_column_privilege(current_user,'asan_app.captain_manual_withdrawals','request_key','UPDATE')
 AND NOT has_column_privilege(current_user,'asan_app.captain_manual_withdrawals','claimed_by','INSERT')
 AND NOT has_column_privilege(current_user,'asan_app.captain_manual_withdrawals','bank_reference','INSERT')
 AND NOT EXISTS(SELECT 1 FROM unnest(ARRAY['captain_manual_wallet_locks','captain_manual_withdrawals','captain_manual_allocations','driverpayouts']) t(n) WHERE has_table_privilege(current_user,format('asan_app.%I',n),'DELETE') OR has_table_privilege(current_user,format('asan_app.%I',n),'TRUNCATE')) AS restricted_ok,
 EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=to_regprocedure('asan_app.lock_captain_manual_wallet(text)') AND p.prosecdef AND p.proowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user) AND has_function_privilege(current_user,p.oid,'EXECUTE') AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')) AS lock_ok`);
 if(!r||Object.values(r).some(v=>v!==true))throw failure();
 return true;
}