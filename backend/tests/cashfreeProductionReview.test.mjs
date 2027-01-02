import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createPostgresCashfreeProduction} from '../services/postgresCashfreeProduction.review.js';
import {saveEntity} from '../persistence/postgres/entities.js';
import {cashfreeProductionMode,cashfreeProductionAcl,prepareCashfreeProductionStartup} from '../runtime/postgres/cashfreeProductionStartup.js';
const appId='LIVE_FICTIONAL_REVIEW', accountRef='cf_live_'+createHash('sha256').update(appId).digest('hex');
const id='asan_i_000000000000000000000001', cfOrderId='123456789012345', paymentId='987654321012345';
const order=(status='ACTIVE',patch={})=>({entity:'order',order_id:id,cf_order_id:cfOrderId,order_amount:123.45,order_currency:'INR',order_status:status,payment_session_id:'session_fictional_1234',...patch});
const payment=(status='SUCCESS',patch={})=>({entity:'payment',order_id:id,cf_payment_id:paymentId,order_currency:'INR',payment_currency:'INR',order_amount:123.45,payment_amount:123.45,is_captured:true,payment_status:status,...patch});
const config={appId,secret:'fake_review_secret',expectedAccountRef:accountRef,mode:'explicit-live',merchantActivated:true};
const create={orderId:id,amountPaise:12345,idempotencyKey:randomUUID(),customerId:'synthetic_customer',customerPhone:'9876543210'};
const inspect={provider:'cashfree',environment:'production',accountRef,orderId:id,cfOrderId,amountPaise:12345};
function harness(responses){
 const calls=[];
 const gateway=createPostgresCashfreeProduction({...config,fetchImpl:async(url,options)=>{calls.push({url,options});const result=responses.shift();if(result instanceof Error)throw result;return {ok:true,json:async()=>result};}});
 return {gateway,calls};
}
test('production adapter cannot start absent explicit approval, merchant or expected identity',()=>{
 for(const patch of [{mode:undefined},{merchantActivated:false},{expectedAccountRef:'wrong'},{appId:'TEST_fictional'},{secret:''}])assert.throws(()=>createPostgresCashfreeProduction({...config,...patch,fetchImpl:async()=>{throw Error('never');}}),TypeError);
});
test('mock live checkout uses only pinned production host and immutable idempotency',async()=>{
 const {gateway,calls}=harness([order()]);const r=await gateway.createOrder(create);
 assert.equal(r.environment,'production');assert.equal(r.accountRef,accountRef);assert.equal(calls[0].url,'https://api.cashfree.com/pg/orders');assert.equal(calls[0].options.headers['x-idempotency-key'],create.idempotencyKey);assert.equal(calls[0].options.redirect,'error');assert.equal(JSON.parse(calls[0].options.body).order_amount,123.45);
 assert.equal(JSON.parse(calls[0].options.body).customer_details.customer_phone,create.customerPhone);assert.ok(!JSON.stringify(r).includes(config.secret));
});
test('live verified receipt requires paid order and exactly one captured amount',async()=>{
 const {gateway}=harness([order('PAID'),[payment()]]);const r=await gateway.inspectOrder(inspect);
 assert.equal(r.readyForFulfilment,true);assert.equal(r.paymentId,paymentId);assert.equal(r.mayOfferExisting,false);
});
test('wrong amount, account, sandbox identity, multiple captures and timeout fail closed',async()=>{
 for(const [patch,responses] of [[{environment:'sandbox'},[]],[{accountRef:'wrong'},[]],[{},[order('PAID'),[payment('SUCCESS',{payment_amount:1})]]],[{},[order('PAID'),[payment(),payment('SUCCESS',{cf_payment_id:'987654321012346'})]]],[{},[new Error('timeout')]]]){
  const {gateway}=harness(responses);await assert.rejects(gateway.inspectOrder({...inspect,...patch}),{code:'CASHFREE_PRODUCTION_HELD'});
 }
});
test('no retry after uncertain create; pending attempts block reoffer',async()=>{
 const a=harness([new Error('timeout')]);await assert.rejects(a.gateway.createOrder(create));assert.equal(a.calls.length,1);
 const b=harness([order(),[payment('PENDING',{is_captured:false})]]);const r=await b.gateway.inspectOrder(inspect);assert.equal(r.mayOfferExisting,false);assert.equal(r.hold,true);
});
test('unmounted SQL migration preserves legacy values and restricts runtime privileges',async()=>{
 if(!process.env.ASAN_REHEARSAL_PGLITE)throw Error('Use disposable PGlite only');
 const {PGlite}=await import(pathToFileURL(process.env.ASAN_REHEARSAL_PGLITE).href);
 const db=new PGlite();await db.waitReady;
 try{
  await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN');
  for(const n of ['001-operational-schema','004-worker-runtime','005-authentication','006-finance'])await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+n+'.sql',import.meta.url),'utf8'));
  const pool={query:(...args)=>db.query(...args)};const oid=n=>n.toString(16).padStart(24,'0'),school=oid(90),driver=oid(91),parent=oid(92),child=oid(93),driverRef='ASAN-TEST091',name='Fictional Institute',now=new Date();
  await db.query('INSERT INTO asan_app.institutes("_id",name,code,"adminEmail") VALUES($1,$2,$3,$4)',[school,name,'SYNTHETIC','school@example.invalid']);
  await saveEntity(pool,'drivers',{_id:driver,name:'Synthetic Captain',email:'d@example.invalid',phone:'9876543210',address:'Synthetic',driverId:driverRef,vehicleNumber:'TS00AA0091',vehicleType:'auto',licenseNumber:'synthetic',licenseFront:'synthetic',licenseBack:'synthetic',rcFront:'synthetic',rcBack:'synthetic',insurance:'synthetic',idFront:'synthetic',idBack:'synthetic',status:'approved',accountSource:'institute',instituteId:school,instituteName:name});
  await saveEntity(pool,'parents',{_id:parent,name:'Synthetic Parent',phone:'+919876543211',email:'p@example.invalid',address:'Synthetic',accountSource:'institute',instituteId:school,instituteName:name});
  await saveEntity(pool,'children',{_id:child,parentId:parent,name:'Synthetic Child',age:12,school:name,accountSource:'institute',instituteId:school,instituteName:name,instituteReference:'SYN-01',driverId:driverRef});
  async function invoice(n,month,env='production',paid=false){
   const invoiceId=oid(n),intent=oid(n+100);
   await db.query("INSERT INTO asan_app.invoices(\"_id\",\"billingSource\",\"instituteId\",\"instituteName\",\"parentId\",\"childId\",\"driverId\",month,\"ratePerKm\",\"baseAmount\",\"platformCommission\",\"totalAmount\",\"dueDate\") VALUES($1,'institute_fixed',$2,$3,$4,$5,$6,$7,0,123.45,0,123.45,$8)",[invoiceId,school,name,parent,child,driverRef,month,now]);
   if(paid) await db.query("UPDATE asan_app.invoices SET status='Paid',\"paymentStatus\"='Success',\"paymentMethod\"='Razorpay',\"paidAt\"=$2,\"razorpayOrderId\"='order_legacy_001',\"razorpayPaymentId\"='pay_legacy_001' WHERE \"_id\"=$1",[invoiceId,now]);
   await db.query("INSERT INTO asan_app.invoice_checkout_intents(invoice_id,intent_id,parent_id,institute_id,amount_paise,currency,environment,snapshot_hash,receipt,state,provider_order_id,provider_payment_id,created_at,updated_at) VALUES($1,$2,$3,$4,12345,'INR',$5,$6,$7,$8,$9,$10,$11,$11)",[invoiceId,intent,parent,school,env,'a'.repeat(64),'receipt_'+n,paid?'captured':'creating',paid?'order_legacy_001':null,paid?'pay_legacy_001':null,now]);return {invoiceId,intent};
  }
  const legacy=await invoice(1,'2027-01','production',true),one=await invoice(2,'2027-02'),two=await invoice(3,'2027-03'),sandbox=await invoice(4,'2027-04','sandbox');
  const before=await db.query('SELECT status,"paymentStatus","paymentMethod","razorpayOrderId","razorpayPaymentId","paidAt" FROM asan_app.invoices WHERE "_id"=$1',[legacy.invoiceId]);
  for(const n of ['029-school-renewal-offers','030-cashfree-dual-provider'])await db.exec(await readFile(new URL('../persistence/postgres/migrations/'+n+'.sql',import.meta.url),'utf8'));
  assert.equal(await cashfreeProductionAcl(db),false); // Disposable DB is not live; parses full ACL query.
  const after=await db.query('SELECT status,"paymentStatus","paymentMethod","razorpayOrderId","razorpayPaymentId","paidAt" FROM asan_app.invoices WHERE "_id"=$1',[legacy.invoiceId]);assert.deepEqual(after.rows,before.rows);
  for(const name of ['cashfree_live_checkout_refs','cashfree_live_capture_claims','cashfree_live_webhook_inbox']){
   const result=await db.query("SELECT count(*)::int n FROM asan_app."+name);assert.equal(result.rows[0].n,0);
   const acl=await db.query("SELECT has_table_privilege('asanrides_prod_app',$1,'SELECT') s, has_table_privilege('asanrides_prod_app',$1,'INSERT') i,has_table_privilege('asanrides_prod_app',$1,'DELETE') d,has_table_privilege('asanrides_prod_app',$1,'UPDATE') u",['asan_app.'+name]);assert.deepEqual(acl.rows[0],{s:true,i:true,d:false,u:false});
  }
  const settleAcl=(await db.query("SELECT has_table_privilege('asanrides_prod_app','asan_app.cashfree_live_settlement_attestations','SELECT') s,has_any_column_privilege('asanrides_prod_app','asan_app.cashfree_live_settlement_attestations','INSERT') i,has_any_column_privilege('asanrides_prod_app','asan_app.cashfree_live_settlement_attestations','UPDATE') u,has_table_privilege('asanrides_prod_app','asan_app.cashfree_live_settlement_attestations','DELETE') d")).rows[0];assert.deepEqual(settleAcl,{s:true,i:false,u:false,d:false});
  async function reserve(row,amount=12345,orderId='asan_i_'+row.intent){return db.query("INSERT INTO asan_app.cashfree_live_checkout_refs(intent_id,invoice_intent_id,account_ref,provider_order_id,provider_cf_order_id,idempotency_key,amount_paise,created_at) VALUES($1,$1,$2,$3,$4,$5,$6,$7)",[row.intent,accountRef,orderId,String(Number.parseInt(row.intent,16)+1000),randomUUID(),amount,now]);}
  await assert.rejects(reserve(sandbox));await assert.rejects(reserve(one,12346));await assert.rejects(reserve(one,12345,'asan_b_'+one.intent));
  await reserve(one);await reserve(two);
  async function claim(row){return db.query("INSERT INTO asan_app.cashfree_live_capture_claims(account_ref,provider_payment_id,intent_id,provider_order_id,amount_paise,captured_at) VALUES($1,$2,$3,$4,12345,$5)",[accountRef,paymentId,row.intent,'asan_i_'+row.intent,now]);}
  await claim(one);await assert.rejects(claim(two));assert.equal((await db.query('SELECT count(*)::int n FROM asan_app.cashfree_live_capture_claims')).rows[0].n,1);
  await assert.rejects(db.query("UPDATE asan_app.invoices SET \"cashfreeOrderId\"='asan_i_foreign' WHERE \"_id\"=$1",[legacy.invoiceId]));
 } finally {await db.close();}
});
test('startup defaults off, refuses missing config and prevents disabling existing reconciliation',async()=>{
 assert.equal(cashfreeProductionMode({}),'disabled');
 assert.throws(()=>cashfreeProductionMode({ASAN_CASHFREE_LIVE_MODE:'auto'}));
 assert.equal(await prepareCashfreeProductionStartup({query:async()=>{throw Error('disabled path should not query');}},{}),null);
 await assert.rejects(prepareCashfreeProductionStartup({query:async()=>({rows:[{existing:true}]})},{},{refsPresent:true}),{code:'SQL_CASHFREE_LIVE_READINESS_REQUIRED'});
 await assert.rejects(prepareCashfreeProductionStartup({query:async()=>{throw Error('no database access');}},{ASAN_CASHFREE_LIVE_MODE:'new_orders'}),{code:'SQL_CASHFREE_LIVE_READINESS_REQUIRED'});
 const pool={connect:async()=>{throw Error("No runtime transaction during startup");},query:async(sql)=>sql.includes('count(*)::int AS found')?{rows:[{found:5}]}:sql.includes('identity')?{rows:[{identity:true,narrow:true,inserts:true,immutable:true,columns:true,payout_lock:true}]}:{rows:[{present:true}]}};
 const env={ASAN_CASHFREE_LIVE_MODE:'new_orders',ASAN_CASHFREE_MERCHANT_VERIFIED:'yes',ASAN_CASHFREE_SCHEMA_VERIFIED:'yes',ASAN_LIVE_PAYMENTS:'enabled',ASAN_LIVE_PAYMENT_RECOVERY:'enabled'};
 const deps={legacyGateway:{},keyId:'rzp_live_fixture',fetchImpl:async()=>{throw Error('No real network');}};
 await assert.rejects(prepareCashfreeProductionStartup(pool,env,deps),{code:'SQL_CASHFREE_LIVE_READINESS_REQUIRED'});
 const ready={...env,ASAN_CASHFREE_CLIENT_RELEASE_VERIFIED:'yes',ASAN_CASHFREE_RENEWAL_GATE_VERIFIED:'yes',ASAN_CASHFREE_LIVE_APP_ID:appId,ASAN_CASHFREE_LIVE_SECRET_KEY:config.secret,ASAN_CASHFREE_LIVE_ACCOUNT_REF:accountRef};
 const c=await prepareCashfreeProductionStartup(pool,ready,deps);assert.equal(c.finance.cashfreeLiveDefault,true);assert.equal(c.webhookPath,'/api/webhooks/cashfree/live');await c.supervisor.stop();
 const rollback=await prepareCashfreeProductionStartup(pool,{...ready,ASAN_CASHFREE_LIVE_MODE:'reconcile_only'},deps);assert.equal(rollback.finance.cashfreeLiveDefault,false);assert.ok(rollback.finance.cashfreeLiveGateway);await rollback.supervisor.stop();
});
