import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createCashfreeSandboxWebhookInbox} from '../persistence/postgres/cashfreeSandboxWebhookInbox.js';
const accountRef='cf_test_'+'a'.repeat(64),secret='synthetic_secret',timestamp='1798861200000',time='2027-01-02T09:21:00+05:30';
const body=(type='PAYMENT_SUCCESS_WEBHOOK',status='SUCCESS',change={})=>({type,event_time:time,data:{order:{order_id:'asan_test_12345',order_currency:'INR',order_amount:123.45},payment:{cf_payment_id:'2222222222222222222',payment_status:status,payment_currency:'INR',payment_amount:123.45,...change},customer_details:{customer_email:'fictional@example.invalid'}}});
function signed(value){
 const rawBody=Buffer.from(JSON.stringify(value));
 const signature=createHmac('sha256',secret).update(timestamp).update(rawBody).digest('base64');
 return {rawBody,signature,timestamp,version:'2025-01-01'};
}
function harness(){
 const ledger=new Map(),calls=[];
 const pool={query:async(sql,args)=>{calls.push({sql,args});assert.match(sql,/cashfree_sandbox_webhook_inbox/);
 if(sql.startsWith('INSERT')){if(ledger.has(args[0]))return {rows:[]};ledger.set(args[0],{event_key:args[0],payload_hash:args[1],order_amount_paise:args[6],payment_amount_paise:args[7]});return {rows:[{event_key:args[0]}]};}
 return {rows:[ledger.get(args[0])].filter(Boolean)};}};
 return {inbox:createCashfreeSandboxWebhookInbox(pool,{accountRef,secret,environment:'sandbox'}),calls,ledger};
}
test('records only sanitized pending evidence; no customer data or raw body persisted',async()=>{
 const {inbox,calls}=harness(),r=await inbox.receive(signed(body()));
 assert.deepEqual(r,{accepted:true,duplicate:false,state:'pending'});assert.equal(calls.length,1);
 assert.ok(!JSON.stringify(calls).includes('fictional@example.invalid'));assert.ok(!JSON.stringify(calls).includes(secret));assert.equal(calls[0].args[6],12345);assert.equal(calls[0].args[7],12345);
});
test('duplicate signed receipt, and semantic retry with updated event time, are deduplicated',async()=>{
 const {inbox,ledger}=harness();const b=body();
 await inbox.receive(signed(b));
 assert.equal((await inbox.receive(signed(b))).duplicate,true);
 assert.equal((await inbox.receive(signed({...b,event_time:'2027-01-02T09:23:00+05:30'}))).duplicate,true);
 assert.equal(ledger.size,1);
});
test('conflicting same attempt/event amount needs review',async()=>{
 const {inbox}=harness();await inbox.receive(signed(body()));
 await assert.rejects(inbox.receive(signed(body('PAYMENT_SUCCESS_WEBHOOK','SUCCESS',{payment_amount:1}))),{status:409,code:'CASHFREE_WEBHOOK_EVENT_CONFLICT'});
});
test('late success and failure signals are separately recorded but neither activates service',async()=>{
 const {inbox,ledger}=harness();for(const [type,status] of [['PAYMENT_FAILED_WEBHOOK','FAILED'],['PAYMENT_USER_DROPPED_WEBHOOK','USER_DROPPED'],['PAYMENT_SUCCESS_WEBHOOK','SUCCESS']])assert.equal((await inbox.receive(signed(body(type,status)))).state,'pending');assert.equal(ledger.size,3);
});
test('tampered raw body or timestamp and unsupported version cannot write',async()=>{
 const {inbox,calls}=harness(),event=signed(body());
 for(const change of [{rawBody:Buffer.from('{}')},{timestamp:'1798861200001'},{version:'2022-09-01'},{signature:'bad'}])await assert.rejects(inbox.receive({...event,...change}));
 assert.equal(calls.length,0);
});
test('forged or malformed reference, currency, and status rejected even if signed',async()=>{
 const {inbox,calls}=harness();
 for(const change of [{cf_payment_id:2222222222222222000},{payment_currency:'USD'},{payment_status:'FAILED'},{payment_amount:123.456}]){
 await assert.rejects(inbox.receive(signed(body('PAYMENT_SUCCESS_WEBHOOK','SUCCESS',change))),{status:400});}
 assert.equal(calls.length,0);
});
test('webhook success amount mismatch is only a pending signal, not fulfilment',async()=>{
 const {inbox,calls}=harness();assert.equal((await inbox.receive(signed(body('PAYMENT_SUCCESS_WEBHOOK','SUCCESS',{payment_amount:1})))).state,'pending');assert.equal(calls[0].args[7],100);
});
test('cannot configure live inbox',()=>{
 assert.throws(()=>createCashfreeSandboxWebhookInbox({query:async()=>{}},{environment:'production',accountRef,secret}),TypeError);
});

test('2023 notify_url and 2025 webhooks verify raw signature and semantically deduplicate',async()=>{
 const {inbox,ledger}=harness(),receipt=signed(body());
 assert.equal((await inbox.receive({...receipt,version:'2023-08-01'})).duplicate,false);
 assert.equal((await inbox.receive(receipt)).duplicate,true);
 assert.equal(ledger.size,1);
 await assert.rejects(inbox.receive({...receipt,version:'2023-08-01',signature:'bad'}),{status:401});
});
