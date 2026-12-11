import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {fixture,fixtureId,createPaymentSwitch,razorpayTestProvider} from './paymentSwitch.js';
import {openMongo,openPg} from './fixtureStores.js';
import {hostedQaStore} from './hostedStageClient.js';

const hosted=process.argv.includes('--hosted-neon');

const id=fixtureId(),base='/'+randomBytes(24).toString('hex'),csrf=randomBytes(24).toString('hex');
let mongo,pg,server,gateway,flow,verified=false;
const esc=value=>String(value).replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const nonce=()=>randomBytes(20).toString('base64url');
const hidden='<input type="hidden" name="csrf" value="'+csrf+'">';
const form=(action,body)=>'<form method="post" autocomplete="off" action="'+base+'/'+action+'">'+hidden+body+'</form>';
const button=(action,text)=>form(action,'<button type="submit">'+esc(text)+'</button>');
const document=(title,body,head='')=>'<!doctype html><html lang="en"><meta charset="utf-8"><title>'+esc(title)+'</title>'+head+'<body><h1>'+esc(title)+'</h1>'+body+'</body></html>';
const link='<p><a href="'+base+'">Back to rehearsal status</a></p>';

async function submitted(req){
  if(!(req.headers['content-type']??'').startsWith('application/x-www-form-urlencoded'))return null;
  let data='';
  for await(const chunk of req){data+=chunk;if(data.length>1600)return null;}
  const params=new URLSearchParams(data);
  const check=params.get('csrf')??'';
  return /^[a-f0-9]{48}$/.test(check)&&timingSafeEqual(Buffer.from(check),Buffer.from(csrf))?params:null;
}
function statusPage(state){
  const {database,row}=state;
  const paid=row.payment?.status==='PAID';
  let body='<p>'+(hosted?'Private Render staging with Neon; the source and rollback use local scratch MongoDB.':'Local staging only.')+' Fictional renewal; no real charge, notifications or trips.</p>';
  body+='<p>Active test database: <strong>'+esc(database==='postgres'?'PostgreSQL':'MongoDB')+'</strong></p>';
  body+='<p>Booking: <strong>'+esc(row.booking.status)+'</strong>. Payment: <strong>'+esc(row.payment?.status??'not started')+'</strong>. Receipts: '+(row.receipt?1:0)+'.</p>';
  if(!row.payment)body+=button('create','Create one Razorpay Test Mode order');
  else if(!paid&&database==='mongo')body+=button('switch','Switch to PostgreSQL before completing checkout');
  else if(!paid&&database==='postgres')body+='<p><a href="'+base+'/checkout" target="_blank" rel="noopener">Open Razorpay Test Mode checkout</a></p>'+button('recover','Check for captured payment (no browser callback)');
  else if(paid&&database==='postgres')body+=button('rollback','Reconcile and switch back to MongoDB');
  else if(verified)body+='<p><strong>Verified:</strong> One paid renewal and one receipt survived the switch back.</p>'+button('finish','Close and clear the local test databases');
  return document('ASAN renewal payment rehearsal',body+button('cancel','Close this test without completing it'));
}
function checkoutPage(state,n){
  const {row,database}=state;
  assert.ok(database==='postgres'&&row.payment?.status==='ACTIVE','Checkout can open only after the local database switch');
  const opt={key:gateway.keyId,order_id:row.payment.orderId,amount:Math.round(row.payment.amount*100),currency:'INR',name:'ASAN QA only',
    description:'Fictional renewal - no real charge',retry:{enabled:false}};
  const script='<script src="https://checkout.razorpay.com/v1/checkout.js"></script><script nonce="'+n+'">const opts='+JSON.stringify(opt).replace(/</g,'\\u003c')+';opts.handler=function(){document.getElementById("result").textContent="Checkout finished. Close this tab and use Check for captured payment in the rehearsal.";}; document.getElementById("pay").onclick=function(){new Razorpay(opts).open();};</script>';
  return document('Razorpay Test Mode checkout','<p>Sandbox only. Confirm the mock payment screen and do not use real payment credentials.</p><button id="pay" type="button">Open test payment form</button><p id="result" role="status"></p>'+script+link);
}
try{
  if(!hosted)pg=await openPg(id);
  mongo=await openMongo(id,process.env.ASAN_TEST_MONGOD??'');
  await mongo.save(null,fixture(id));
  server=createServer(async(req,res)=>{
    const n=nonce();
    const reply=(code,html)=>{
      res.writeHead(code,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
        'x-frame-options':'DENY','content-security-policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; script-src 'nonce-"+n+"' https://checkout.razorpay.com; frame-src https://*.razorpay.com; connect-src https://*.razorpay.com; img-src https://*.razorpay.com data:; style-src 'unsafe-inline' https://*.razorpay.com"});res.end(html);
    };
    if(req.headers.host!=='127.0.0.1:'+server.address().port||!(req.url===base||req.url.startsWith(base+'/')))return reply(404,'Not found');
    try{
      if(req.method==='GET'&&req.url===base){
        if(flow)return reply(200,statusPage(await flow.state()));
        return reply(200,document('Connect Razorpay Test Mode','<p>Never enter a Live Mode key. The local test keeps these values in memory only.</p>'+
          form('connect','<label>Test Key ID <input name="keyid" autocomplete="off" required maxlength="100"></label><br><label>Test Key Secret <input name="secret" type="password" autocomplete="off" required maxlength="200"></label><br>'+(hosted?'<label>Render staging access key <input type="password" name="stage" autocomplete="off" maxlength="64" required></label><br>':'')+'<button type="submit">Connect test keys</button>')+button('cancel','Close this test without connecting')));
      }
      if(req.method==='GET'&&req.url===base+'/checkout'&&flow)return reply(200,checkoutPage(await flow.state(),n));
      if(req.method!=='POST')return reply(404,'Not found');
      const fields=await submitted(req);
      if(!fields)return reply(403,'Private test form required.');
      const action=req.url.slice(base.length+1);
      if(action==='cancel'){
        reply(200,document('Rehearsal stopped','<p>The isolated local databases are closing.</p>'));
        server.close();return;
      }
      if(action==='connect'&&!flow){
        try{gateway=razorpayTestProvider({keyId:fields.get('keyid'),keySecret:fields.get('secret')});}
        finally{fields.delete('secret');}
        if(hosted){
          try{pg=await hostedQaStore({runId:id,accessKey:fields.get('stage')});}
          finally{fields.delete('stage');}
        }
        flow=createPaymentSwitch({mongo,postgres:pg,gateway});
        return reply(200,statusPage(await flow.state()));
      }
      if(!flow)return reply(403,'Test Mode is not connected');
      const before=await flow.state();
      if(action==='create'&&before.database==='mongo')await flow.beginCheckout();
      else if(action==='switch'&&before.database==='mongo'&&before.row.payment?.status==='ACTIVE')await flow.switchTo('postgres');
      else if(action==='recover'&&before.database==='postgres')await flow.recover();
      else if(action==='rollback'&&before.database==='postgres'&&before.row.payment?.status==='PAID'){
        assert.deepEqual(await pg.rowCounts(),{bookings:1,payments:1,receipts:1});
        await flow.switchTo('mongo');
        assert.deepEqual((await flow.recover()).receipt,before.row.receipt);
        assert.deepEqual(await mongo.rowCounts(),{bookings:1,payments:1,receipts:1});
        verified=true;console.log('Razorpay Test Mode: captured, reconciled and switched back. One paid renewal, one receipt. No browser callback.');
      }else if(action==='finish'&&verified){
        reply(200,document('Rehearsal complete','<p>The isolated local databases are closing.</p>'));
        server.close();return;
      }else return reply(409,document('Step not available',link));
      return reply(200,statusPage(await flow.state()));
    }catch(error){
      // Do not emit provider credentials, transaction identifiers or response bodies.
      const safe=/^(Razorpay Test Mode request did not succeed \(HTTP [0-9]+\)|The hosted Neon test route returned HTTP [0-9]+|Invalid Render staging access|Could not request the fictional staging login|Fictional staging login did not complete|Unexpected redirect from QA|The operation was aborted due to timeout|fetch failed)$/; const known=safe.test(error.message)?error.message:'The step could not be verified.';
      return reply(409,document('Test step stopped','<p>'+esc(known)+'</p>'+link));
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  console.log('Private one-time payment rehearsal at http://127.0.0.1:'+server.address().port+base);
  const expiry=setTimeout(()=>server.close(),18*60_000);
  try{await once(server,'close');}finally{clearTimeout(expiry);}
  process.exitCode=verified?0:2;
}finally {
  flow=null;gateway=null;
  const closings=await Promise.allSettled([mongo?.close(),pg?.close()]);
  if(closings.some(result=>result.status==='rejected')){process.exitCode=3;console.log('Rehearsal cleanup could not be verified.');}
  else if(hosted && pg)console.log('Hosted synthetic rows removed and confirmed empty.');
}
