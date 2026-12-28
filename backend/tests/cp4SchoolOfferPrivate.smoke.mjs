import {assertSchoolOfferReleaseAcl,isSchoolOfferReleasePath,mountSchoolOfferRelease,schoolOfferReleaseMode,SCHOOL_OFFER_RELEASE_PATH} from '../runtime/postgres/schoolOfferRelease.js';
import test from 'node:test';
import {createDriverWorkspace} from '../persistence/postgres/driverWorkspace.js';
import express from 'express';
import {once} from 'node:events';
import {createStagedSchoolAdminClient} from './fixtures/cp4SchoolAdminClient.mjs';
import {createStagedSchoolOfferClient} from './fixtures/cp4SchoolCaptainClient.mjs';
import {createSchoolOfferHttp,SCHOOL_OFFER_PATH} from '../persistence/postgres/schoolOfferHttp.js';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {pathToFileURL} from 'node:url';
if(!process.env.ASAN_REHEARSAL_PGLITE)throw Error('Select the local in-memory PGlite fixture');
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
import {saveEntity} from '../persistence/postgres/entities.js';
import {createPostgresAuthSessions} from '../persistence/postgres/authSessionsCore.js';
import {createPostgresDriverAuth} from '../persistence/postgres/driverAuth.js';
import {quoteForDistance} from '../services/bookingPricing.js';
import {createSchoolOfferList} from '../persistence/postgres/schoolOfferList.js';
import {createBookingCheckout} from '../persistence/postgres/bookingCheckout.js';
import {createSchoolOfferAcceptance,createSchoolOfferDispatch,createSchoolOfferTerminal,createSchoolNomineeRead} from '../persistence/postgres/schoolOfferAcceptance.js';
const id=()=>randomBytes(12).toString('hex');
test('explicit isolated opt-in is mandatory',()=>assert.throws(()=>createSchoolOfferAcceptance({connect(){}},{driverAuth:{authenticate(){}}})));
test('signed SQL driver acceptance, all holds and notice rollback on embedded PostgreSQL',async t=>{
 const db=new PGlite();try{
  for(const path of ['../persistence/postgres/migrations/001-operational-schema.sql','../persistence/postgres/migrations/004-worker-runtime.sql','../persistence/postgres/migrations/005-authentication.sql','../persistence/postgres/migrations/006-finance.sql','../runtime/postgres/schoolOfferProvenance.review.sql'])await db.exec(await readFile(new URL(path,import.meta.url),'utf8'));
  let failNotice=false;
  const query=(sql,args)=>{if(failNotice&&sql.startsWith('INSERT INTO asan_app.notifications'))throw Error('Synthetic notice failure');return db.query(sql,args);};
  const pool={query,connect:async()=>({query,release(){}})};
  const adminId=id(),parentId=id(),driverRow=id(),otherRow=id(),childId=id(),bookingId=id(),requestId=id(),driverRef='ASAN-TEST',otherRef='ASAN-OTHER';
  await saveEntity(pool,'parents',{_id:parentId,name:'Synthetic Parent',email:'parent@example.invalid',phone:'+919876540001',address:'Synthetic'});
  for(const [i,row,ref] of [[2,driverRow,driverRef],[3,otherRow,otherRef]])await saveEntity(pool,'drivers',{_id:row,name:'Synthetic Driver',email:'driver'+i+'@example.invalid',phone:'987654000'+i,address:'Synthetic',driverId:ref,vehicleNumber:'TS00AA000'+i,vehicleType:'auto',licenseNumber:'synthetic',licenseFront:'synthetic',licenseBack:'synthetic',rcFront:'synthetic',rcBack:'synthetic',insurance:'synthetic',idFront:'synthetic',idBack:'synthetic',status:'approved'});
  await saveEntity(pool,'children',{_id:childId,parentId,name:'Synthetic Student',age:12,school:'Synthetic School'});
  await query(`INSERT INTO asan_app.admins("_id",email,password,role) VALUES ($1,'reviewer@example.invalid','unused dummy hash','reviewer')`,[adminId]);
  const child=JSON.stringify({name:"Synthetic Student",age:12,school:"Synthetic School"}), route=JSON.stringify({pickup:"Synthetic",dropoff:"Synthetic School",distanceKm:1}), quote=JSON.stringify({...quoteForDistance(1,"AUTO",1,26),expiresAt:new Date(Date.now()+600000).toISOString()});
  await query("BEGIN");
  const insertBooking=()=>query(`INSERT INTO asan_app.bookings("_id","parentId","childId","driverRequestId","driverChoice",status,child,route,quote) VALUES($1,$2,$3,$4,'new','driver_searching',$5::jsonb,$6::jsonb,$7::jsonb)`,[bookingId,parentId,childId,requestId,child,route,quote]);
  await insertBooking();
  await query(`INSERT INTO asan_app.driverrequests("_id","parentId","childId","bookingId","requestType","matchingStatus","offeredDriverIds","currentOfferDriverIds","offerExpiresAt") VALUES ($1,$2,$3,$4,'new_driver','Offered',$5::jsonb,$5::jsonb,$6)`,[requestId,parentId,childId,bookingId,JSON.stringify([driverRef]),new Date(Date.now()+600000)]);
  await query("COMMIT");
  const sessions=createPostgresAuthSessions(pool,{secret:Buffer.alloc(32,72)}), driverAuth=createPostgresDriverAuth(pool,{sessions,otp:{issue(){},consume(){}}});
  const parent=(await sessions.issueSession({kind:'parent',accountId:parentId})).token,driver=(await sessions.issueSession({kind:'driver',accountId:driverRow})).token,other=(await sessions.issueSession({kind:'driver',accountId:otherRow})).token;
  const admin=(await sessions.issueAccess({kind:'admin',accountId:adminId})).token;
  await t.test('production-intended dispatch requires current Super Admin by signed session',async()=>{
   const strict=createSchoolOfferDispatch(pool,{testOnly:true,sessions,requireSuperAdminDispatch:true});
   await assert.rejects(strict.issue(admin,{requestId,driverRef}),{status:403,code:'SCHOOL_OFFER_ADMIN_REQUIRED'});
  });
  const accept=createSchoolOfferAcceptance(pool,{testOnly:true,driverAuth}).accept;
  const held=()=>assert.rejects(accept(driver,requestId),{status:409});
  const list=createSchoolOfferList(pool,{testOnly:true,driverAuth}).list;

  await t.test('isolated Captain workspace uses signed scopes and real SQL counts',async()=>{
   assert.throws(()=>createDriverWorkspace(pool,{driverAuth,sessions}));
   const bridge=createDriverWorkspace(pool,{testOnly:true,driverAuth,sessions});
   const app=express();app.use('/api/driver',bridge.driverRouter);app.use('/api/driver-request',bridge.requestRouter);
   const server=app.listen(0,'127.0.0.1');await once(server,'listening');
   const get=async(path,key)=>{const r=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{headers:key?{Authorization:'Bearer '+key}:{}});return{status:r.status,body:await r.json()};};
   try{
    assert.equal((await get('/api/driver/dashboard/'+driverRef)).status,401);
    assert.equal((await get('/api/driver/dashboard/'+driverRef,parent)).status,401);
    assert.equal((await get('/api/driver/dashboard/'+otherRef,driver)).status,403);
    const r=await get('/api/driver/dashboard/'+driverRef,driver);assert.equal(r.status,200);
    assert.equal(r.body.data.totalTrips,0);assert.equal(r.body.data.todayTrips,0);assert.equal(r.body.data.studentsAssigned,0);assert.equal(r.body.data.liveDutyVerified,false);
    assert.deepEqual((await get('/api/driver-request/offers',driver)).body.data,[]);
    assert.equal((await get('/api/driver-request/offers',parent)).status,401);
   }finally{await new Promise(r=>{server.close(r);server.closeAllConnections();});}
  });
  let issued;
  await t.test('no provenance means no acceptance; reviewer issue creates bound audit and one finite offer',async()=>{
   const issue=createSchoolOfferDispatch(pool,{testOnly:true,sessions}).issue;
   await held(); // Manufactured legacy-shaped Offered row isn't provenance.
   assert.deepEqual(await list(driver),[]);
   await assert.rejects(issue(admin,{requestId,driverId:driverRow}),{status:409});
   await query(`UPDATE asan_app.driverrequests SET "matchingStatus"='Searching',"offerExpiresAt"=NULL,"currentOfferDriverIds"='[]',"offeredDriverIds"='[]' WHERE "_id"=$1`,[requestId]);
   await assert.rejects(issue(driver,{requestId,driverId:driverRow}),{status:401});
   await query("UPDATE asan_app.drivers SET \"vehicleType\"='van' WHERE \"_id\"=$1",[otherRow]);
   await assert.rejects(issue(admin,{requestId,driverId:otherRow}),{status:409});
   await query(`UPDATE asan_app.bookings SET "childIds"=$2::jsonb WHERE "_id"=$1`,[bookingId,JSON.stringify([childId])]);
   issued=await issue(admin,{requestId,driverId:driverRow});
   const {rows:[proof]}=await query('SELECT * FROM asan_app.school_offer_issuance');
   assert.deepEqual([proof.request_id,proof.booking_id,proof.parent_id,proof.issuer_id,proof.driver_id],[requestId,bookingId,parentId,adminId,driverRow]);
   assert.equal(+proof.expires_at-+proof.issued_at,900000);
   assert.equal(issued.expiresAt,proof.expires_at.toISOString());
   await assert.rejects(issue(admin,{requestId,driverId:driverRow}),{status:409});
  });
  await t.test('only the nominee receives the redacted current SQL offer; repeated reads never mutate it',async()=>{
   await assert.rejects(list(parent),{status:401});
   assert.deepEqual(await list(other),[]);
   const before=(await query('SELECT to_jsonb(r) AS row FROM asan_app.driverrequests r')).rows;
   const expected=[{requestId,bookingId,generation:1,expiresAt:issued.expiresAt,rideType:'school'}];
   const detailed=await createSchoolOfferList(pool,{testOnly:true,driverAuth,includeDetails:true}).list(driver);
   assert.equal(detailed[0].child.name,'Synthetic Student');assert.equal(detailed[0].route.pickup,'Synthetic');assert.equal(detailed[0].monthlyRouteAmount,JSON.parse(quote).distanceCharge);
   assert.ok(!JSON.stringify(detailed).includes(parentId));
   assert.deepEqual(await list(driver),expected);
   assert.deepEqual(await list(driver),expected);
   assert.deepEqual((await query('SELECT to_jsonb(r) AS row FROM asan_app.driverrequests r')).rows,before);
   assert.equal((await query('SELECT count(*)::int n FROM asan_app.notifications')).rows[0].n,0);
   assert.equal((await query('SELECT accepted_at FROM asan_app.school_offer_issuance')).rows[0].accepted_at,null);
   assert.deepEqual(await createSchoolOfferList(pool,{testOnly:true,driverAuth,clock:()=>new Date(issued.expiresAt)}).list(driver),[]);
  });
  await t.test('wrong role and wrong driver held',async()=>{await assert.rejects(accept(parent,requestId),{status:401});await assert.rejects(accept(other,requestId),{status:409});});
  await t.test('blocked driver and expired offer held',async()=>{
   await query('UPDATE asan_app.drivers SET status=\'pending\' WHERE "_id"=$1',[driverRow]);await held();
   await query('UPDATE asan_app.drivers SET status=\'approved\' WHERE "_id"=$1',[driverRow]);
   await query('UPDATE asan_app.driverrequests SET "offerExpiresAt"=$2 WHERE "_id"=$1',[requestId,new Date(Date.now()-1000)]);await held();
   await query('UPDATE asan_app.driverrequests SET "offerExpiresAt"=$2 WHERE "_id"=$1',[requestId,new Date(issued.expiresAt)]);
  });
  await t.test('deleted, duplicate, and reassigned children cannot advance',async()=>{
   await query('UPDATE asan_app.children SET "isActive"=false WHERE "_id"=$1',[childId]);await held();
   await query('UPDATE asan_app.children SET "isActive"=true WHERE "_id"=$1',[childId]);
   await query('UPDATE asan_app.bookings SET "childIds"=$2::jsonb WHERE "_id"=$1',[bookingId,JSON.stringify([childId,childId])]);await held();
   await query('UPDATE asan_app.bookings SET "childIds"=$2::jsonb WHERE "_id"=$1',[bookingId,JSON.stringify([childId])]);
   await query('UPDATE asan_app.children SET "driverId"=$2 WHERE "_id"=$1',[childId,otherRef]);await held();
   await query('UPDATE asan_app.children SET "driverId"=NULL WHERE "_id"=$1',[childId]);
  });
  await t.test('booking scope drift invalidates the SQL issuance',async()=>{
   await query(`UPDATE asan_app.bookings SET route=jsonb_set(route,'{pickup}','"different pickup"') WHERE "_id"=$1`,[bookingId]);
   await held();
   assert.deepEqual(await list(driver),[]);
   await query(`UPDATE asan_app.bookings SET route=$2::jsonb WHERE "_id"=$1`,[bookingId,route]);
  });
  await t.test('cancelled booking never resurrects',async()=>{
   await query("UPDATE asan_app.bookings SET status='cancelled' WHERE \"_id\"=$1",[bookingId]);await held();
   assert.equal((await query('SELECT status FROM asan_app.bookings')).rows[0].status,'cancelled');
   await query("UPDATE asan_app.bookings SET status='driver_searching' WHERE \"_id\"=$1",[bookingId]);
  });
  await t.test('notification failure rolls both acceptance mutations back',async()=>{
   failNotice=true;await assert.rejects(accept(driver,requestId),/Synthetic notice failure/);failNotice=false;
   assert.equal((await query('SELECT status FROM asan_app.bookings')).rows[0].status,'driver_searching');
   assert.equal((await query('SELECT status FROM asan_app.driverrequests')).rows[0].status,'Pending');
   assert.equal((await query('SELECT accepted_at FROM asan_app.school_offer_issuance')).rows[0].accepted_at,null);
  });
  await t.test('one accepted booking and notice; retry cannot duplicate; no payment or child-link writes',async()=>{
   assert.deepEqual(await accept(driver,requestId),{requestId,bookingId,status:'awaiting_payment'});
   await held();
   assert.deepEqual(await list(driver),[]);
   assert.deepEqual((await query('SELECT status,"assignedDriverId" FROM asan_app.bookings')).rows[0],{status:'awaiting_payment',assignedDriverId:driverRef});
   assert.equal((await query('SELECT status FROM asan_app.driverrequests')).rows[0].status,'Assigned');
   assert.ok((await query('SELECT accepted_at FROM asan_app.school_offer_issuance')).rows[0].accepted_at);
   assert.equal((await query('SELECT "activeBookingId" FROM asan_app.children')).rows[0].activeBookingId,null);
   for(const [table,n] of [['notifications',1],['bookingpayments',0],['booking_checkout_intents',0],['driverpayouts',0]])assert.equal((await query('SELECT count(*)::int n FROM asan_app.'+table)).rows[0].n,n);
  });
  await t.test('existing checkout consumes the acceptance using an explicitly mocked Test Mode gateway',async()=>{
   let calls=0;
   const gateway={createOrder:async input=>{calls++;return {verified:true,environment:'sandbox',order:{id:'order_MockAccepted',amount:input.amount,currency:input.currency,receipt:input.receipt,status:'created'}};},inspectOrder(){throw Error('No actual provider');},verifyCheckoutSignature(){return false;}};
   const checkout=createBookingCheckout(pool,{sessions,gateway,keyId:'rzp_test_fixture',environment:'sandbox'});
   await checkout.order(parent,bookingId);
   assert.equal(calls,1);
   assert.equal((await query('SELECT state FROM asan_app.booking_checkout_intents')).rows[0].state,'order_known');
   assert.equal((await query('SELECT status FROM asan_app.bookings')).rows[0].status,'awaiting_payment');
  });
  let time=Date.now();
  const clock=()=>new Date(time);
  const issuer=createSchoolOfferDispatch(pool,{testOnly:true,sessions,clock});
  const terminal=createSchoolOfferTerminal(pool,{testOnly:true,driverAuth,clock});
  const makeOffer=async({issue=true}={})=>{
   const bid=id(),rid=id();
   await query('BEGIN');
   await query(`INSERT INTO asan_app.bookings("_id","parentId","childId","driverRequestId","driverChoice",status,child,route,quote) VALUES($1,$2,$3,$4,'new','driver_searching',$5::jsonb,$6::jsonb,$7::jsonb)`,[bid,parentId,childId,rid,child,route,quote]);
   await query(`INSERT INTO asan_app.driverrequests("_id","parentId","childId","bookingId","requestType","matchingStatus") VALUES($1,$2,$3,$4,'new_driver','Searching')`,[rid,parentId,childId,bid]);
   await query('COMMIT');
   return {...(issue?await issuer.issue(admin,{requestId:rid,driverId:driverRow}):{}),bid,rid};
  };
  await t.test('only the signed nominee may decline; receipt is idempotent and prevents acceptance or redispatch',async()=>{
   const {bid,rid}=await makeOffer();
   await assert.rejects(terminal.decline(parent,rid),{status:401});
   await assert.rejects(terminal.decline(other,rid),{status:409});
   assert.deepEqual(await terminal.decline(driver,rid),{requestId:rid,disposition:'declined',changed:true});
   assert.deepEqual(await terminal.decline(driver,rid),{requestId:rid,disposition:'declined',changed:false});
   await assert.rejects(accept(driver,rid),{status:409});
   await assert.rejects(issuer.issue(admin,{requestId:rid,driverId:driverRow}),{status:409});
   assert.equal((await query('SELECT status FROM asan_app.bookings WHERE "_id"=$1',[bid])).rows[0].status,'driver_searching');
   assert.equal((await query('SELECT "matchingStatus" FROM asan_app.driverrequests WHERE "_id"=$1',[rid])).rows[0].matchingStatus,'Exhausted');
   assert.ok((await query('SELECT accepted_at FROM asan_app.school_offer_issuance WHERE request_id=$1',[rid])).rows[0].accepted_at===null);
  });
  await t.test('bounded expiry closes on exact boundary, excludes accepted/cancelled, is replay-safe',async()=>{
   const {bid,rid,expiresAt}=await makeOffer(), cancelled=await makeOffer();
   await query(`UPDATE asan_app.bookings SET status='cancelled' WHERE "_id"=$1`,[cancelled.bid]);
   time=+new Date(expiresAt)-1;
   await assert.rejects(terminal.expireBatch({limit:21}),TypeError);
   assert.deepEqual(await terminal.expireBatch({limit:1}),[]);
   time+=1;
   await assert.rejects(terminal.decline(driver,rid),{status:409});
   assert.deepEqual(await terminal.expireBatch({limit:1}),[{requestId:rid,disposition:'expired',changed:true}]);
   assert.deepEqual(await terminal.expireBatch(),[]);
   assert.deepEqual(await list(driver),[]);
   assert.equal((await query('SELECT status FROM asan_app.bookings WHERE "_id"=$1',[bid])).rows[0].status,'driver_searching');
   assert.equal((await query('SELECT status FROM asan_app.bookings WHERE "_id"=$1',[cancelled.bid])).rows[0].status,'cancelled');
   assert.equal((await query('SELECT count(*)::int n FROM asan_app.school_offer_terminal')).rows[0].n,2);
   assert.equal((await query('SELECT count(*)::int n FROM asan_app.notifications')).rows[0].n,1);
   assert.equal((await query('SELECT count(*)::int n FROM asan_app.bookingpayments')).rows[0].n,1);
  });
  await t.test('redispatch binds exact prior terminal generation; stale accept/decline/expiry cannot touch new offer',async()=>{
   const {bid,rid,expiresAt}=await makeOffer();
   await query(`UPDATE asan_app.drivers SET "vehicleType"='auto' WHERE "_id"=$1`,[otherRow]);
   await assert.rejects(issuer.issue(admin,{requestId:rid,driverId:otherRow,previousGeneration:1}),{status:409});
   await terminal.decline(driver,rid,1);
   time+=60000;
   await assert.rejects(issuer.issue(admin,{requestId:rid,driverId:otherRow}),{status:409});
   await assert.rejects(issuer.issue(admin,{requestId:rid,driverId:driverRow,previousGeneration:1}),{status:409});
   // Even terminal-backed reissue cannot proceed if the bound route has changed.
   await query(`UPDATE asan_app.bookings SET route=jsonb_set(route,'{pickup}','"changed"') WHERE "_id"=$1`,[bid]);
   await assert.rejects(issuer.issue(admin,{requestId:rid,driverId:otherRow,previousGeneration:1}),{status:409});
   await query(`UPDATE asan_app.bookings SET route=$2::jsonb WHERE "_id"=$1`,[bid,route]);
   const second=await issuer.issue(admin,{requestId:rid,driverId:otherRow,previousGeneration:1});
   assert.equal(second.generation,2);
   await assert.rejects(issuer.issue(admin,{requestId:rid,driverId:otherRow,previousGeneration:1}),{status:409});
   await assert.rejects(accept(other,rid),{status:409});
   await assert.rejects(terminal.decline(other,rid),{status:409});
   assert.equal((await terminal.decline(driver,rid,1)).changed,false);
   await assert.rejects(accept(driver,rid,2),{status:409});
   time=+new Date(expiresAt);
   assert.deepEqual(await terminal.expireBatch(),[]);
   assert.deepEqual(await createSchoolOfferList(pool,{testOnly:true,driverAuth,clock}).list(other),[{requestId:rid,bookingId:bid,generation:2,expiresAt:second.expiresAt,rideType:'school'}]);
   const secondAcceptance=createSchoolOfferAcceptance(pool,{testOnly:true,driverAuth,clock}).accept;
   assert.equal((await secondAcceptance(other,rid,2)).status,'awaiting_payment');
   const rows=(await query(`SELECT o.generation,o.driver_id,o.issuer_id,o.accepted_at,t.disposition FROM asan_app.school_offer_issuance o LEFT JOIN asan_app.school_offer_terminal t ON t.request_id=o.request_id AND t.generation=o.generation WHERE o.request_id=$1 ORDER BY o.generation`,[rid])).rows;
   assert.deepEqual(rows.map(r=>[r.generation,r.driver_id,r.issuer_id,Boolean(r.accepted_at),r.disposition]),[[1,driverRow,adminId,false,'declined'],[2,otherRow,adminId,true,null]]);
  });
  await t.test('explicit loopback HTTP candidate enforces signed scope and generation, no payment write',async()=>{
   assert.throws(()=>createSchoolOfferHttp(pool,{sessions,driverAuth}),TypeError);
   const app=express();app.disable('x-powered-by');
   const server=app.listen(0,'127.0.0.1');await once(server,'listening');
   const origin='http://127.0.0.1:'+server.address().port;
   try{
    assert.equal((await fetch(origin+SCHOOL_OFFER_PATH+'/offers')).status,404);
    app.use(SCHOOL_OFFER_PATH,createSchoolOfferHttp(pool,{testOnly:true,sessions,driverAuth,clock}));
    const {rid,bid}=await makeOffer({issue:false});
    const get=(path,auth)=>fetch(origin+SCHOOL_OFFER_PATH+path,{headers:auth?{Authorization:'Bearer '+auth}:{}});
    const put=(op,auth,body,type='application/json')=>fetch(origin+SCHOOL_OFFER_PATH+'/'+rid+'/'+op,{
     method:'PUT',headers:{Authorization:'Bearer '+auth,'Content-Type':type},body:typeof body==='string'?body:JSON.stringify(body)
    });
    assert.equal((await get('/offers')).status,401);
    assert.equal((await get('/offers?parentId=forged',driver)).status,400);
    assert.equal((await put('dispatch',driver,{driverId:driverRef})).status,401);
    assert.equal((await get('/'+rid+'/eligible-drivers',driver)).status,401);
    let r=await get('/'+rid+'/eligible-drivers',admin);assert.equal(r.status,200);
    assert.deepEqual((await r.json()).data,{requestId:rid,bookingId:bid,previousGeneration:null,drivers:[{driverId:otherRef},{driverId:driverRef}],hasMore:false});
    assert.equal((await put('dispatch',admin,{driverId:driverRow})).status,400);
    r=await put('dispatch',admin,{driverId:driverRef});assert.equal(r.status,200);
    assert.equal((await r.json()).data.generation,1);
    assert.equal((await put('accept',driver,{})).status,400);
    assert.equal((await put('accept',driver,{generation:1,parentId:'forged'})).status,400);
    assert.equal((await put('accept',driver,'{"generation":')).status,400);
    assert.equal((await put('accept',driver,{generation:'1'})).status,400);
    assert.equal((await put('accept',driver,{generation:1},'text/plain')).status,415);
    assert.equal((await put('accept',driver,JSON.stringify({generation:1})+' '.repeat(1100))).status,413);
    const offer=(await (await get('/offers',driver)).json()).data.find(o=>o.requestId===rid);
    assert.deepEqual(Object.keys(offer).sort(),['bookingId','expiresAt','generation','requestId','rideType']);
    assert.equal((await (await get('/offers',other)).json()).data.some(o=>o.requestId===rid),false);
    r=await put('decline',driver,{generation:1});assert.equal(r.status,200);
    assert.equal((await r.json()).data.changed,true);
    r=await get('/'+rid+'/eligible-drivers',admin);assert.equal(r.status,200);
    assert.deepEqual((await r.json()).data,{requestId:rid,bookingId:bid,previousGeneration:1,drivers:[{driverId:otherRef}],hasMore:false});
    assert.equal((await put('dispatch',admin,{driverId:otherRef})).status,409);
    r=await put('dispatch',admin,{driverId:otherRef,previousGeneration:1});assert.equal(r.status,200);
    assert.equal((await r.json()).data.generation,2);
    for(const attempt of [()=>put('accept',other,{generation:1}),()=>put('decline',other,{generation:1}),()=>put('accept',driver,{generation:2})]){
     r=await attempt();assert.equal(r.status,409);assert.deepEqual(await r.json(),{success:false,code:'SCHOOL_OFFER_NOT_AVAILABLE'});
    }
    r=await put('accept',other,{generation:2});assert.equal(r.status,200);
    assert.deepEqual((await r.json()).data,{requestId:rid,bookingId:bid,status:'awaiting_payment',generation:2});
    assert.equal((await put('accept',other,{generation:2})).status,409);
    for(const [table,key] of [['bookingpayments','"bookingId"'],['booking_checkout_intents','booking_id']])assert.equal((await query('SELECT count(*)::int n FROM asan_app.'+table+' WHERE '+key+'=$1',[bid])).rows[0].n,0);
   }finally{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}
  });
  await t.test('signed reviewer nominee read rejects incompatible request scope and bounds a redacted nonmutating result',async()=>{
   const {rid,bid}=await makeOffer({issue:false});
   const read=createSchoolNomineeRead(pool,{testOnly:true,sessions}).list;
   await assert.rejects(read(parent,rid),{status:401});
   await assert.rejects(read(admin,id()),{status:409});
   const foreign=id();
   await saveEntity(pool,'parents',{_id:foreign,name:'Synthetic Other Parent',email:'other-parent@example.invalid',phone:'+919876540011',address:'Synthetic'});
   await query('UPDATE asan_app.driverrequests SET "parentId"=$2 WHERE "_id"=$1',[rid,foreign]);
   await assert.rejects(read(admin,rid),{status:409});
   await query('UPDATE asan_app.driverrequests SET "parentId"=$2 WHERE "_id"=$1',[rid,parentId]);
   await query(`UPDATE asan_app.driverrequests SET "matchingStatus"='Exhausted' WHERE "_id"=$1`,[rid]);
   await assert.rejects(read(admin,rid),{status:409}); // Terminal label without proof.
   await query(`UPDATE asan_app.driverrequests SET "matchingStatus"='Searching' WHERE "_id"=$1`,[rid]);
   await query(`UPDATE asan_app.drivers SET "vehicleType"='van' WHERE "_id"=$1`,[otherRow]);
   let listing=await read(admin,rid);
   assert.deepEqual(listing.drivers,[{driverId:driverRef}]);
   for(let n=0;n<21;n++){
    const suffix=String(n).padStart(2,'0');
    await saveEntity(pool,'drivers',{_id:id(),name:'Synthetic Nominee',email:'nominee'+suffix+'@example.invalid',phone:'98888888'+suffix,address:'Synthetic',driverId:'ASAN-FIXTURE'+suffix,vehicleNumber:'TS00AA01'+suffix,vehicleType:'auto',licenseNumber:'synthetic',licenseFront:'synthetic',licenseBack:'synthetic',rcFront:'synthetic',rcBack:'synthetic',insurance:'synthetic',idFront:'synthetic',idBack:'synthetic',status:'approved'});
   }
   const snapshot=async()=>JSON.stringify((await query(`SELECT to_jsonb(b) AS b,to_jsonb(r) AS r FROM asan_app.bookings b JOIN asan_app.driverrequests r ON r."bookingId"=b."_id" WHERE b."_id"=$1`,[bid])).rows);
   const before=await snapshot();
   listing=await read(admin,rid);
   assert.equal(listing.drivers.length,20);
   assert.equal(listing.hasMore,true);
   assert.ok(listing.drivers.every(row=>Object.keys(row).length===1&&/^ASAN-/.test(row.driverId)));
   assert.deepEqual(await read(admin,rid),listing);
   assert.equal(await snapshot(),before);
   assert.equal((await query('SELECT count(*)::int n FROM asan_app.school_offer_issuance WHERE request_id=$1',[rid])).rows[0].n,0);
   // Existing bound accepted issuance remains unavailable to the Admin read.
   await assert.rejects(read(admin,requestId),{status:409});
  });
  await t.test('actual staged Admin and Captain helpers complete generation-fenced loopback dispatch and acceptance',async()=>{
   assert.throws(()=>createStagedSchoolAdminClient({get(){},put(){}}),TypeError);
   const {rid,bid}=await makeOffer({issue:false});
   await query(`UPDATE asan_app.drivers SET "isActive"=false WHERE "driverId" LIKE 'ASAN-FIXTURE%'`);
   const app=express();app.use(SCHOOL_OFFER_PATH,createSchoolOfferHttp(pool,{testOnly:true,sessions,driverAuth,clock}));
   const server=app.listen(0,'127.0.0.1');await once(server,'listening');
   const origin='http://127.0.0.1:'+server.address().port+'/api',writes=[];
   const transport=(signed,who)=>{
    const request=async(path,method,data)=>{
     if(method==='PUT')writes.push({who,path,data});
     const r=await fetch(origin+path,{method,headers:{Authorization:'Bearer '+signed,...(data?{'Content-Type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});
     if(!r.ok)throw Object.assign(new Error('Fixture HTTP hold'),{status:r.status});
     return {data:await r.json()};
    };
    return {get:(path)=>request(path,'GET'),put:(path,data)=>request(path,'PUT',data)};
   };
   try{
    await query(`UPDATE asan_app.drivers SET "vehicleType"='auto' WHERE "_id"=$1`,[otherRow]);
    const adminClient=createStagedSchoolAdminClient(transport(admin,'admin'),{testOnly:true});
    const driverClient=createStagedSchoolOfferClient(transport(driver,'driver'),{testOnly:true,clock:()=>time});
    const otherClient=createStagedSchoolOfferClient(transport(other,'other'),{testOnly:true,clock:()=>time});
    const stale=await adminClient.load(rid),first=await adminClient.load(rid);
    assert.deepEqual(Object.keys(first).sort(),['bookingId','drivers','hasMore','previousGeneration','requestId']);
    assert.ok(first.drivers.every(d=>Object.keys(d).join()==='driverId'));
    await assert.rejects(adminClient.send(stale,stale.drivers[0]));
    await assert.rejects(adminClient.send(first,{driverId:driverRef}));
    await assert.rejects(adminClient.send(first,{driverId:driverRow}));
    assert.equal(writes.length,0);
    assert.equal((await adminClient.send(first,first.drivers.find(d=>d.driverId===driverRef))).generation,1);
    const firstOffer=(await driverClient.refresh()).find(row=>row.requestId===rid);
    assert.equal(firstOffer.generation,1);
    assert.equal((await otherClient.refresh()).some(row=>row.requestId===rid),false);
    await driverClient.respond(firstOffer,'decline');
    const revision=await adminClient.load(rid);
    assert.equal(revision.previousGeneration,1);
    assert.equal(revision.drivers.some(d=>d.driverId===driverRef),false);
    const otherNominee=revision.drivers.find(d=>d.driverId===otherRef);
    // Another authorized operator changes state after our helper's read.
    const adminAlt=createStagedSchoolAdminClient(transport(admin,'admin-alt'),{testOnly:true});
    const altRevision=await adminAlt.load(rid);
    assert.equal((await adminAlt.send(altRevision,altRevision.drivers.find(d=>d.driverId===otherRef))).generation,2);
    await assert.rejects(adminClient.send(revision,otherNominee),{status:409});
    await assert.rejects(adminClient.send(revision,otherNominee));
    const secondOffer=(await otherClient.refresh()).find(row=>row.requestId===rid);
    assert.equal(secondOffer.generation,2);
    await assert.rejects(otherClient.respond({...secondOffer,generation:1},'accept'));
    assert.equal((await otherClient.respond(secondOffer,'accept')).status,'awaiting_payment');
    assert.deepEqual(writes.map(w=>[w.who,w.path.replace('/driver-request/'+rid+'/',''),w.data]),[
      ['admin','dispatch',{driverId:driverRef}],['driver','decline',{generation:1}],['admin-alt','dispatch',{driverId:otherRef,previousGeneration:1}],['admin','dispatch',{driverId:otherRef,previousGeneration:1}],['other','accept',{generation:2}]
    ]);
    assert.equal((await query('SELECT count(*)::int n FROM asan_app.bookingpayments WHERE "bookingId"=$1',[bid])).rows[0].n,0);
    assert.equal((await query('SELECT count(*)::int n FROM asan_app.booking_checkout_intents WHERE booking_id=$1',[bid])).rows[0].n,0);
   }finally{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}
  });

  await t.test('release mount uses exact new-table grants and scoped production authorization',async()=>{
   assert.equal(schoolOfferReleaseMode({}),false);
   assert.equal(schoolOfferReleaseMode({ASAN_SCHOOL_OFFERS:'enabled'}),true);
   assert.throws(()=>schoolOfferReleaseMode({ASAN_SCHOOL_OFFERS:'true'}),{code:'SQL_SCHOOL_OFFERS_FLAG_INVALID'});
   assert.equal(isSchoolOfferReleasePath(SCHOOL_OFFER_RELEASE_PATH+'/offers'),true);
   assert.equal(isSchoolOfferReleasePath('/api/school-offers/v10/offers'),false);
   const superId=id();
   await query(`INSERT INTO asan_app.admins("_id",email,password,role) VALUES ($1,'super-release@example.invalid','unused dummy hash','superadmin')`,[superId]);
   const superToken=(await sessions.issueAccess({kind:'admin',accountId:superId})).token;
   const {rid,bid}=await makeOffer({issue:false});
   let spec,lockTables;
   await assert.rejects(assertSchoolOfferReleaseAcl({async query(_sql,[json,locks]){
    spec=JSON.parse(json);lockTables=locks;return {rows:[{ready:false}]};
   }}),{code:'SQL_SCHOOL_OFFERS_ACL_REQUIRED'});
   const role='asanrides_prod_app',quoteIdent=s=>'"'+s.replaceAll('"','""')+'"';
   await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN; GRANT USAGE ON SCHEMA asan_app TO asanrides_prod_app;');
   await db.exec(await readFile(new URL('../runtime/postgres/schoolOfferReleaseAcl.review.sql',import.meta.url),'utf8'));
   for(const {table,op,column} of spec){
    if(table.startsWith('school_offer_'))continue;
    await db.exec(`GRANT ${op} (${quoteIdent(column)}) ON asan_app.${quoteIdent(table)} TO ${role}`);
   }
   // Disposable role only. Never grant these locking capabilities on AWS from this fixture.
   for(const table of lockTables.filter(name=>!name.startsWith('school_offer_')&&!spec.some(x=>x.table===name&&x.op==='UPDATE')))
    await db.exec(`GRANT UPDATE ("_id") ON asan_app.${quoteIdent(table)} TO ${role}`);
   const {rows:[{db:fixtureDb}]}=await query('SELECT current_database() AS db');
   assert.notEqual(fixtureDb,'asanrides_prod');
   const fixtureAcl={query:(sql,args)=>query(sql.replace("current_database()='asanrides_prod'","current_database()="+("'"+fixtureDb.replaceAll("'","''")+"'")),args)};
   await db.exec('SET ROLE asanrides_prod_app;');
   await assertSchoolOfferReleaseAcl(fixtureAcl);
   await db.exec('RESET ROLE; GRANT DELETE ON asan_app.school_offer_terminal TO asanrides_prod_app; SET ROLE asanrides_prod_app;');
   await assert.rejects(assertSchoolOfferReleaseAcl(fixtureAcl),{code:'SQL_SCHOOL_OFFERS_ACL_REQUIRED'});
   await db.exec('RESET ROLE; REVOKE DELETE ON asan_app.school_offer_terminal FROM asanrides_prod_app; SET ROLE asanrides_prod_app;');
   await assertSchoolOfferReleaseAcl(fixtureAcl);
   const app=express();mountSchoolOfferRelease(app,pool,{sessions,clock});
   const server=app.listen(0,'127.0.0.1');await once(server,'listening');
   const run=async(path,token,body)=>{
    const response=await fetch('http://127.0.0.1:'+server.address().port+SCHOOL_OFFER_RELEASE_PATH+path,{method:body?'PUT':'GET',headers:{Authorization:'Bearer '+token,...body&&{'Content-Type':'application/json'}},body:body&&JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
   };
   try{
    assert.equal((await run('/admin-queue',admin)).status,200);
    assert.equal((await run('/'+rid+'/eligible-drivers',admin)).status,200);
    assert.equal((await run('/'+rid+'/dispatch',admin,{driverId:driverRef})).status,403);
    const issued=await run('/'+rid+'/dispatch',superToken,{driverId:driverRef});assert.equal(issued.status,200,JSON.stringify(issued));
    const offer=await run('/offers',driver);assert.equal(offer.status,200,JSON.stringify(offer));
    assert.deepEqual(offer.body.data.find(x=>x.requestId===rid),{requestId:rid,bookingId:bid,generation:1,expiresAt:issued.body.data.expiresAt,rideType:'school',route:{pickup:'Pickup locality unavailable',dropoff:'School location unavailable'}});
    assert.ok(!(await run('/offers',other)).body.data.some(x=>x.requestId===rid));
    const accepted=await run('/'+rid+'/accept',driver,{generation:1});assert.equal(accepted.status,200,JSON.stringify(accepted));
    assert.equal(accepted.body.data.status,'awaiting_payment');
   }finally{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});await db.exec('RESET ROLE;');}
   assert.equal((await query('SELECT count(*)::int n FROM asan_app.bookingpayments WHERE "bookingId"=$1',[bid])).rows[0].n,0);
  });
 }finally{await db.close();}
});
