import test from 'node:test';
import express from 'express';
import {createHmac} from 'node:crypto';
import {createCashfreeSandboxWebhookRuntime} from '../persistence/postgres/cashfreeSandboxWebhookRuntime.js';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {saveEntity} from '../persistence/postgres/entities.js';
import {createBookingCheckout} from '../persistence/postgres/bookingCheckout.js';
import {createInstituteInvoiceCheckoutRouter} from '../persistence/postgres/instituteInvoiceCheckout.js';
import {createBookingActivation} from '../persistence/postgres/bookingActivation.js';
import {createPostgresPayoutLedger} from '../persistence/postgres/payoutLedger.js';
import {createPostgresCashfreeSandbox} from '../services/postgresCashfreeSandbox.js';
import {quoteForDistance} from '../services/bookingPricing.js';
if(!process.env.ASAN_REHEARSAL_PGLITE)throw Error('Select disposable PGlite');
const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
const oid=n=>n.toString(16).padStart(24,'0'), date=new Date(),clock=()=>new Date(date);
let workerTime=+date;
const legacyOrders=new Map(),cfOrders=new Map(),calls={razorpay:0,cashfree:0};let failCreate=false,seq=0;
const legacyPayments=new Map();
const legacy={async createOrder(input){calls.razorpay++;const id='order_'+calls.razorpay+'Test',value={id,currency:'INR',receipt:input.receipt,amount:input.amount,status:'created'};legacyOrders.set(id,value);return {verified:true,environment:'sandbox',order:value};},async inspectOrder({orderId}){return {verified:true,environment:'sandbox',order:legacyOrders.get(orderId),payments:legacyPayments.get(orderId)??[]};},async verifyCheckoutSignature(){return false;}};
const gateway=createPostgresCashfreeSandbox({appId:'TEST_sandbox_fixture',secret:'synthetic_key',fetchImpl:async(url,options)=>{
 const route=new URL(url);assert.equal(route.origin,'https://sandbox.cashfree.com');
 if(options.method==='POST'){calls.cashfree++;if(failCreate)throw Error('synthetic timeout');const req=JSON.parse(options.body),n=++seq;assert.equal(req.customer_details.customer_phone,'9999999999');assert.ok(options.headers['x-idempotency-key']);const value={entity:'order',order_id:req.order_id,order_amount:req.order_amount,order_currency:'INR',order_status:'ACTIVE',cf_order_id:String(810000+n),payment_session_id:'session_fixture_'+n+'_1234567',payments:[]};cfOrders.set(req.order_id,value);return {ok:true,json:async()=>value};}
 const parts=route.pathname.split('/'),value=cfOrders.get(parts[3]);assert.ok(value);return {ok:true,json:async()=>parts[4]==='payments'?value.payments:value};
}});
function markPaid(session,paymentId,pending=false){const o=cfOrders.get(session.order_id);o.order_status='PAID';o.payments=[{entity:'payment',cf_payment_id:paymentId,order_id:o.order_id,order_currency:'INR',order_amount:o.order_amount,payment_amount:o.order_amount,payment_currency:'INR',payment_status:'SUCCESS',is_captured:true}];if(pending)o.payments.push({...o.payments[0],cf_payment_id:'999999999',payment_status:'PENDING',is_captured:false});}
test('isolated SQL booking and institute Cashfree integration',async t=>{
 const db=new PGlite();await db.waitReady;
 try{
  await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN');
  for(const n of ['001-operational-schema','004-worker-runtime','005-authentication','006-finance'])await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+n+'.sql',import.meta.url),'utf8'));
  for(const n of ['cashfree-sandbox-checkout.review.sql','cashfree-sandbox-webhook.review.sql'])await db.exec(await readFile(new URL('../persistence/postgres/'+n,import.meta.url),'utf8'));
  const pool={query:(...args)=>db.query(...args),connect:async()=>({query:(...args)=>db.query(...args),release(){}})};
  const actors=new Map(),driverId='ASAN-TEST001',instituteDriver='SCHOOL-TEST001',school=oid(900),name='Fictional Institute';
  async function parent(n,kind='individual'){const p=oid(n);await saveEntity(pool,'parents',{_id:p,name:'Synthetic Parent',phone:'+91987654'+String(n).padStart(4,'0'),email:'p'+n+'@example.invalid',address:'Synthetic',accountSource:kind,...(kind==='institute'?{instituteId:school,instituteName:name}:{})});actors.set(p,{_id:p,accountSource:kind,instituteId:kind==='institute'?school:null,instituteName:kind==='institute'?name:''});return p;}
  async function driver(n,ref,kind='individual'){await saveEntity(pool,'drivers',{_id:oid(n),name:'Synthetic Captain',email:'d'+n+'@example.invalid',phone:'987654'+String(n).padStart(4,'0'),address:'Synthetic',driverId:ref,vehicleNumber:'TS00AA'+String(n).padStart(4,'0'),vehicleType:'auto',licenseNumber:'synthetic',licenseFront:'synthetic',licenseBack:'synthetic',rcFront:'synthetic',rcBack:'synthetic',insurance:'synthetic',idFront:'synthetic',idBack:'synthetic',status:'approved',accountSource:kind,...(kind==='institute'?{instituteId:school,instituteName:name}:{})});}
  await db.query('INSERT INTO asan_app.institutes("_id",name,code,"adminEmail") VALUES($1,$2,$3,$4)',[school,name,'SYNTHETIC','school@example.invalid']);await driver(910,driverId);await driver(911,instituteDriver,'institute');
  async function booking(n){const p=await parent(n),child=oid(n+100),bid=oid(n+200);await saveEntity(pool,'children',{_id:child,parentId:p,name:'Synthetic Child',age:12,school:'Synthetic School'});const route={pickup:'Synthetic',dropoff:'Synthetic School',distanceKm:1},quote={...quoteForDistance(1,'AUTO',1,26),expiresAt:new Date(+date+600000).toISOString()};await db.query("INSERT INTO asan_app.bookings(\"_id\",\"parentId\",\"childId\",\"childIds\",\"driverChoice\",status,\"assignedDriverId\",route,quote,\"startDate\",child) VALUES($1,$2,$3,$4::jsonb,'existing','awaiting_payment',$5,$6::jsonb,$7::jsonb,$8,$9::jsonb)",[bid,p,child,JSON.stringify([child]),driverId,JSON.stringify(route),JSON.stringify(quote),date,JSON.stringify({name:'Synthetic Child',age:12,school:'Synthetic School'})]);return {p,bid,child,quote};}
  async function invoice(n){const p=await parent(n,'institute'),child=oid(n+100),iid=oid(n+300);await saveEntity(pool,'children',{_id:child,parentId:p,name:'Synthetic Child',age:12,school:name,accountSource:'institute',instituteId:school,instituteName:name,instituteReference:'SYN-'+n,driverId:instituteDriver});await db.query("INSERT INTO asan_app.invoices(\"_id\",\"billingSource\",\"instituteId\",\"instituteName\",\"parentId\",\"childId\",\"driverId\",month,\"ratePerKm\",\"baseAmount\",\"platformCommission\",\"totalAmount\",\"dueDate\") VALUES($1,'institute_fixed',$2,$3,$4,$5,$6,'2027-01',0,123.45,0,123.45,$7)",[iid,school,name,p,child,instituteDriver,new Date('2027-01-31T00:00:00Z')]);return {p,iid,child};}
  const sessions={verifyAccess:async(token,{kind})=>{if(kind!=='parent'||!actors.has(token))throw Object.assign(Error('Unauthorized'),{status:401});return actors.get(token);}};
  const ledger=createPostgresPayoutLedger(pool,{sessions,clock,paymentEnvironment:'sandbox',allowCashfreeSandbox:true}),finalizeCaptured=createBookingActivation({ensureBookingPayouts:ledger.ensureBookingPayouts,allowCashfreeSandbox:true});
  const common={sessions,gateway:legacy,keyId:'rzp_test_fixture',environment:'sandbox',clock,cashfreeSandboxGateway:gateway};
  const bservice=flag=>createBookingCheckout(pool,{...common,cashfreeSandboxDefault:flag,finalizeCaptured}),iservice=flag=>createInstituteInvoiceCheckoutRouter(pool,{...common,cashfreeSandboxDefault:flag}).invoiceCheckoutService;
  const b0=await booking(1),b1=await booking(2),b2=await booking(3),b3=await booking(4),i0=await invoice(10),i1=await invoice(11),i2=await invoice(12);
  const oldB=bservice(false),newB=bservice(true),oldI=iservice(false),newI=iservice(true);let bo,io,bn,ino,duplicate,rollback;
  await t.test('old Razorpay obligations stay pinned through switch',async()=>{bo=await oldB.order(b0.p,b0.bid);io=await oldI.order(i0.p,i0.iid);assert.equal((await newB.order(b0.p,b0.bid)).order_id,bo.order_id);assert.equal((await newI.order(i0.p,i0.iid)).order_id,io.order_id);assert.deepEqual(calls,{razorpay:2,cashfree:0});});
  await t.test('new Cashfree booking and invoice reserve only once',async()=>{bn=await newB.order(b1.p,b1.bid);ino=await newI.order(i1.p,i1.iid);assert.equal(bn.provider,'cashfree');assert.equal(bn.amount,Math.round(b1.quote.totalMonthly*100));assert.equal(ino.amount,12345);assert.equal((await newB.order(b1.p,b1.bid)).order_id,bn.order_id);assert.equal((await newI.order(i1.p,i1.iid)).order_id,ino.order_id);assert.deepEqual(calls,{razorpay:2,cashfree:2});});
  await t.test('wrong owner, provider callback and tenant rejected',async()=>{await assert.rejects(()=>newB.order(b0.p,b1.bid));await assert.rejects(()=>newB.verify(b1.p,b1.bid,{provider:'razorpay',order_id:bn.order_id}));await assert.rejects(()=>newI.order(i0.p,i1.iid));await assert.rejects(()=>newI.verify(i1.p,i1.iid,{provider:'cashfree',order_id:io.order_id}));assert.deepEqual(calls,{razorpay:2,cashfree:2});});
  await t.test('paid plus pending competing attempt holds and cannot reopen',async()=>{markPaid(bn,'800000000001',true);const r=await newB.status(b1.p,b1.bid);assert.equal(r.paid,false);assert.equal(r.status,'PENDING');await assert.rejects(()=>newB.order(b1.p,b1.bid));assert.equal(calls.cashfree,2);assert.equal((await db.query('SELECT count(*)::int n FROM asan_app.driverpayouts')).rows[0].n,0);});
  await t.test('resolved capture activates booking and exactly two earnings installments',async()=>{markPaid(bn,'800000000001');assert.equal((await newB.verify(b1.p,b1.bid,{provider:'cashfree',order_id:bn.order_id})).paid,true);assert.equal((await oldB.status(b1.p,b1.bid)).paid,true);assert.equal((await db.query('SELECT count(*)::int n FROM asan_app.driverpayouts WHERE "bookingId"=$1',[b1.bid])).rows[0].n,2);assert.equal((await db.query('SELECT "activeBookingId" FROM asan_app.children WHERE "_id"=$1',[b1.child])).rows[0].activeBookingId,b1.bid);});
  await t.test('invoice captures Cashfree reference, no legacy fields, notice once',async()=>{markPaid(ino,'800000000002');let r=await newI.verify(i1.p,i1.iid,{provider:'cashfree',order_id:ino.order_id});assert.equal(r.paid,true);assert.equal(r.invoice.paymentMethod,'Cashfree');assert.equal(r.invoice.cashfreePaymentId,'800000000002');assert.equal(r.invoice.razorpayOrderId,null);r=await oldI.order(i1.p,i1.iid);assert.equal(r.paid,true);assert.equal((await db.query("SELECT count(*)::int n FROM asan_app.notifications WHERE \"notificationKey\"='INSTITUTE_INVOICE_PAID' AND meta->>'invoiceId'=$1",[i1.iid])).rows[0].n,2);});
  await t.test('duplicate payment across booking and invoice held',async()=>{duplicate=await newI.order(i2.p,i2.iid);markPaid(duplicate,'800000000001');await assert.rejects(()=>newI.verify(i2.p,i2.iid,{provider:'cashfree',order_id:duplicate.order_id}));const i=(await db.query('SELECT status,"cashfreePaymentId" FROM asan_app.invoices WHERE "_id"=$1',[i2.iid])).rows[0];assert.equal(i.status,'Processing');assert.equal(i.cashfreePaymentId,null);});
  await t.test('unknown creation prevents next provider even on rollback',async()=>{failCreate=true;await assert.rejects(()=>newB.order(b2.p,b2.bid));failCreate=false;const before={...calls};await assert.rejects(()=>oldB.order(b2.p,b2.bid));assert.deepEqual(calls,before);assert.equal((await db.query('SELECT state FROM asan_app.booking_checkout_intents WHERE booking_id=$1',[b2.bid])).rows[0].state,'unknown');});
  await t.test('existing Cashfree preserved through rollback',async()=>{rollback=await newB.order(b3.p,b3.bid);const before={...calls};assert.equal((await oldB.order(b3.p,b3.bid)).order_id,rollback.order_id);assert.deepEqual(calls,before);});
  await t.test('late Razorpay captures still settle with Cashfree default',async()=>{
   for(const id of [bo.order_id,io.order_id]){
    const o=legacyOrders.get(id);o.status='paid';o.amount_paid=o.amount;
    legacyPayments.set(id,[{id:'pay_'+id.slice(6),order_id:id,currency:'INR',amount:o.amount,status:'captured'}]);
   }
   assert.equal((await newB.status(b0.p,b0.bid)).paid,true);
   const i=await newI.order(i0.p,i0.iid);assert.equal(i.paid,true);assert.equal(i.invoice.paymentMethod,'Razorpay');
   assert.equal((await db.query('SELECT provider FROM asan_app.bookingpayments WHERE "bookingId"=$1',[b0.bid])).rows[0].provider,'razorpay');
   assert.equal((await db.query('SELECT count(*)::int n FROM asan_app.driverpayouts WHERE "bookingId"=$1',[b0.bid])).rows[0].n,2);
  });
  await t.test('production rejects Cashfree opt-in',()=>{assert.throws(()=>createBookingCheckout(pool,{...common,environment:'production',keyId:'rzp_live_fixture',cashfreeSandboxDefault:true}));assert.throws(()=>createInstituteInvoiceCheckoutRouter(pool,{...common,environment:'production',keyId:'rzp_live_fixture',cashfreeSandboxDefault:true}));});
  await t.test('raw HTTP signed webhook settles once without browser session; invalid and duplicate delivery',async()=>{
   const runtime=createCashfreeSandboxWebhookRuntime(pool,{testOnly:true,environment:'sandbox',gateway,secret:'synthetic_key',legacyGateway:legacy,keyId:'rzp_test_fixture',finalizeCaptured,clock:()=>new Date(workerTime)});
   const app=express();app.use('/webhook',runtime.router);app.use(express.json());
   const server=app.listen(0,'127.0.0.1');await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
   const url='http://127.0.0.1:'+server.address().port+'/webhook';
   async function deliver(session,reference,{amount=session.amount/100,bad=false,type='PAYMENT_SUCCESS_WEBHOOK',status='SUCCESS'}={}){
    const raw=JSON.stringify({type,event_time:date.toISOString(),data:{order:{order_id:session.order_id,order_currency:'INR',order_amount:session.amount/100},payment:{cf_payment_id:reference,payment_status:status,payment_currency:'INR',payment_amount:amount}}});
    const ts=String(+date),sig=createHmac('sha256','synthetic_key').update(ts).update(raw).digest('base64');
    return fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-webhook-signature':bad?'invalid':sig,'x-webhook-timestamp':ts,'x-webhook-version':'2025-01-01'},body:raw});
   }
   try{
    const fresh=await booking(50), inv=await invoice(51), b=await newB.order(fresh.p,fresh.bid),i=await newI.order(inv.p,inv.iid);
    markPaid(b,'811111111111',true);markPaid(i,'822222222222');
    assert.equal((await deliver(b,'811111111111',{bad:true})).status,401);
    assert.equal((await deliver(b,'811111111111')).status,200);
    const duplicate=await deliver(b,'811111111111');assert.equal((await duplicate.json()).duplicate,true);
    assert.equal((await deliver({...b,order_id:'asan_b_'+ 'f'.repeat(24)},'811111111111')).status,404);
    workerTime=Date.now()+1000;
    assert.equal((await runtime.runOnce()).state,'pending');
    assert.equal((await db.query('SELECT count(*)::int n FROM asan_app.driverpayouts WHERE "bookingId"=$1',[fresh.bid])).rows[0].n,0);
    assert.equal((await deliver(i,'822222222222')).status,200);
    workerTime=Math.max(workerTime,Date.now()+1000);
    assert.equal((await runtime.runOnce()).state,'processed');
    assert.equal((await db.query('SELECT "cashfreePaymentId" FROM asan_app.invoices WHERE "_id"=$1',[inv.iid])).rows[0].cashfreePaymentId,'822222222222');
    markPaid(b,'811111111111');workerTime+=61000;
    assert.equal((await runtime.runOnce()).state,'processed');
    assert.equal((await db.query('SELECT count(*)::int n FROM asan_app.driverpayouts WHERE "bookingId"=$1',[fresh.bid])).rows[0].n,2);
    assert.equal((await runtime.runOnce()).worked,false);
    assert.equal((await deliver(b,'811111111111')).status,200);assert.equal((await runtime.runOnce()).worked,false);
   }finally{await new Promise(resolve=>server.close(resolve));}
  });
  assert.equal((await db.query('SELECT count(*)::int n FROM asan_app.cashfree_sandbox_capture_claims')).rows[0].n,4);
 }finally{await db.close();}
});


