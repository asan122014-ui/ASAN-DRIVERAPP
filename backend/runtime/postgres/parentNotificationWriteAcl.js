const fail=code=>Object.assign(new Error(code),{code});
export function parentNotificationWriteMode(env){
 const value=env?.ASAN_PARENT_NOTIFICATION_WRITES??'disabled';
 if(!['enabled','disabled'].includes(value))throw fail('SQL_PARENT_NOTIFICATION_WRITES_INVALID');
 return value==='enabled';
}
export async function assertParentNotificationWriteAcl(pool){
 const {rows:[r]}=await pool.query(
 "SELECT current_database()='asanrides_prod' AND current_user='asanrides_prod_app' AS target, "+
 " NOT has_table_privilege(current_user,'asan_app.notifications','UPDATE') "+
 " AND (SELECT array_agg(attname::text ORDER BY attname::text) FROM pg_attribute "+
 " WHERE attrelid=to_regclass('asan_app.notifications') AND attnum>0 AND NOT attisdropped "+
 " AND has_column_privilege(current_user,attrelid,attnum,'UPDATE'))=ARRAY['read','readAt']::text[] AS ready");
 if(r?.target!==true||r.ready!==true)throw fail('SQL_PARENT_NOTIFICATION_WRITE_GRANTS_REQUIRED');
}