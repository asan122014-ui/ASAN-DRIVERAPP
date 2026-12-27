import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {mountCaptainScreenReads,assertCaptainScreenAcl} from '../persistence/postgres/captainScreenReads.js';
import {mountParentNotificationActions} from '../persistence/postgres/parentNotificationActions.js';
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);

test('Captain screen records are real, tenant scoped; old notification actions never touch parent data',async()=>{
 const db=new PGlite(), cap='ab'.repeat(12), tenant='bc'.repeat(12), peer='cd'.repeat(12), school='de'.repeat(12), id='ASAN-ABC123';
 await db.exec('CREATE SCHEMA asan_app; CREATE TABLE asan_app.children("_id" text,"driverId" text,"accountSource" text,"instituteId" text,"isActive" boolean,"deletedAt" timestamp,name text,grade text,school text,"pickupLocation" text,"dropoffLocation" text,"pickupTime" text,"eveningPickup" text,status text,"parentId" text); CREATE TABLE asan_app.notifications("_id" text,driver text,parent text,child text,"recipientType" text,title text,message text,type text,priority text,read boolean,"readAt" timestamptz,"createdAt" timestamptz,"notificationKey" text,meta jsonb); CREATE TABLE asan_app.trips("driverId" text,child text,parent text,"createdAt" timestamptz);');
 await db.exec('CREATE ROLE captain_screen_fixture; GRANT USAGE ON SCHEMA asan_app TO captain_screen_fixture;');
 await db.exec('SET ROLE captain_screen_fixture;');
 await assert.rejects(assertCaptainScreenAcl(db),{code:'SQL_CAPTAIN_SCREEN_ACL_REQUIRED'});
 await db.exec('RESET ROLE; GRANT SELECT ON asan_app.children,asan_app.trips,asan_app.notifications TO captain_screen_fixture; SET ROLE captain_screen_fixture;');
 await assertCaptainScreenAcl(db);
 await assert.rejects(assertCaptainScreenAcl(db,{notificationWrites:true}),{code:'SQL_CAPTAIN_SCREEN_ACL_REQUIRED'});
 await db.exec('RESET ROLE; GRANT UPDATE (read,"readAt") ON asan_app.notifications TO captain_screen_fixture; SET ROLE captain_screen_fixture;');
 await assertCaptainScreenAcl(db,{notificationWrites:true});
 await db.exec('RESET ROLE;');
 const ids=['aa','bb','cc','ee','ff'].map(x=>x.repeat(12)), notes=['11','22','33','44','55','66'].map(x=>x.repeat(12));
 for(const [i,source,t,active,name] of [[0,'institute',tenant,true,'in own roster'],[1,'institute',school,true,'different tenant'],[2,'individual',null,true,'different source'],[3,'institute',tenant,false,'inactive'],[4,'institute',tenant,true,'other driver']])
  await db.query('INSERT INTO asan_app.children("_id","driverId","accountSource","instituteId","isActive",name,"parentId") VALUES ($1,$2,$3,$4,$5,$6,$7)',[ids[i],i===4?'ASAN-XYZ123':id,source,t,active,name,peer]);
 for(const [i,owner,parent,child,type] of [[0,id,null,ids[0],'driver'],[1,id,null,ids[1],'driver'],[2,'ASAN-XYZ123',null,null,'driver'],[3,null,peer,ids[0],'parent'],[4,id,null,null,'driver'],[5,id,peer,ids[0],'parent']])
  await db.query('INSERT INTO asan_app.notifications("_id",driver,parent,child,"recipientType",title,read,"createdAt") VALUES ($1,$2,$3,$4,$5,$1,false,now())',[notes[i],owner,parent,child,type]);
 await db.query('INSERT INTO asan_app.trips VALUES ($1,$2,$3,now()),($1,$4,$3,now())',[id,ids[0],peer,ids[1]]);
 const secret='fictional-test-key',sign=(tokenType)=>jwt.sign({tokenType},secret), driver=sign('driver'),parent=sign('parent');
 const auth={async authenticate(token){const result=jwt.verify(token,secret);if(result.tokenType!=='driver')throw Object.assign(new Error('Wrong role'),{status:401});return {row:{_id:cap,driverId:id,isActive:true,accountSource:'institute',instituteId:tenant,name:'Captain',status:'approved',licenseFront:'never return',homeLocation:{coordinates:[78.4,17.3]},profilePhoto:'https://res.cloudinary.com/example/image/upload/v1/synthetic-face.png',email:'captain@example.invalid'}};}};
 const pool={connect:async()=>({query:async(sql,args)=>{const r=await db.query(sql,args);return {...r,rowCount:r.affectedRows??r.rows.length};},release(){}})};
 const app=express();
 mountCaptainScreenReads(app,pool,{driverAuth:auth,notificationWrites:true});
 mountParentNotificationActions(app,pool,{sessions:{async verifyAccess(token){if(jwt.verify(token,secret).tokenType!=='parent')throw Object.assign(new Error('Wrong role'),{status:401});return {id:peer,accountSource:'institute',instituteId:tenant};}}});
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 async function request(path,token=driver,method='GET'){
  const res=await fetch('http://127.0.0.1:'+server.address().port+path,{method,headers:token?{Authorization:'Bearer '+token}:{}});
  return [res.status,await res.json()];
 }
 try{
  assert.equal((await request('/api/children/driver/'+id,''))[0],401);
  assert.equal((await request('/api/children/driver/ASAN-XYZ123'))[0],403);
  const [rosterCode,roster]=await request('/api/children/driver/'+id);
  assert.equal(rosterCode,200);assert.deepEqual(roster.data.map(r=>r.name),['in own roster']);
  assert.equal((await request('/api/driver/profile/ASAN-XYZ123'))[0],403);
  const [profileCode,profile]=await request('/api/driver/profile/'+id);
  assert.equal(profileCode,200);assert.equal(profile.data.todayTrips,1);assert.equal(profile.data.email,'captain@example.invalid');
  assert.ok(!('licenseFront' in profile.data));assert.equal(profile.data.profilePhoto,'https://res.cloudinary.com/example/image/upload/v1/synthetic-face.png');assert.equal(profile.data.latitude,17.3);assert.equal(profile.data.longitude,78.4);
  const [,feed]=await request('/api/notifications');
  assert.ok(feed.data.every(n=>Object.hasOwn(n,"notificationKey")));
  assert.equal(feed.unreadCount,2);assert.deepEqual(feed.data.map(n=>n._id).sort(),[notes[0],notes[4]]);
  assert.equal((await request('/api/notifications?countOnly=true'))[1].unreadCount,2);
  for(const n of [notes[1],notes[2],notes[3]])assert.equal((await request('/api/notifications/'+n+'/read',driver,'PUT'))[0],404);
  const [,first]=await request('/api/notifications/'+notes[0]+'/read',driver,'PUT');
  const [,again]=await request('/api/notifications/'+notes[0]+'/read',driver,'PUT');
  assert.equal(first.data.read,true);assert.equal(first.data.readAt,again.data.readAt);
  assert.equal((await request('/api/notifications/read-all?driverId=ASAN-XYZ123',driver,'PUT'))[0],403);
  assert.equal((await request('/api/notifications/read-all?driverId='+id,driver,'PUT'))[1].modifiedCount,1);
  assert.equal((await request('/api/notifications?countOnly=true'))[1].unreadCount,0);
  assert.equal((await request('/api/notifications/'+notes[3]+'/read',parent,'PUT'))[0],200);
  assert.deepEqual((await db.query('SELECT "_id" FROM asan_app.notifications WHERE read IS TRUE ORDER BY "_id"')).rows.map(x=>x._id),[notes[0],notes[3],notes[4]]);
 }finally{await new Promise(r=>{server.close(r);server.closeAllConnections();});await db.close();}
});
