import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';

const textId=/^[A-Za-z0-9]+$/;
const testKey=/^rzp_test_[A-Za-z0-9]+$/;
const orderPattern=/^order_[A-Za-z0-9]+$/;

export function testGateway(keyId,secret,send=fetch){
  assert.match(keyId,testKey);
  assert.ok(typeof secret==='string'&&secret.length>=10&&secret.length<=160,'Razorpay Test Mode secret required');
  const auth='Basic '+Buffer.from(keyId+':'+secret).toString('base64');
  let orderId='',created=false;
  async function api(suffix='',body){
    const r=await send('https://api.razorpay.com/v1/orders'+suffix,{method:body?'POST':'GET',
      headers:{authorization:auth,...(body?{'content-type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{}),credentials:'omit',redirect:'error',signal:AbortSignal.timeout(14000)});
    if(!r.ok)throw Error('Razorpay Test Mode returned HTTP '+r.status);
    return r.json();
  }
  const path=id=>{assert.ok(orderId&&orderId===id&&orderPattern.test(id),'The QA client can only read its own single test order');return '/'+id;};
  return {keyId,keySecret:secret,client:{orders:{
    async create(payload){
      assert.ok(!created,'One Test Mode order is allowed');created=true;
      assert.ok(Number.isSafeInteger(payload.amount)&&payload.amount>=100&&payload.amount<=200000,'Use a small sandbox booking price');
      assert.equal(payload.currency,'INR');assert.equal(payload.partial_payment,false);
      assert.match(payload.receipt,/^asan_[a-f0-9]{24}_1$/);
      const order=await api('',payload);assert.match(order.id,orderPattern);orderId=order.id;return order;
    },
    fetch:id=>api(path(id)),fetchPayments:id=>api(path(id)+'/payments'),
  },payments:{refund(){throw Error('Refunds and payouts disabled in this QA session');}}}};
}

export async function startPaymentFixture(){
  const root='/'+randomBytes(24).toString('hex');
  const csrf=randomBytes(24).toString('hex');
  let options=null, phase='start', resolveKeys, resolveCapture, timeout;
  const keys=new Promise(resolve=>{resolveKeys=resolve;});
  const captured=new Promise(resolve=>{resolveCapture=resolve;});
  const finish=()=>{clearTimeout(timeout);resolveKeys(null);resolveCapture(false);server.close();};
  const html=(title,content)=>'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+title+'</title><h1>'+title+'</h1>'+content;
  const form=(path,content)=>'<form method="post" autocomplete="off" action="'+root+path+'"><input type="hidden" name="csrf" value="'+csrf+'">'+content+'</form>';
  const button=(path,label)=>form(path,'<button type="submit">'+label+'</button>');
  const server=createServer(async(req,res)=>{
    const n=randomBytes(16).toString('hex');
    const reply=(status,title,body='')=>{
      res.writeHead(status,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-frame-options':'DENY',
        'content-security-policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; script-src 'nonce-"+n+"' https://checkout.razorpay.com; frame-src https://*.razorpay.com; connect-src https://*.razorpay.com; img-src https://*.razorpay.com data:; style-src 'unsafe-inline' https://*.razorpay.com"});
      res.end(html(title,body));
    };
    try{
      if(req.headers.host!=='127.0.0.1:'+server.address().port)return reply(404,'Not found');
      if(![root,root+'/connect',root+'/checkout',root+'/recover',root+'/stop'].includes(req.url))return reply(404,'Not found');
      if(req.method==='GET'&&req.url===root){
        if(phase==='start')return reply(200,'Connect ASAN payment QA',
          '<p>Private Test Mode only. Use the temporary staging database password and test key.</p>'+form('/connect',
            '<label>Temporary Neon QA password <input name="pg" type="password" autocomplete="off" required maxlength="64"></label><br>'+
            '<label>Razorpay Test Key ID <input name="key" autocomplete="off" required maxlength="100"></label><br>'+
            '<label>Razorpay Test Key Secret <input name="secret" type="password" autocomplete="off" required maxlength="160"></label><br>'+
            '<button>Connect test credentials</button>')+button('/stop','Stop test'));
        if(phase==='checkout')return reply(200,'ASAN Test Mode order ready',
          '<p>Complete one mock checkout, close the checkout tab, then use Recover test payment here.</p>'+
          '<a href="'+root+'/checkout" target="_blank" rel="noopener noreferrer">Open private sandbox checkout</a>'+
          button('/recover','Recover test payment')+button('/stop','Stop test'));
        return reply(200,phase==='recovery'?'Checking the captured payment':'Preparing the isolated test order',
          '<p>No real charge or live ASAN connection.</p><a href="'+root+'">Refresh test progress</a>'+button('/stop','Stop test'));
      }
      if(req.method==='GET'&&req.url===root+'/checkout'&&phase==='checkout'){
        return reply(200,'ASAN Razorpay Test Mode checkout',
          '<p>Use only the mock bank. No real payment credentials.</p><button id="pay" type="button">Open test payment form</button>'+
          '<p id="result" role="status"></p><script src="https://checkout.razorpay.com/v1/checkout.js"></script><script nonce="'+n+'">const opts='+
          JSON.stringify(options).replace(/</g,'\\u003c')+
          ';opts.handler=function(){document.getElementById("result").textContent="Sandbox checkout complete. Close this tab, then recover the test payment.";};'+
          'document.getElementById("pay").onclick=function(){new Razorpay(opts).open();};</script>');
      }
      if(req.method!=='POST'||!String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded'))return reply(405,'Not allowed');
      let body='';for await(const chunk of req){body+=chunk;if(body.length>850)return reply(413,'Request too large');}
      const fields=new URLSearchParams(body);body='';
      const sent=fields.get('csrf')??'';
      if(!/^[a-f0-9]{48}$/.test(sent)||!timingSafeEqual(Buffer.from(sent),Buffer.from(csrf)))return reply(403,'Private QA form required');
      if(req.url===root+'/stop'){reply(200,'Test stopped');finish();return;}
      if(req.url===root+'/connect'&&phase==='start'){
        const password=fields.get('pg')??'', key=fields.get('key')??'', secret=fields.get('secret')??'';
        if(!/^[a-f0-9]{64}$/.test(password)||!testKey.test(key)||!/^[A-Za-z0-9_-]{10,160}$/.test(secret))return reply(400,'Use only temporary QA credentials');
        const gateway=testGateway(key,secret);
        fields.delete('pg');fields.delete('secret');phase='waiting';
        reply(200,'Preparing the isolated test order','<p>Run the six checks first, then refresh this private test page.</p><a href="'+root+'">Refresh test progress</a>');
        resolveKeys({password,gateway});return;
      }
      if(req.url===root+'/recover'&&phase==='checkout'){
        phase='recovery';options=null;reply(200,'Checking the captured payment','The app is checking Razorpay order status without a checkout callback.');
        resolveCapture(true);return;
      }
      reply(409,'This test step is not available');
    }catch{if(!res.headersSent)reply(500,'The private fixture could not proceed');else res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  timeout=setTimeout(finish,12*60_000);
  const url='http://127.0.0.1:'+server.address().port+root;
  return {keys,url,finish,async completeCheckout(order){
    assert.equal(phase,'waiting');assert.match(order.keyId,testKey);assert.match(order.order_id,orderPattern);
    assert.equal(order.currency,'INR');assert.ok(Number.isSafeInteger(order.amount)&&order.amount>=100);
    options={key:order.keyId,order_id:order.order_id,amount:order.amount,currency:order.currency,name:'ASAN Rides Test Mode',
      description:'Fictional School monthly ride',prefill:{contact:'9999999999',email:'asan-payment-qa@example.com'},retry:{enabled:false}};
    phase='checkout';
    console.log('The private checkout is ready for one mock bank payment.');
    assert.equal(await captured,true,'The test checkout expired before recovery.');
  }};
}
