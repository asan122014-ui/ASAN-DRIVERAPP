import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {captainAdminDetail} from '../persistence/postgres/adminHttp.js';
import {createAdminRecords} from '../persistence/postgres/adminRecords.js';
import {pathToFileURL} from 'node:url';
import {productionMigrationManifest} from '../runtime/postgres/manifest.js';
import {createPostgresOtp} from '../persistence/postgres/authOtp.js';
import {createPostgresAuthSessions} from '../persistence/postgres/authSessionsCore.js';
import {createPostgresDriverAuth} from '../persistence/postgres/driverAuth.js';
import {driverDocumentFields,createPostgresDriverRegistration,generateIndividualDriverId} from '../persistence/postgres/driverRegistration.js';
import {assertCaptainRegistrationAcl} from '../runtime/postgres/captainRegistrationStartup.js';
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
const db=new PGlite();
const pool={query:(...args)=>db.query(...args),connect:async()=>({query:(...args)=>db.query(...args),release(){}})};
const codeBox=new Map(),uploads=[];
const storage={
 reserve:({assetId,field})=>field==='profilePhoto'?'cld-profile://asan/profiles/'+assetId:'r2://asan/drivers/'+assetId+'.jpg',
 async upload({reference,field}){uploads.push(reference);return{reference,accepted:true,...(field==='profilePhoto'?{url:'https://res.cloudinary.com/fixture/image/upload/fictional.jpg',publicId:reference.slice(14)}:{})};},
 async remove(){throw Error('No real external storage');},
 async read(){return 'https://fixture.invalid/short-lived';}
};
try{
 await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN;');
 for(const m of await productionMigrationManifest())await db.exec(m.sql);
 await assertCaptainRegistrationAcl(pool);
 await db.exec('SET ROLE asanrides_prod_app');
 await assert.rejects(assertCaptainRegistrationAcl(pool),e=>e.code==='SQL_CAPTAIN_REGISTRATION_ACL_REQUIRED'||e.code==='42501');
 await db.exec('RESET ROLE');
 // Fixture-only baseline models the existing login permissions, not new production grants.
 await db.exec('GRANT USAGE ON SCHEMA asan_app TO asanrides_prod_app; GRANT SELECT ON asan_app.drivers, asan_app.rejecteddrivers TO asanrides_prod_app; GRANT UPDATE ("sessionVersion") ON asan_app.drivers TO asanrides_prod_app; GRANT SELECT,INSERT,UPDATE ON asan_app.auth_otp_limits,asan_app.auth_otp_challenges,asan_app.authsessions TO asanrides_prod_app;');
 await db.exec(await readFile(new URL('../runtime/postgres/captainRegistrationAcl.review.sql',import.meta.url),'utf8'));
 await db.exec('GRANT EXECUTE ON FUNCTION asan_app.geo_point(jsonb) TO asanrides_prod_app;');
 await db.exec('GRANT INSERT ("_id",collection,entity,operation,"recordId",details,"changedFields","occurredAt") ON asan_app.admin_activity_events TO asanrides_prod_app;');
 await db.exec('GRANT SELECT ("_id") ON asan_app.notifications TO asanrides_prod_app; GRANT INSERT ("_id",driver,"recipientType","notificationKey",title,message,type,priority,meta,"createdAt","updatedAt") ON asan_app.notifications TO asanrides_prod_app;');
 await db.exec('SET ROLE asanrides_prod_app');
 await assertCaptainRegistrationAcl(pool);
 const access=await db.query("SELECT has_table_privilege(current_user,'asan_app.driver_registration_attempts','DELETE,TRUNCATE') AS destructive,has_table_privilege(current_user,'asan_app.drivers','INSERT') AS broad");
 assert.equal(access.rows[0].destructive,false);assert.equal(access.rows[0].broad,false);
 const otp=createPostgresOtp(pool,{secret:Buffer.alloc(32,41),deliver:async m=>{assert.ok(m.email.endsWith('@example.invalid'));codeBox.set(m.email,m.code);return{accepted:true,id:'fixture'};}});
 const sessions=createPostgresAuthSessions(pool,{secret:Buffer.alloc(32,42)});
 const auth=createPostgresDriverAuth(pool,{otp,sessions,registrationStorage:storage});
 const body={name:'Fictional Captain',email:'captain@example.invalid',phone:'9876543210',address:'Fictional location',vehicleNumber:'TS09AB1234',vehicleType:'auto',vehicleModel:'Fixture',licenseNumber:'TS0920200012345',longitude:0,latitude:0};
 const files=()=>Object.fromEntries([...driverDocumentFields,'profilePhoto'].map(f=>[f,[{buffer:Buffer.from('fictional image only'),mimetype:'image/jpeg'}]]));
 const challenge=await auth.sendRegisterOtp(body);assert.ok(challenge.challengeId);
 const otpCode=codeBox.get(body.email);
 await assert.rejects(auth.registration.register({...body,challengeId:challenge.challengeId,otp:otpCode==='000000'?'000001':'000000'},files()));
 assert.equal(uploads.length,0);
 const result=await auth.registration.register({...body,challengeId:challenge.challengeId,otp:otpCode},files());
 assert.equal(result.status,'pending');assert.equal(uploads.length,8);
 assert.match(result.data.driverId,/^ASAN-[A-Z0-9]{6}$/);assert.match(result.data.driverId.slice(5),/[A-Z]/);assert.match(result.data.driverId.slice(5),/[0-9]/);assert.match(result.data._id,/^[a-f0-9]{24}$/);
 const row=(await db.query('SELECT status,"accountSource" FROM asan_app.drivers WHERE "_id"=$1',[result.data._id])).rows[0];
 assert.equal(row.status,'pending');assert.equal(row.accountSource,'individual');
  assert.equal((await auth.registration.readDocument(result.data._id,'licenseFront')).url,'https://fixture.invalid/short-lived');
 const raw=(await db.query('SELECT * FROM asan_app.drivers WHERE "_id"=$1',[result.data._id])).rows[0];
 await db.exec('RESET ROLE');
 const adminId='a'.repeat(24);
 await db.query('INSERT INTO asan_app.admins ("_id",email,password,role) VALUES ($1,$2,$3,$4)',[adminId,'reviewer@example.invalid','fictional-only','superadmin']);
 await db.exec('GRANT SELECT ON asan_app.active_drivers,asan_app.admins TO asanrides_prod_app; GRANT UPDATE ("sessionVersion") ON asan_app.admins TO asanrides_prod_app; GRANT UPDATE (status,"rejectionReason","approvedAt","rejectedAt","reviewedBy","updatedAt") ON asan_app.drivers TO asanrides_prod_app;');
 await db.exec('SET ROLE asanrides_prod_app');
 const repo=createAdminRecords(pool,{deliverRejection:async()=>{throw Error('no real email');}});
 const actor={_id:adminId,sessionVersion:0};
 const adminRow=await repo.byId(actor,result.data._id);
 const detail=await captainAdminDetail(adminRow,auth.registration);
 for(const field of driverDocumentFields)assert.equal(detail[field],'https://fixture.invalid/short-lived');
 await assert.rejects(repo.approve({_id:'b'.repeat(24),sessionVersion:0},result.data._id));
 // An audit write failure must roll back the review decision.
 await assert.rejects(repo.approve(actor,result.data._id),e=>e.code==='42501');
 assert.equal((await db.query('SELECT status FROM asan_app.drivers WHERE "_id"=$1',[result.data._id])).rows[0].status,'pending');
 await db.exec('RESET ROLE');
 await db.exec('GRANT INSERT ("_id","adminId","driverId",action,message,metadata,"createdAt","updatedAt") ON asan_app.adminlogs TO asanrides_prod_app;');
 await db.exec('SET ROLE asanrides_prod_app');
 assert.equal((await repo.approve(actor,result.data._id)).data.status,'approved');
 assert.equal((await repo.approve(actor,result.data._id)).message,'Driver is already approved');
 await db.exec('RESET ROLE'); assert.equal((await db.query('SELECT count(*)::int AS n FROM asan_app.notifications')).rows[0].n,1); await db.exec('SET ROLE asanrides_prod_app');
 assert.equal((await db.query('SELECT "licenseFront" FROM asan_app.drivers WHERE "_id"=$1',[result.data._id])).rows[0].licenseFront,raw.licenseFront);
 await db.exec('RESET ROLE');
 assert.equal((await db.query("SELECT count(*)::int AS n FROM asan_app.adminlogs WHERE action='DRIVER_APPROVED' AND \"driverId\"=$1",[result.data._id])).rows[0].n,1);
 await db.exec('SET ROLE asanrides_prod_app');
 assert.equal(detail.licenseFront,'https://fixture.invalid/short-lived');assert.equal(raw.licenseFront.startsWith('r2://'),true);
 assert.equal((await captainAdminDetail({...raw,accountSource:'institute'},auth.registration)).licenseFront,raw.licenseFront);
 await assert.rejects(auth.registration.readDocument('f'.repeat(24),'licenseFront'));
 await assert.rejects(auth.sendRegisterOtp(body));assert.equal(uploads.length,8);
 // Reroll on an actual PostgreSQL unique-index collision, preserving the OTP
 // consumption and all assets in the same fictional registration.
 const second={...body,email:'second@example.invalid',phone:'9876543211',vehicleNumber:'TS09AB1235',licenseNumber:'TS0920200012346'};
 const secondChallenge=await auth.sendRegisterOtp(second);
 const nextId=result.data.driverId==='ASAN-A1B2C3'?'ASAN-Z9Y8X7':'ASAN-A1B2C3';
 const candidates=[result.data.driverId,nextId];let calls=0;
 const retry=createPostgresDriverRegistration(pool,{otp,sessions,storage,idCandidate:()=>candidates[calls++]});
 const secondResult=await retry.register({...second,challengeId:secondChallenge.challengeId,otp:codeBox.get(second.email)},files());
 assert.equal(secondResult.data.driverId,nextId);assert.equal(calls,2);assert.equal(uploads.length,16);
 assert.notEqual(secondResult.data._id,result.data._id);
 for(let i=0;i<1000;i++){const value=generateIndividualDriverId();assert.match(value,/^ASAN-[A-Z0-9]{6}$/);assert.match(value.slice(5),/[A-Z]/);assert.match(value.slice(5),/[0-9]/);}
 console.log('PASS fictional SQL OTP-first registration, eight private/profile assets, pending account, protected Admin document lookup, atomic approval, duplicate approval, six-character ID and actual index-collision retry, fail-closed ACL');
}finally{await db.close();}
