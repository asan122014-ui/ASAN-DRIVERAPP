import assert from 'node:assert/strict';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import express from 'express';
import {mountParentNotificationReads} from '../persistence/postgres/features.js';
import {mountParentNotificationActions,parseParentNotificationAction} from '../persistence/postgres/parentNotificationActions.js';
import {stagingMigrationManifest} from '../runtime/postgres/manifest.js';
import {assertParentNotificationWriteAcl,parentNotificationWriteMode} from '../runtime/postgres/parentNotificationWriteAcl.js';
import {createPostgresAuthSessions} from '../persistence/postgres/authSessionsCore.js';

assert.equal(parentNotificationWriteMode({}),false);
assert.equal(parentNotificationWriteMode({ASAN_PARENT_NOTIFICATION_WRITES:'enabled'}),true);
assert.throws(()=>parentNotificationWriteMode({ASAN_PARENT_NOTIFICATION_WRITES:'true'}),{code:'SQL_PARENT_NOTIFICATION_WRITES_INVALID'});

const pgModule=process.env.ASAN_REHEARSAL_PGLITE;
if(!pgModule)throw new Error('Set ASAN_REHEARSAL_PGLITE to a local PGlite module path');
const {PGlite}=await import(pathToFileURL(pgModule).href);
const db=new PGlite();
const p='a'.repeat(24),q='b'.repeat(24),tenant='c'.repeat(24),elsewhere='d'.repeat(24),child='e'.repeat(24),wrongChild='f'.repeat(24),deleted='0'.repeat(24),otherChild='9'.repeat(24);
const n1='1'.repeat(24),n2='2'.repeat(24),n3='3'.repeat(24),n4='4'.repeat(24),n5='5'.repeat(24),n6='6'.repeat(24),n7='7'.repeat(24);
const prefix='/api/notifications/';
const all=prefix+'read-all?parentId='+p;
assert.deepEqual(parseParentNotificationAction(all+'&childId='+child),{kind:'all',parentId:p,childId:child});
assert.equal(parseParentNotificationAction(all+'&parentId='+p),null);
assert.equal(parseParentNotificationAction(prefix+'read-all?driverId=DRIVER'),null);
assert.equal(parseParentNotificationAction(prefix+n1+'/read?parentId='+p),null);
let injectedRetry=false,retryCount=0;
const appQuery=async(sql,args)=>{
 if(injectedRetry&&sql.startsWith('UPDATE asan_app.notifications n')){
  injectedRetry=false;retryCount++;throw Object.assign(new Error('Synthetic serialization retry'),{code:'40001'});
 }
 const r=await db.query(sql,args);
 return {...r,rowCount:r.affectedRows};
};
const pool={query:appQuery,connect:async()=>({query:appQuery,release(){}})};
let server;
try{
 for(const migration of await stagingMigrationManifest())await db.exec(migration.sql);
 for(const [i,name,email] of [[tenant,'Fictional A','a@example.invalid'],[elsewhere,'Fictional B','b@example.invalid']])await db.query(
  'INSERT INTO asan_app.institutes("_id",name,code,"adminEmail") VALUES ($1,$2,$1,$3)',[i,name,email]);
 for(const [i,email,phone] of [[p,'one@example.invalid','555000001'],[q,'two@example.invalid','555000002']])await db.query(
  'INSERT INTO asan_app.parents("_id",name,email,phone,"accountSource","instituteId",address,"homeLocation") VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[i,'Parent Fixture',email,phone,'institute',tenant,'Fictional address',JSON.stringify({type:'Point',coordinates:[0,0]})]);
 for(const [i,par,t,removed] of [[child,p,tenant,null],[wrongChild,p,elsewhere,null],[deleted,p,tenant,new Date()],[otherChild,p,tenant,null]])await db.query(
  'INSERT INTO asan_app.children("_id",name,"parentId","accountSource","instituteId","deletedAt","instituteReference") VALUES ($1,$2,$3,$4,$5,$6,$1)',[i,'Fixture Child',par,'institute',t,removed]);
 for(const [i,par,ch,kind,read] of [
  [n1,p,child,'parent',false],[n2,p,null,'parent',null],[n3,p,wrongChild,'parent',false],[n4,q,null,'parent',false],
  [n5,p,null,'driver',false],[n6,p,deleted,'parent',false],[n7,p,otherChild,'parent',false]
 ])await db.query('INSERT INTO asan_app.notifications("_id",parent,child,"recipientType",title,message,read,driver) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',[i,par,ch,kind,'Fixture title','Fixture message',read,kind==='driver'?'ASAN-FIXTURE':null]);

 await db.query('UPDATE asan_app.notifications SET "notificationKey"=$2,meta=$3::jsonb WHERE "_id"=$1',[n1,'BOOKING_PAID',JSON.stringify({bookingId:'8'.repeat(24),invoiceId:'https://invalid.example',privateAddress:'Never expose',tripId:'7'.repeat(24)})]);
 const sessions=createPostgresAuthSessions(pool,{secret:Buffer.alloc(32,7)});
 const owner=await sessions.issueSession({kind:'parent',accountId:p});
 const other=await sessions.issueSession({kind:'parent',accountId:q});

 // Exercise the effective PostgreSQL ACL locally; substitute only the fixture database's name.
 const acl={query:sql=>db.query(sql.replace("current_database()='asanrides_prod'","true"))};
 await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN; GRANT USAGE ON SCHEMA asan_app TO asanrides_prod_app;');
 await db.exec('GRANT SELECT ("_id",parent,child,"recipientType",title,message,type,priority,read,"readAt","createdAt","notificationKey",meta) ON asan_app.notifications TO asanrides_prod_app;');
 await db.exec('GRANT SELECT ("_id","parentId","accountSource","instituteId","deletedAt") ON asan_app.children TO asanrides_prod_app;');
 await db.exec('GRANT SELECT, UPDATE ("sessionVersion") ON asan_app.parents TO asanrides_prod_app;');
 await db.exec('GRANT SELECT, UPDATE (name) ON asan_app.institutes TO asanrides_prod_app;');
 await db.exec('GRANT SELECT, UPDATE ("revokedAt") ON asan_app.authsessions TO asanrides_prod_app;');
 await db.exec('SET ROLE asanrides_prod_app');
 await assert.rejects(assertParentNotificationWriteAcl(acl),{code:'SQL_PARENT_NOTIFICATION_WRITE_GRANTS_REQUIRED'});
 await db.exec('RESET ROLE; GRANT UPDATE (read,"readAt",message) ON asan_app.notifications TO asanrides_prod_app; SET ROLE asanrides_prod_app;');
 await assert.rejects(assertParentNotificationWriteAcl(acl),{code:'SQL_PARENT_NOTIFICATION_WRITE_GRANTS_REQUIRED'});
 await db.exec('RESET ROLE; REVOKE UPDATE(message) ON asan_app.notifications FROM asanrides_prod_app; SET ROLE asanrides_prod_app;');
 await assertParentNotificationWriteAcl(acl);

 const app=express();
 mountParentNotificationReads(app,pool,{sessions});
 mountParentNotificationActions(app,pool,{sessions});
 app.use((_req,res)=>res.status(501).json({success:false}));
 server=app.listen(0,'127.0.0.1');await once(server,'listening');
 const request=async(path,status,method='PUT',token=owner.token)=>{
  const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method,headers:token?{Authorization:'Bearer '+token}:{}});
  const result=await r.json();assert.equal(r.status,status,JSON.stringify(result));return result;
 };
 await request(prefix+n1+'/read',401,'PUT',null);
 await request(prefix+n1+'/read',404,'PUT',other.token);
 await request(all,403,'PUT',other.token);
 for(const n of [n3,n4,n5,n6])await request(prefix+n+'/read',404);
 injectedRetry=true;
 const one=await request(prefix+n1+'/read',200);
 assert.equal(retryCount,1);
 assert.equal(one.message,'Notification marked as read');assert.equal(one.data._id,n1);
 assert.equal(one.data.read,true);assert.ok(one.data.readAt);assert.equal(one.data.notificationKey,'BOOKING_PAID');assert.deepEqual(one.data.meta,{bookingId:'8'.repeat(24),tripId:'7'.repeat(24)});
 const again=await request(prefix+n1+'/read',200);
 assert.equal(again.message,'Notification already read');assert.equal(again.data.readAt,one.data.readAt);
 assert.equal((await request(all+'&childId='+otherChild,200)).modifiedCount,1);
 assert.equal((await request(all,200)).modifiedCount,1);
 assert.equal((await request(all,200)).modifiedCount,0);
 const read=await request(prefix+'parent/'+p,200,'GET');
 assert.equal(read.unreadCount,0);
 assert.deepEqual(read.data.map(r=>r._id).sort(),[n1,n2,n7].sort());
 await db.exec('RESET ROLE');
 const unchanged=(await db.query('SELECT "_id",read,"readAt" FROM asan_app.notifications WHERE "_id"=ANY($1::text[]) ORDER BY "_id"',[[n3,n4,n5,n6]])).rows;
 assert.ok(unchanged.every(r=>r.read===false&&r.readAt===null));
 await db.query('UPDATE asan_app.parents SET "sessionVersion"=1 WHERE "_id"=$1',[p]);
 await request(all,401);
 console.log('PASS private Parent notification contract, effective two-column ACL, same-transaction session recheck, idempotency and scoped reads/writes.');
}finally{
 if(server){server.closeAllConnections();await new Promise(ok=>server.close(ok));}
 await db.close();
}
