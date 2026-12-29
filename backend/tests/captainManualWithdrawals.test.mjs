import test from 'node:test';import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';import {randomUUID,createHash} from 'node:crypto';import {pathToFileURL} from 'node:url';
import {createCaptainManualWithdrawals} from '../persistence/postgres/captainManualWithdrawals.js';
const {PGlite}=await import(pathToFileURL(process.env.PGLITE_TEST_MODULE).href);
const db=new PGlite();await db.waitReady;
await db.exec(`CREATE ROLE asanrides_prod_app NOLOGIN; CREATE SCHEMA asan_app;
CREATE TABLE asan_app.drivers("_id" text PRIMARY KEY,"driverId" text UNIQUE,"accountSource" text,"instituteId" text,status text DEFAULT 'approved',"isActive" boolean DEFAULT true,"deletedAt" timestamptz);
CREATE TABLE asan_app.parents("_id" text PRIMARY KEY,"accountSource" text,"instituteId" text,"isActive" boolean DEFAULT true,"deletedAt" timestamptz);
CREATE TABLE asan_app.bookings("_id" text PRIMARY KEY,"assignedDriverId" text,"parentId" text,"paymentId" text,status text,"couponAppliedAt" timestamptz,"couponCode" text,"waivedAmount" numeric,quote jsonb,"serviceStartsAt" timestamptz,"serviceEndsAt" timestamptz);
CREATE TABLE asan_app.bookingpayments("_id" text PRIMARY KEY,"bookingId" text,"parentId" text,status text,provider text,currency text,environment text,"paidAt" timestamptz,"orderId" text,"paymentId" text,amount numeric,"quoteSnapshot" jsonb);
CREATE TABLE asan_app.booking_checkout_intents(booking_id text,payment_id text,parent_id text,driver_id text,provider_order_id text,provider_payment_id text,amount_paise bigint,currency text,environment text,state text);
CREATE TABLE asan_app.driverpayouts("_id" text PRIMARY KEY,"driverId" text,"sourceHash" text,amount numeric,status text,"invoiceId" text,"bookingId" text,installment text);
`);
await db.exec(await readFile(new URL('../persistence/postgres/migrations/028-captain-manual-withdrawals.sql',import.meta.url),'utf8'));
const current=Date.parse('2026-12-29T00:00:00Z');
const quote={distanceCharge:'200.00',totalMonthly:'210.00'};
async function add(id,ref,start,end){
 const booking='booking-'+id, parent='parent-'+id,payment='payment-'+id,order='order-'+id,receipt='receipt-'+id;
 const h=createHash('sha256').update(JSON.stringify(['booking-payout-v1',booking,parent,ref,id,payment,order,receipt,'razorpay','sandbox','INR',20000,21000])).digest('hex');
 await db.query('INSERT INTO asan_app.drivers("_id","driverId","accountSource","instituteId") VALUES($1,$2,\'individual\',NULL)',[id,ref]);
 await db.query('INSERT INTO asan_app.parents("_id","accountSource","instituteId") VALUES($1,\'individual\',NULL)',[parent]);
 await db.query("INSERT INTO asan_app.bookings VALUES($1,$2,$3,$4,'active',NULL,'',0,$5::jsonb,$6,$7)",[booking,ref,parent,payment,JSON.stringify(quote),start,end]);
 await db.query("INSERT INTO asan_app.bookingpayments VALUES($1,$2,$3,'PAID','razorpay','INR','sandbox',$4,$5,$6,210,$7::jsonb)",[payment,booking,parent,new Date(current-100000),order,receipt,JSON.stringify(quote)]);
 await db.query("INSERT INTO asan_app.booking_checkout_intents VALUES($1,$2,$3,$4,$5,$6,21000,'INR','sandbox','captured')",[booking,payment,parent,ref,order,receipt]);
 await db.query("INSERT INTO asan_app.driverpayouts VALUES($1,$2,$3,100,'Pending',NULL,$4,'mid_service'),($5,$2,$3,100,'Pending',NULL,$4,'service_complete')",['p-'+id+'1',ref,h,booking,'p-'+id+'2']);
}
await add('a','ASAN-A','2026-12-01','2027-01-01');await add('b','ASAN-B','2026-12-29','2027-01-29');
let serial=Promise.resolve();const pool={query:(...a)=>db.query(...a),async connect(){const previous=serial;let release;serial=new Promise(r=>release=r);await previous;return {query:(...a)=>db.query(...a),release};}};
const sessions={async verifyAccess(t,{kind}){if(kind==='admin'&&['admin1','admin2','staff'].includes(t))return {id:t,role:t==='staff'?'admin':'superadmin'};if(kind==='driver'&&['a','b'].includes(t))return {_id:t,driverId:'ASAN-'+t.toUpperCase(),status:'approved',accountSource:'individual'};throw Object.assign(Error('Unauthorized'),{status:401});}};
const notices=[];const options={sessions,enabled:true,clock:()=>current,onDone:async(c,r)=>{notices.push(r.id);}};
const wallet=createCaptainManualWithdrawals(pool,options);
const body=n=>({amountPaise:n,requestKey:randomUUID()});
test('feature defaults off and rejects live activation',async()=>{assert.equal((await createCaptainManualWithdrawals(pool,{sessions}).summary('a')).enabled,false);assert.throws(()=>createCaptainManualWithdrawals(pool,{...options,paymentEnvironment:'production'}));});
test('only matured captured exact obligation is eligible; owner scoped',async()=>{assert.equal((await wallet.summary('a')).availablePaise,10000);assert.equal((await wallet.summary('b')).availablePaise,0);await assert.rejects(wallet.request('b',body(1)));await assert.rejects(wallet.request('a',body(10001)));await assert.rejects(wallet.queue('a'));await assert.rejects(wallet.queue('staff'));});
let first;
test('request reserves amount and sends admin queue notice once, no double request',async()=>{const b=body(3500);first=await wallet.request('a',b);assert.equal(first.status,'requested');assert.equal((await wallet.request('a',b)).id,first.id);assert.equal((await wallet.summary('a')).processingPaise,3500);assert.equal((await wallet.summary('a')).availablePaise,6500);assert.equal((await wallet.queue('admin1')).count,1);assert.equal((await wallet.queue('admin1')).requests[0].driverRef,'ASAN-A');await assert.rejects(wallet.request('a',body(1)));assert.equal((await wallet.summary('b')).requests.length,0);});
test('only Super Admin can claim after external verification',async()=>{await assert.rejects(wallet.transition('staff',first.id,'claim',{verified:true}));await assert.rejects(wallet.transition('admin1',first.id,'claim',{}));assert.equal((await wallet.transition('admin1',first.id,'claim',{verified:true})).status,'processing');await assert.rejects(wallet.transition('admin2',first.id,'claim',{verified:true}));await assert.rejects(wallet.transition('admin1',first.id,'decline'));assert.equal((await wallet.queue('admin1')).requests[0].claimedByMe,true);assert.equal((await wallet.queue('admin2')).requests[0].claimedByMe,false);});
test('done needs exact amount, owner, confirmation, and bank reference; only once',async()=>{const b={confirmed:true,amountPaise:3500,bankReference:'TESTUTR0001'};await assert.rejects(wallet.transition('admin2',first.id,'done',b));await assert.rejects(wallet.transition('admin1',first.id,'done',{...b,amountPaise:1}));await assert.rejects(wallet.transition('admin1',first.id,'done',{...b,bankReference:''}));assert.equal((await wallet.transition('admin1',first.id,'done',b)).status,'done');assert.equal((await wallet.transition('admin1',first.id,'done',b)).status,'done');assert.equal(notices.length,1);const s=await wallet.summary('a');assert.equal(s.receivedPaise,3500);assert.equal(s.availablePaise,6500);assert.equal(s.processingPaise,0);assert.equal((await wallet.queue('admin1')).count,0);});
test('decline releases reservation; duplicate and concurrent requests constrained',async()=>{const cases=await Promise.allSettled([wallet.request('a',body(2000)),wallet.request('a',body(2000))]);assert.equal(cases.filter(r=>r.status==='fulfilled').length,1);const r=cases.find(r=>r.status==='fulfilled').value;assert.equal((await wallet.transition('admin2',r.id,'decline')).status,'declined');assert.equal((await wallet.summary('a')).availablePaise,6500);});
test('duplicate bank reference rejected across requests and history persists',async()=>{
 const r=await wallet.request('a',body(500));await wallet.transition('admin1',r.id,'claim',{verified:true});
 await assert.rejects(wallet.transition('admin1',r.id,'done',{confirmed:true,amountPaise:500,bankReference:'TESTUTR0001'}));
 await wallet.transition('admin1',r.id,'done',{confirmed:true,amountPaise:500,bankReference:'TESTUTR0002'});
 assert.equal((await wallet.summary('a')).receivedPaise,4000);
 const q=await wallet.queue('admin1');assert.equal(q.count,0);assert.equal(q.history.filter(x=>x.status==='done').length,2);
});
test('HTTP endpoints reject non-admin queue and return no-store owner-only summary',async()=>{
 const {default:express}=await import('express');
 const app=express();app.use(express.json());app.use('/api/invoices',wallet.router);
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const base='http://127.0.0.1:'+server.address().port+'/api/invoices';
 try{
  let r=await fetch(base+'/admin/manual-wallet/requests',{headers:{Authorization:'Bearer a'}});assert.equal(r.status,401);
  r=await fetch(base+'/driver/manual-wallet',{headers:{Authorization:'Bearer b'}});assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'private, no-store');assert.equal((await r.json()).data.requests.length,0);
  r=await fetch(base+'/admin/manual-wallet/requests',{headers:{Authorization:'Bearer admin1'}});assert.equal(r.status,200);assert.equal((await r.json()).data.history.filter(x=>x.status==='done').length,2);
 } finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
test('refund blocks new withdrawal and marks reconciliation outstanding',async()=>{await db.query("UPDATE asan_app.bookingpayments SET status='REFUNDING' WHERE \"_id\"='payment-a'");const s=await wallet.summary('a');assert.equal(s.availablePaise,0);assert.equal(s.reconciliationRequired,true);await assert.rejects(wallet.request('a',body(1)));});
test('restricted role can lock only through definer, cannot edit amounts or delete records',async()=>{
 const id='1234567890abcdef12345678';
 await db.query("INSERT INTO asan_app.drivers(\"_id\",\"driverId\",\"accountSource\",\"instituteId\") VALUES($1,'ASAN-LOCK','individual',NULL)",[id]);
 await db.exec('GRANT USAGE ON SCHEMA asan_app TO asanrides_prod_app; SET ROLE asanrides_prod_app');
 try{
  assert.equal((await db.query('SELECT asan_app.lock_captain_manual_wallet($1) AS locked',[id])).rows[0].locked,true);
  await assert.rejects(db.query('SELECT * FROM asan_app.captain_manual_wallet_locks'));
  await assert.rejects(db.query('UPDATE asan_app.captain_manual_withdrawals SET amount_paise=1'));
  await assert.rejects(db.query('DELETE FROM asan_app.captain_manual_withdrawals'));
  await assert.rejects(db.query('UPDATE asan_app.captain_manual_allocations SET amount_paise=1'));
  await assert.rejects(db.query('UPDATE asan_app.driverpayouts SET amount=1'));
  assert.ok((await db.query('SELECT * FROM asan_app.captain_manual_withdrawals')).rows.length>0);
 }finally{await db.exec('RESET ROLE');}
});
test('default or read-only production flag is safe; exact migration 23 pins without changing 22',async()=>{
 const {manualWalletMode}=await import('../runtime/postgres/manualWalletAcl.js');
 const {instituteBridgeManifest,verifyInstituteBridgeHistory}=await import('../runtime/postgres/instituteBridgeLedger.js');
 const {manualWallet,nearbyCaptainDispatch}=await instituteBridgeManifest();
 assert.equal(manualWalletMode({}),'disabled');assert.equal(manualWalletMode({ASAN_MANUAL_CAPTAIN_WALLET:'read_only'}),'read_only');assert.throws(()=>manualWalletMode({ASAN_MANUAL_CAPTAIN_WALLET:'true'}));
 const rowify=rows=>rows.map(([ordinal,name,digest])=>({ordinal,name,digest}));
 assert.equal(await verifyInstituteBridgeHistory(rowify(nearbyCaptainDispatch)),'nearby-captain-dispatch-22');
 assert.equal(await verifyInstituteBridgeHistory(rowify(manualWallet)),'manual-wallet-23');
 assert.deepEqual(manualWallet.slice(0,22),nearbyCaptainDispatch);
 await assert.rejects(verifyInstituteBridgeHistory(rowify(manualWallet).map((r,i)=>i===22?{...r,digest:'0'.repeat(64)}:r)));
});
test('read-only mode preserves history and does not allow new requests',async()=>{
 const held=createCaptainManualWithdrawals(pool,{sessions,readOnly:true,clock:()=>current});
 const r=await held.summary('a');assert.equal(r.enabled,false);assert.equal(r.ledgerAvailable,true);assert.equal(r.receivedPaise,4000);
 await assert.rejects(held.request('a',body(1)));
 const q=await held.queue('admin1');assert.equal(q.enabled,false);assert.equal(q.ledgerAvailable,true);assert.equal(q.history.filter(x=>x.status==='done').length,2);
});
test('fictional production-mode request and completion exercise the restricted app role and source locks',async()=>{
 const id='abcdefabcdefabcdefabcdef',ref='ASAN-FIXTURE';await add(id,ref,'2026-12-01','2027-01-01');
 const booking='booking-'+id,parent='parent-'+id,payment='payment-'+id,order='order-'+id,receipt='receipt-'+id;
 const h=createHash('sha256').update(JSON.stringify(['booking-payout-v1',booking,parent,ref,id,payment,order,receipt,'razorpay','production','INR',20000,21000])).digest('hex');
 await db.query("UPDATE asan_app.bookingpayments SET environment='production' WHERE \"_id\"=$1",[payment]);await db.query("UPDATE asan_app.booking_checkout_intents SET environment='production' WHERE booking_id=$1",[booking]);await db.query('UPDATE asan_app.driverpayouts SET "sourceHash"=$1 WHERE "bookingId"=$2',[h,booking]);
 // Fixture grants mirror only preexisting source read and status-update grants; never mutate real AWS.
 await db.exec('GRANT USAGE ON SCHEMA asan_app TO asanrides_prod_app; GRANT SELECT ON asan_app.drivers,asan_app.parents,asan_app.bookings,asan_app.bookingpayments,asan_app.booking_checkout_intents,asan_app.driverpayouts TO asanrides_prod_app; GRANT UPDATE(status) ON asan_app.bookings,asan_app.bookingpayments TO asanrides_prod_app; GRANT UPDATE(state) ON asan_app.booking_checkout_intents TO asanrides_prod_app; SET ROLE asanrides_prod_app');
 const session={async verifyAccess(token,{kind}){if(kind==='driver'&&token==='fixture')return {_id:id,driverId:ref,status:'approved',isActive:true,accountSource:'individual'};return sessions.verifyAccess(token,{kind});}};
 const simulated=createCaptainManualWithdrawals(pool,{sessions:session,enabled:true,productionReady:true,paymentEnvironment:'production',clock:()=>current});
 try{
  assert.equal((await simulated.summary('fixture')).availablePaise,10000);
  const r=await simulated.request('fixture',body(3210));assert.equal(r.status,'requested');
  await simulated.transition('admin1',r.id,'claim',{verified:true});
  await simulated.transition('admin1',r.id,'done',{confirmed:true,amountPaise:3210,bankReference:'FIXTUREUTR123'});
  const s=await simulated.summary('fixture');assert.equal(s.receivedPaise,3210);assert.equal(s.availablePaise,6790);assert.equal(s.processingPaise,0);
 }finally{await db.exec('RESET ROLE');}
});
test.after(async()=>db.close());