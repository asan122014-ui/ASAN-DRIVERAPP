import test from 'node:test';
import assert from 'node:assert/strict';
import {makeOtpEmail} from '../runtime/postgres/otpEmailTemplate.js';
import {createStagingEmailAdapter} from '../runtime/postgres/email.js';

const code='012345',challengeId='a'.repeat(48),from='ASAN Rides <verify@example.invalid>',email='preview@example.invalid';
const cases=[
 ['parent_login','ASAN Rides','Sign in securely'],
 ['parent_register','ASAN Rides','Verify your email'],
 ['driver_login','Asanrides Captain','Sign in securely'],
 ['driver_register','Asanrides Captain','Verify your email'],
 ['parent_email_current','ASAN Rides','Confirm your email change'],
 ['parent_email_new','ASAN Rides','Verify your new email'],
 ['parent_close_account','ASAN Rides','Confirm account closure'],
 ['admin-login','ASAN Rides','Sign in securely'],
 ['institute_invite_signup','ASAN Rides','Verify your email'],
 ['institute_request_email','ASAN Rides','Verify your email'],
 ['institute_self_signup','ASAN Rides','Verify your email'],
];
for(const [purpose,brand,title] of cases)test('branded '+purpose+' with safe copyable code',()=>{
 const m=makeOtpEmail({code,purpose});
 assert.ok(m.subject.startsWith(brand+' | '));
 assert.equal(m.subject.includes(code),false);
 assert.ok(m.html.includes(title));
 assert.ok(m.text.includes('Your verification code is '+code+'.'));
 assert.match(m.html,/<span>012345<\/span>/);
 assert.equal(m.html.match(/012345/g)?.length,1);
 assert.match(m.html,/Copy code if your email app offers it/);
 assert.match(m.html,/Never share this code/);
 assert.doesNotMatch(m.html,/<script|onclick=|<form|https?:[^"\s]*012345/i);
 assert.deepEqual(m,makeOtpEmail({code,purpose}));
 assert.ok(m.html.includes(purpose.startsWith('driver_')?'ASAN_Captain_Logo_Final.png':'parent.asanrides.com/Logo.png'));
});
test('unrecognized purpose uses safe generic template, never echoes input',()=>{
 for(const purpose of ['<img src=x onerror=alert(1)>','__proto__','constructor',undefined]){
  const m=makeOtpEmail({code,purpose}); assert.match(m.html,/Verify your identity/);
  assert.doesNotMatch(m.html,/onerror=|__proto__|constructor/);
 }
});
test('invalid codes are rejected before delivery',()=>{
 for(const code of ['12345','1234567','<img>',123456,null,'012 345'])assert.throws(()=>makeOtpEmail({code,purpose:'driver_login'}),/SQL_OTP_MESSAGE_INVALID/);
});
test('Resend adapter preserves exact recipient, sender, idempotency, abort signal, and provider receipt',async()=>{
 const captured=[];const signal=new AbortController().signal;
 const adapter=createStagingEmailAdapter({apiKey:'mock-key',from,fetchEmail:async(url,request)=>{captured.push({url,request});return {ok:true,json:async()=>({id:'fake-accepted'})};}});
 assert.deepEqual(await adapter.deliverOtp({email,challengeId,code,purpose:'driver_register',signal}),{accepted:true,id:'fake-accepted'});
 assert.equal(captured.length,1);const {url,request}=captured[0];const body=JSON.parse(request.body);
 assert.equal(url,'https://api.resend.com/emails'); assert.equal(request.signal,signal);
 assert.equal(request.headers['Idempotency-Key'],'sql-otp/'+challengeId);
 assert.equal(body.from,from);assert.deepEqual(body.to,[email]);
 assert.match(body.html,/<span>012345<\/span>/);assert.match(body.text,/012345/);
 assert.equal(JSON.stringify(body).includes(challengeId),false);
});
test('provider failure still rejects and invalid input does not send',async()=>{
 let count=0;const adapter=createStagingEmailAdapter({apiKey:'mock-key',from,fetchEmail:async()=>{count++;return {ok:false,json:async()=>({})};}});
 await assert.rejects(adapter.deliverOtp({email,challengeId,code:'bad',purpose:'driver_login'}),/SQL_OTP_MESSAGE_INVALID/);assert.equal(count,0);
 await assert.rejects(adapter.deliverOtp({email,challengeId,code,purpose:'driver_login'}),/SQL_EMAIL_ACCEPTANCE_UNCONFIRMED/);assert.equal(count,1);
});
test('other transactional email body remains unchanged',async()=>{
 let received;const adapter=createStagingEmailAdapter({apiKey:'mock-key',from,fetchEmail:async(url,request)=>{received=JSON.parse(request.body);return{ok:true,json:async()=>({id:'mock'})};}});
 const data={from,to:[email],subject:'Unrelated notification',text:'Unchanged'};
 assert.equal(await adapter.sendEmail(data,'other/email'),'mock');assert.deepEqual(received,data);
});
