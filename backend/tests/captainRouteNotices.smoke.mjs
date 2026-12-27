import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createInstituteRecords} from '../persistence/postgres/instituteRecords.js';
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
test('Institute route assignment and update notify only the assigned Captain',async()=>{
const db=new PGlite();
const sql=async(...a)=>{const r=await db.query(...a);return {...r,rowCount:r.affectedRows??r.rows.length};};
const pool={query:sql,connect:async()=>({query:sql,release(){}})};
const oid=n=>n.toString(16).padStart(24,'0'),originTime=Date.parse('2026-12-14T10:00:00Z');
let now=originTime;
const p1=oid(1),p2=oid(2),p3=oid(3),d1=oid(4),d2=oid(5),c1=oid(6),c2=oid(7),c3=oid(8),c4=oid(9),inst=oid(10),staff=oid(11),route=oid(12),school='Synthetic Training Institute',drv1='ASAN-T7-A',drv2='INST-T7-B',routePublic='synthetic-route-a',routeName='Training Route A';
try{
 await db.exec(await readFile(new URL('../persistence/postgres/migrations/001-operational-schema.sql',import.meta.url),'utf8'));
 for(const name of ['004-worker-runtime','005-authentication','006-finance','007-tracking-duty'])await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+name+'.sql',import.meta.url),'utf8'));
  await sql(`INSERT INTO asan_app.institutes("_id",name,code,"adminEmail","driverPrefix","managedEnrollmentEnabled",location)
    VALUES($1,$2,'TEST-I','training@example.test','INST',true,'{"lat":17.43,"lng":78.42,"address":"Fictional campus"}')`,[inst,school]);
  await sql(`INSERT INTO asan_app.institute_users("_id",name,email,password,role,"instituteName","instituteCode")
    VALUES($1,'Synthetic Staff','boards@example.test','fixture-not-a-valid-password','Institute Admin',$2,'TEST-I')`,[staff,school]);
  for(const [index,id,managed] of [[1,p1,false],[2,p2,false],[3,p3,true]])await sql(`INSERT INTO asan_app.parents
    ("_id",name,email,phone,address,"homeLocation","accountSource","instituteId","instituteName","instituteReference")
    VALUES($1,'Synthetic Parent',$2,$3,'Fictional pickup','{"type":"Point","coordinates":[78.42,17.42]}',$4,$5,$6,$7)`,
    [id,'tracking-parent-'+index+'@example.test','987655000'+index,managed?'institute':'individual',managed?inst:null,managed?school:'',managed?'P-T7-'+index:'']);
  for(const [index,id,driverId,managed] of [[4,d1,drv1,false],[5,d2,drv2,true]])await sql(`INSERT INTO asan_app.drivers
    ("_id",name,phone,email,address,"vehicleNumber","vehicleType","licenseNumber","licenseFront","licenseBack","rcFront","rcBack",insurance,"idFront","idBack",status,"driverId","accountSource","instituteId","instituteName","instituteReference","lastLocation")
    VALUES($1,'Synthetic Captain',$2,$3,'Fictional address',$4,'Auto',$5,'fixture/front','fixture/back','fixture/rc','fixture/rcback','fixture/ins','fixture/id','fixture/idback','approved',$6,$7,$8,$9,$10,'{"lat":15,"lng":75}')`,
    [id,'987655001'+index,'tracking-captain-'+index+'@example.test','TS07T0'+index,'FAKE-LICENSE-'+index,driverId,managed?'institute':'individual',managed?inst:null,managed?school:'',managed?'D-T7-'+index:'']);
  for(const [i,id,parent,driver,managed] of [[1,c1,p1,drv1,false],[2,c2,p2,drv1,false],[3,c3,p3,drv2,true],[4,c4,p3,drv2,true]])
   await sql(`INSERT INTO asan_app.children("_id",name,"parentId","driverId","accountSource","instituteId","instituteName","instituteReference",
     "assignedRouteId","assignedRouteName","pickupMode","pickupLocation","dropoffLocation","pickupTime","eveningPickup",location,"dropLocationCoords")
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'door_to_door','Fictional pickup','Fictional drop','07:30','15:30',
        '{"lat":17.42,"lng":78.42}','{"lat":17.43,"lng":78.42}')`,
    [id,'Synthetic Student '+i,parent,driver,managed?'institute':'individual',managed?inst:null,managed?school:'',managed?'C-T7-'+i:'',managed?routePublic:'',managed?routeName:'']);
 const repo=createInstituteRecords(pool);
 const instituteUser={id:staff,instituteId:inst};
 const data={'Route name':'New synthetic test route','Assigned driver ID':drv2,'Pickup mode':'door_to_door'};
 const created=await repo.save(instituteUser,'Routes',{data});
 assert.ok(created._id);
 const updated=await repo.save(instituteUser,'Routes',{data:{...data,'Route name':'Updated synthetic test route'}},{id:created.id});
 assert.ok(updated._id);
 const unchanged=await repo.save(instituteUser,'Routes',{data:{...data,'Route name':'Updated synthetic test route'}},{id:created.id});
 assert.ok(unchanged._id);
 const rows=(await sql("SELECT driver,\"notificationKey\",count(*)::int AS n FROM asan_app.notifications WHERE \"recipientType\"='driver' GROUP BY driver,\"notificationKey\"")).rows;
 assert.ok(rows.every(row=>row.driver===drv2));
 const counts=Object.fromEntries(rows.map(row=>[row.notificationKey,row.n]));
 assert.deepEqual(counts,{CAPTAIN_ROUTE_ASSIGNED:1,CAPTAIN_ROUTE_UPDATED:1});
 }finally{await db.close();}
});