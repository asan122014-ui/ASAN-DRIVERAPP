import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createPostgresCashfreeSandbox,cashfreeWebhookAuthentication} from '../services/postgresCashfreeSandbox.js';
import {resolveCheckoutProvider} from '../services/paymentProviderPolicy.js';

const id='asan_test_12345', cfId='1111111111111111111', amount=12345, key='00000000-0000-4000-8000-000000000001';
const order=(status='ACTIVE',change={})=>({entity:'order',order_id:id,cf_order_id:cfId,order_amount:123.45,order_currency:'INR',order_status:status,payment_session_id:'session_fictional_12345',...change});
const attempt=(status='SUCCESS',change={})=>({entity:'payment',cf_payment_id:'2222222222222222222',order_id:id,order_amount:123.45,order_currency:'INR',payment_amount:123.45,payment_currency:'INR',payment_status:status,is_captured:true,...change});
const pending=()=>attempt('PENDING',{cf_payment_id:'3333333333333333333',is_captured:false});
const error={code:'CASHFREE_SANDBOX_HELD'};
function harness(responses=[]){
 const calls=[];
 const g=createPostgresCashfreeSandbox({appId:'TEST_synthetic_001',secret:'synthetic_only',fetchImpl:async(url,options)=>{calls.push({url,options});const r=responses.shift();if(r instanceof Error)throw r;return {ok:r!==null,json:async()=>r};}});
 return {g,calls,expected:{provider:'cashfree',environment:'sandbox',accountRef:g.accountRef,orderId:id,cfOrderId:cfId,amountPaise:amount}};
}
const create={orderId:id,amountPaise:amount,idempotencyKey:key,customerId:'synthetic',customerPhone:'9999999999'};
test('new sandbox order exact decimal, fixed host and immutable idempotency',async()=>{
 const {g,calls}=harness([order()]);
 const result=await g.createOrder(create);
 assert.equal(result.order.amountPaise,12345);assert.equal(result.order.cfOrderId,cfId);
 assert.equal(result.paymentSessionId,'session_fictional_12345');
 assert.equal(calls.length,1);assert.equal(calls[0].url,'https://sandbox.cashfree.com/pg/orders');
 assert.equal(calls[0].options.redirect,'error');assert.equal(calls[0].options.headers['x-api-version'],'2025-01-01');assert.equal(calls[0].options.headers['x-idempotency-key'],key);
 assert.deepEqual(JSON.parse(calls[0].options.body),{order_id:id,order_amount:123.45,order_currency:'INR',customer_details:{customer_id:'synthetic',customer_phone:'9999999999'}});
 assert.ok(!JSON.stringify(result).includes('synthetic_only'));
});
test('production credential is rejected',()=>assert.throws(()=>createPostgresCashfreeSandbox({appId:'PROD_123456789',secret:'fake'}),TypeError));
test('creation refuses invalid amount, reference, key, customer and newline',async()=>{
 const {g,calls}=harness();for(const change of [{amountPaise:1},{amountPaise:10.01},{orderId:'../anything'},{idempotencyKey:'bad'},{customerPhone:'invalid'},{customerId:'private email@example.com'}])await assert.rejects(g.createOrder({...create,...change}),TypeError);
 assert.equal(calls.length,0);
});
test('creation rejects mismatched response and does not retry timeout',async()=>{
 for(const response of [new Error('timeout'),order('ACTIVE',{order_amount:1}),order('PAID'),order('ACTIVE',{cf_order_id:'bad'})]){
 const {g,calls}=harness([response]);await assert.rejects(g.createOrder(create),error);assert.equal(calls.length,1);}
});
test('one active unpaid order can reuse only the same checkout',async()=>{
 const {g,expected}=harness([order(),[]]);const r=await g.inspectOrder(expected);
 assert.equal(r.paid,false);assert.equal(r.mayOfferExisting,true);assert.equal(r.readyForFulfilment,false);assert.equal(r.paymentSessionId,'session_fictional_12345');
});
test('single paid captured attempt with exact INR amount',async()=>{
 const {g,expected}=harness([order('PAID'),[attempt()]]);const r=await g.inspectOrder(expected);
 assert.equal(r.readyForFulfilment,true);assert.equal(r.paymentId,'2222222222222222222');assert.equal(r.mayOfferExisting,false);assert.ok(!('paymentSessionId' in r));
});
test('Synthetic checkout shape: one SUCCESS and earlier PENDING on PAID order',async()=>{
 const {g,expected}=harness([order('PAID'),[attempt(),pending()]]);const r=await g.inspectOrder(expected);
 assert.equal(r.paid,true);assert.equal(r.readyForFulfilment,false);assert.equal(r.hold,true);assert.equal(r.paymentId,null);assert.equal(r.mayOfferExisting,false);assert.ok(!('paymentSessionId' in r));
});
test('pending unpaid attempt cannot be reoffered',async()=>{
 const {g,expected}=harness([order(),[pending()]]);const r=await g.inspectOrder(expected);assert.equal(r.hold,true);assert.equal(r.mayOfferExisting,false);
});
test('failed attempt with provider capture flag true is not collection',async()=>{
 const {g,expected}=harness([order(),[attempt('FAILED')]]);const r=await g.inspectOrder(expected);assert.equal(r.paid,false);assert.equal(r.mayOfferExisting,true);
});
test('terminal failed attempt and later successful capture settle once',async()=>{
 const {g,expected}=harness([order('PAID'),[attempt('FAILED',{cf_payment_id:'3333333333333333333'}),attempt()]]);const r=await g.inspectOrder(expected);assert.equal(r.readyForFulfilment,true);
});
test('no evidence, duplicate IDs, competing successes and contradictory order state hold',async()=>{
 for(const [state,items] of [['PAID',[]],['PAID',[attempt(),attempt()]],['PAID',[attempt(),attempt('SUCCESS',{cf_payment_id:'3333333333333333333'})]],['ACTIVE',[attempt()]]]){
 const {g,expected}=harness([order(state),items]);await assert.rejects(g.inspectOrder(expected),error);}
});
test('mismatched capture references, currency, amount and flags fail closed',async()=>{
 for(const change of [{order_id:'another'},{payment_currency:'USD'},{order_currency:'USD'},{order_amount:1},{payment_amount:1},{is_captured:false},{cf_payment_id:9}]){
 const {g,expected}=harness([order('PAID'),[attempt('SUCCESS',change)]]);await assert.rejects(g.inspectOrder(expected),error);}
});
test('wrong account, environment, or issued order ID cannot reconcile',async()=>{
 for(const change of [{accountRef:'different'},{provider:'razorpay'},{environment:'production'},{cfOrderId:'123'}]){
 const {g,expected}=harness([order('PAID'),[attempt()]]);await assert.rejects(g.inspectOrder({...expected,...change}),error);}
});
test('terminal or terminating unpaid order never exposes checkout token',async()=>{
 for(const state of ['EXPIRED','TERMINATED','TERMINATION_REQUESTED']){
 const {g,expected}=harness([order(state),[]]);const r=await g.inspectOrder(expected);assert.equal(r.mayOfferExisting,false);assert.equal(r.hold,true);assert.ok(!('paymentSessionId' in r));}
});
test('authenticates exact raw webhook only; rejects mutated bytes and wrong timestamp/key',()=>{
 const rawBody=Buffer.from('{"data":{"order_amount":123.450}}'),timestamp='1798861200000',secret='synthetic_secret';
 const signature=createHmac('sha256',secret).update(timestamp).update(rawBody).digest('base64'),base={rawBody,timestamp,secret,signature};
 assert.equal(cashfreeWebhookAuthentication(base),true);
 for(const change of [{rawBody:Buffer.from('{"data":{"order_amount":123.45}}')},{secret:'other'},{timestamp:'1798861200001'},{signature:'bad'}])assert.equal(cashfreeWebhookAuthentication({...base,...change}),false);
});
const rg={provider:'razorpay',environment:'sandbox',accountRef:'rzp_test_account_fixture'},cg={provider:'cashfree',environment:'sandbox',accountRef:'cashfree_test_account_fixture'};
const args={environment:'sandbox',defaultProvider:'cashfree',gateways:{razorpay:rg,cashfree:cg}};
const old={provider:'razorpay',environment:'sandbox',accountRef:rg.accountRef,state:'order_known',orderId:'order_legacy'};
const next={provider:'cashfree',environment:'sandbox',accountRef:cg.accountRef,state:'order_known',orderId:id};
test('new obligations choose Cashfree; existing Razorpay remains pinned',()=>{
 assert.equal(resolveCheckoutProvider(args).action,'reserve_new');
 const r=resolveCheckoutProvider({...args,attempt:old});assert.equal(r.action,'reconcile_existing');assert.equal(r.gateway,rg);assert.equal(r.orderId,'order_legacy');
});
test('rollback pins existing Cashfree and new obligations choose Razorpay',()=>{
 assert.equal(resolveCheckoutProvider({...args,defaultProvider:'razorpay',attempt:next}).gateway,cg);
 assert.equal(resolveCheckoutProvider({...args,defaultProvider:'razorpay'}).gateway,rg);
});
test('unknown or blocked or missing provider identity prevents second payable order',()=>{
 for(const attempt of [{...old,state:'unknown'},{...old,state:'creating'},{...old,state:'blocked'},{...old,accountRef:'changed'},{...old,provider:undefined},{...old,environment:'production'},{...old,orderId:null}])assert.throws(()=>resolveCheckoutProvider({...args,attempt}),{code:'PAYMENT_PROVIDER_HELD'});
});
test('waiver never invokes provider; unresolved provider attempt blocks waiver',()=>{
 assert.deepEqual(resolveCheckoutProvider({...args,waived:true}),{action:'waived'});
 assert.throws(()=>resolveCheckoutProvider({...args,waived:true,attempt:old}),{code:'PAYMENT_PROVIDER_HELD'});
});
test('Cashfree cannot be selected in production even if a matching gateway is passed',()=>{
 const production={...args,environment:'production',gateways:{...args.gateways,cashfree:{...cg,environment:'production'}}};
 assert.throws(()=>resolveCheckoutProvider(production),{code:'PAYMENT_PROVIDER_HELD'});
});

test('captured requires recorded order and payment identity',()=>{
 assert.throws(()=>resolveCheckoutProvider({...args,attempt:{...old,state:'captured'}}),{code:'PAYMENT_PROVIDER_HELD'});
 assert.deepEqual(resolveCheckoutProvider({...args,attempt:{...old,state:'captured',paymentId:'pay_existing'}}),{action:'already_paid',provider:'razorpay'});
});
test('gateway registered under wrong provider is rejected',()=>{
 assert.throws(()=>resolveCheckoutProvider({...args,gateways:{razorpay:cg,cashfree:rg}}),{code:'PAYMENT_PROVIDER_HELD'});
 assert.throws(()=>resolveCheckoutProvider({...args,attempt:old,gateways:{razorpay:{...cg,accountRef:rg.accountRef},cashfree:cg}}),{code:'PAYMENT_PROVIDER_HELD'});
});