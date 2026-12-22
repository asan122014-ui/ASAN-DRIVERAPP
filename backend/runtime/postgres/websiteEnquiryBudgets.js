import {createHmac,randomBytes} from 'node:crypto';

// This is an instance-local abuse guard, not identity verification.
// No forwarded address, raw phone, or durable pseudonym participates.
const windowDefaultMs=15*60*1000;
const message='Too many enquiries were submitted. Please wait and try again.';
const safeInt=(value,min,max)=>Number.isSafeInteger(value)&&value>=min&&value<=max;
const deny=(res,seconds)=>res.set('Retry-After',String(seconds)).status(429).json({success:false,message});

export function createWebsiteEnquiryBudgets({
 windowMs=windowDefaultMs,attemptLimit=240,submissionLimit=60,contactLimit=3,now=()=>performance.now(),
}={}){
 if(!safeInt(windowMs,1000,windowDefaultMs)||!safeInt(attemptLimit,1,1000)
  ||!safeInt(submissionLimit,1,attemptLimit)||!safeInt(contactLimit,1,submissionLimit))
  throw new TypeError('Invalid website enquiry budgets');
 const key=randomBytes(32),attempts=[],submissions=[],contacts=new Map();
 const wait=(first,at)=>Math.max(1,Math.ceil((first+windowMs-at)/1000));
 let lastAt=0;
 const clock=()=>{
  const at=now();
  if(!Number.isFinite(at)||at<0)throw new TypeError('Invalid website enquiry budget clock');
  lastAt=Math.max(lastAt,at);return lastAt;
 };
 function checkAttempt(){
  const at=clock();
  while(attempts.length&&attempts[0]<=at-windowMs)attempts.shift();
  if(attempts.length>=attemptLimit)return wait(attempts[0],at);
  attempts.push(at);return 0;
 }
 function checkContact(phone){
  if(typeof phone!=='string'||!/^[6-9]\d{9}$/.test(phone))throw new TypeError('Validated enquiry contact required');
  const at=clock();
  while(submissions.length&&submissions[0].at<=at-windowMs){
   const expired=submissions.shift(),bucket=contacts.get(expired.tag);
   bucket.shift();if(!bucket.length)contacts.delete(expired.tag);
  }
  if(submissions.length>=submissionLimit)return wait(submissions[0].at,at);
  const tag=createHmac('sha256',key).update(phone,'utf8').digest('hex');
  const bucket=contacts.get(tag)??[];
  if(bucket.length>=contactLimit)return wait(bucket[0],at);
  // Only admissions allocate state: at most submissionLimit contact tags/timestamps.
  bucket.push(at);contacts.set(tag,bucket);submissions.push({tag,at});return 0;
 }
 return Object.freeze({
  beforeBody(_req,res,next){const retry=checkAttempt();return retry?deny(res,retry):next();},
  allowContact(phone,res){const retry=checkContact(phone);if(retry){deny(res,retry);return false;}return true;},
 });
}