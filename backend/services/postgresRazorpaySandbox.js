import {createHmac, timingSafeEqual} from 'node:crypto';

// Each entry point pins its credential type. Neither loads credentials or retries writes.
export function createPostgresRazorpaySandbox(options) {
 return createRazorpayAdapter('sandbox', options);
}
export function createPostgresRazorpayLive(options) {
 return createRazorpayAdapter('production', options);
}
function createRazorpayAdapter(environment,{keyId,keySecret,fetchImpl=fetch,timeoutMs=8000}={}) {
 const live=environment==='production';
 const keyPattern=live?/^rzp_live_[A-Za-z0-9]+$/:/^rzp_test_[A-Za-z0-9]+$/;
 if(!keyPattern.test(keyId??'')||typeof keySecret!=='string'||!keySecret.trim()||typeof fetchImpl!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)throw TypeError('Razorpay credentials must match the selected mode and use bounded transport');
 const authorization='Basic '+Buffer.from(keyId+':'+keySecret).toString('base64');
 const fail=()=>Object.assign(new Error('Payment evidence is unavailable; review before retrying.'),{code:live?'LIVE_GATEWAY_HELD':'SANDBOX_GATEWAY_HELD',status:503});
 const validOrder=id=>typeof id==='string'&&/^order_[A-Za-z0-9]{1,80}$/.test(id);
 async function request(path,{signal,body}={}){
  try{
   const bounded=signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs);
   const response=await fetchImpl('https://api.razorpay.com/v1/'+path,{method:body?'POST':'GET',redirect:'error',signal:bounded,headers:{Authorization:authorization,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
   if(!response.ok)throw fail();
   return await response.json();
  }catch{throw fail();}
 }
 function order(value){
  if(!value||value.entity!=='order'||!validOrder(value.id)||value.currency!=='INR'||!Number.isSafeInteger(value.amount)||value.amount<100||typeof value.receipt!=='string'||!['created','attempted','paid'].includes(value.status))throw fail();
  return Object.fromEntries(['id','amount','currency','receipt','status'].map(k=>[k,value[k]]));
 }
 return Object.freeze({
  async createOrder({amount,currency,receipt,partial_payment,signal}={}){
   if(!Number.isSafeInteger(amount)||amount<100||currency!=='INR'||typeof receipt!=='string'||!/^[A-Za-z0-9_]{1,40}$/.test(receipt)||partial_payment!==false)throw TypeError('Valid server-owned INR order required');
   const result=order(await request('orders',{signal,body:{amount,currency,receipt,partial_payment:false}}));
   if(result.amount!==amount||result.receipt!==receipt||result.status!=='created')throw fail();
   return {verified:true,environment,order:result};
  },
  async inspectOrder({orderId,signal}={}){
   if(!validOrder(orderId))throw TypeError('Valid order reference required');
   const result=order(await request('orders/'+orderId,{signal}));
   if(result.id!==orderId)throw fail();
   const collection=await request('orders/'+orderId+'/payments',{signal});
   if(collection?.entity!=='collection'||!Array.isArray(collection.items)||collection.items.length>100||collection.count!==collection.items.length)throw fail();
   const payments=collection.items.map(p=>{
    if(p?.entity!=='payment'||!/^pay_[A-Za-z0-9]{1,80}$/.test(p.id??'')||p.order_id!==orderId||p.currency!=='INR'||!Number.isSafeInteger(p.amount)||p.amount<0||!['created','authorized','captured','refunded','failed'].includes(p.status)||p.status==='captured'&&(p.captured!==true||p.amount_refunded!==0)||p.status==='refunded'||(p.amount_refunded??0)!==0)throw fail();
    return Object.fromEntries(['id','order_id','currency','amount','status'].map(k=>[k,p[k]]));
   });
   return {verified:true,environment,order:result,payments};
  },
  async verifyCheckoutSignature({orderId,paymentId,signature}={}){
   if(!validOrder(orderId)||!/^pay_[A-Za-z0-9]{1,80}$/.test(paymentId??'')||typeof signature!=='string'||signature.length!==64||/[^a-fA-F0-9]/.test(signature))return false;
   const expected=createHmac('sha256',keySecret).update(orderId+'|'+paymentId).digest();
   return timingSafeEqual(expected,Buffer.from(signature,'hex'));
  }
 });
}
