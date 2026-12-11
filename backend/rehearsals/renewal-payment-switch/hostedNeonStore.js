import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {fixture,paymentSnapshotIsValid} from './paymentSwitch.js';
import {monthEnd} from './rules/paymentRules.js';

const runPattern=/^qa-[a-f0-9-]{36}$/;
const qaParentId='507f1f77bcf86cd799439011';
export const table='renewal_payment_probe.snapshots';
export const testHost='ep-tiny-shadow-ar4jleuv.c-4.us-west-2.aws.neon.tech';
export const testDB='asan_renewal_qa';
export const testRole='asan_payment_probe_run';
const walletFailure='Invalid fictional renewal snapshot';
const validTime=value=>typeof value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && new Date(value).toISOString()===value;

function safeSnapshot(row,runId){
  try {
    assert.equal(row.runId,runId);
    paymentSnapshotIsValid(row);
    const expected=fixture(runId);
    assert.ok(row.payment && /^[A-Za-z0-9_]{7,60}$/.test(row.payment.orderId));
    const standard={provider:'razorpay',environment:'sandbox',orderId:row.payment.orderId,amount:expected.booking.quote.totalMonthly};
    if(row.rev===1){
      expected.rev=1;
      expected.payment={...standard,status:'ACTIVE'};
    }else{
      assert.equal(row.rev,2);
      const {paidAt,paymentId}=row.payment;
      assert.ok(/^pay_[A-Za-z0-9]{1,50}$/.test(paymentId) && validTime(paidAt));
      expected.rev=2;
      expected.booking={...expected.booking,paidAt,serviceStartsAt:paidAt,serviceEndsAt:monthEnd(paidAt).toISOString(),status:'active'};
      expected.payment={...standard,status:'PAID',paymentId,paidAt};
      expected.receipt={bookingId:expected.booking.id,paymentId,orderId:standard.orderId,amountPaise:Math.round(standard.amount*100),currency:'INR',paidAt};
    }
    assert.ok(isDeepStrictEqual(row,expected));
    return expected;
  }catch{throw new RangeError(walletFailure);}
}

export function assertNeonTarget(raw){
  const url=new URL(raw);
  assert.ok((url.protocol==='postgresql:' || url.protocol==='postgres:') &&
    url.hostname===testHost && (!url.port || url.port==='5432') &&
    url.pathname==='/'+testDB && url.username===testRole &&
    url.password && !url.hash && url.searchParams.size===1 &&
    url.searchParams.get('sslmode')==='verify-full','Only the dedicated Neon QA database and login are allowed');
  return {host:testHost,port:5432,database:testDB,user:testRole,password:decodeURIComponent(url.password),
    ssl:{rejectUnauthorized:true},max:1,connectionTimeoutMillis:4000,statement_timeout:4500,idleTimeoutMillis:3000,
    application_name:'asan-renewal-payment-stage'};
}

const keys=(data,wanted)=>isDeepStrictEqual(Object.keys(data).sort(),wanted.sort());
export function createHostedStorage({query,allow}){
  return async (sample,input)=>{
    if(!allow() || String(sample?._id)!==qaParentId || sample?.email!=='parent.one@example.test')
      return {status:404,body:{success:false}};
    if(!input || typeof input!=='object' || Array.isArray(input) || typeof input.runId!=='string' || !runPattern.test(input.runId))
      return {status:400,body:{success:false}};
    const {runId,action}=input;
    try{
      if(action==='save' && keys(input,['runId','action','previous','row'])){
        const {previous}=input, row=safeSnapshot(input.row,runId);
        let result;
        if(previous===null && row.rev===1){
          result=await query('INSERT INTO '+table+' (run_id,rev,snapshot) VALUES ($1,$2,$3::jsonb) ON CONFLICT DO NOTHING RETURNING run_id',
            [runId,row.rev,JSON.stringify(row)]);
        }else if(previous===1 && row.rev===2){
          result=await query("UPDATE "+table+" SET rev=$2,snapshot=$3::jsonb WHERE run_id=$1 AND rev=1 AND snapshot #>> '{payment,orderId}'=$4 RETURNING run_id",
            [runId,row.rev,JSON.stringify(row),row.payment.orderId]);
        }else return {status:409,body:{success:false}};
        if(result.rows.length!==1)return {status:409,body:{success:false}};
        return {status:200,body:{success:true,data:null}};
      }
      if(!keys(input,['runId','action']))return {status:400,body:{success:false}};
      if(action==='cleanup'){
        await query('DELETE FROM '+table+' WHERE run_id=$1',[runId]);
        return {status:200,body:{success:true,data:null}};
      }
      if(action!=='load' && action!=='counts')return {status:400,body:{success:false}};
      const result=await query('SELECT snapshot FROM '+table+' WHERE run_id=$1',[runId]);
      const row=result.rows[0]?.snapshot??null;
      if(row)safeSnapshot(row,runId);
      const data=action==='load'?row:{bookings:Number(Boolean(row)),payments:Number(Boolean(row?.payment)),receipts:Number(Boolean(row?.receipt))};
      return {status:200,body:{success:true,data}};
    }catch(error){
      return {status:error.message===walletFailure?400:503,body:{success:false}};
    }
  }
}

export async function connectHostedNeon(){
  const opts=assertNeonTarget(process.env.ASAN_PAYMENT_NEON_QA_URL);
  const {Pool}=await import('pg');
  const pool=new Pool(opts);
  pool.on('error',()=>{}); // No credentials, order IDs, or database diagnostics in app logs.
  const query=(sql,params)=>pool.query(sql,params);
  const allow=()=>process.env.ASAN_HOSTED_STAGING==='1'&&process.env.ASAN_SPLIT_MODE==='backend'&&
    process.env.RENDER_EXTERNAL_URL?.replace(/\/$/,'')==='https://asan-parent-split-api.onrender.com'&&
    process.env.ASAN_PAYMENT_NEON_QA_ENABLED==='1';
  assert.ok(allow(),'This route is staging-only');
  return createHostedStorage({query,allow});
}
