const fault=code=>Object.assign(new Error(code),{code});
const address=value=>typeof value==='string'&&value.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
export function createStagingEmailAdapter({apiKey,from,fetchEmail=fetch}){
 if(typeof apiKey!=='string'||!apiKey||typeof from!=='string'||!from||/[\r\n]/.test(from))throw fault('SQL_EMAIL_CONFIGURATION_INVALID');
 async function sendEmail(message,idempotencyKey,{signal}={}){
  if(!message||!Array.isArray(message.to)||message.to.length<1||message.to.length>10||message.to.some(value=>!address(value))||message.from!==from||typeof idempotencyKey!=='string'||!/^[-A-Za-z0-9_/.]{1,200}$/.test(idempotencyKey))throw fault('SQL_EMAIL_MESSAGE_INVALID');
  const response=await fetchEmail('https://api.resend.com/emails',{method:'POST',signal:signal??AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json','Idempotency-Key':idempotencyKey},body:JSON.stringify(message)});
  const result=await response.json().catch(()=>({}));
  if(!response.ok||typeof result.id!=='string'||!result.id.trim())throw fault('SQL_EMAIL_ACCEPTANCE_UNCONFIRMED');
  return result.id;
 }
 async function deliverOtp(input){
  if(!address(input?.email)||!/^\d{6}$/.test(input.code??'')||! /^[a-f0-9]{48}$/.test(input.challengeId??''))throw fault('SQL_OTP_MESSAGE_INVALID');
  const id=await sendEmail({from,to:[input.email],subject:'Your ASAN Rides verification code',text:`Your verification code is ${input.code}.\n\nIt expires shortly. Never share this code with anyone.`},'sql-otp/'+input.challengeId,{signal:input.signal});
  return {accepted:true,id};
 }
 return Object.freeze({sendEmail,deliverOtp});
}
