import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const sources=[
 ['001-operational-schema',new URL('../../persistence/postgres/migrations/001-operational-schema.sql',import.meta.url)],
 ...['004-worker-runtime','005-authentication','006-finance','007-tracking-duty','008-driver-registration','009-institute-invitations','010-parent-account-actions','011-payment-webhook-inbox'].map(name=>[name,new URL('../../persistence/postgres/migrations/'+name+'.sql',import.meta.url)])
];
export async function stagingMigrationManifest(){
 return Promise.all(sources.map(async([name,url],index)=>{
  const sql=(await readFile(url,'utf8')).replaceAll('\r\n','\n');
  return {name,ordinal:index+1,digest:createHash('sha256').update(sql).digest('hex'),sql};
 }));
}

export async function productionMigrationManifest(){
 const base=await stagingMigrationManifest();
 const name='014-live-payment-webhook-inbox';
 const sql=(await readFile(new URL('../../persistence/postgres/migrations/'+name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
  const routeLock='015-institute-duty-route-lock';
 const routeSql=(await readFile(new URL('../../persistence/postgres/migrations/'+routeLock+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 const payoutLock='016-booking-payout-lock';
 const payoutSql=(await readFile(new URL('../../persistence/postgres/migrations/'+payoutLock+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 return [...base,
  {name,ordinal:base.length+1,digest:createHash('sha256').update(sql).digest('hex'),sql},
  {name:routeLock,ordinal:base.length+2,digest:createHash('sha256').update(routeSql).digest('hex'),sql:routeSql},
  {name:payoutLock,ordinal:base.length+3,digest:createHash('sha256').update(payoutSql).digest('hex'),sql:payoutSql}];
}

export function migrationStatements(sql){
 // These are owned, hash-bound SQL files. Remove only the existing outer
 // transaction wrappers so the caller owns one atomic migration transaction.
 return sql.replace(/^BEGIN;\s*$/gm,'').replace(/^COMMIT;\s*$/gm,'');
}
