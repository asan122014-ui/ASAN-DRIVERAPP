import express from 'express';
import {randomBytes,randomUUID} from 'node:crypto';
import {createEnquiryRouter} from '../../routes/enquiryRoutes.js';
import {createWebsiteEnquiryBudgets} from './websiteEnquiryBudgets.js';
import {enquiryEmailRecipients,enquiryEmailSender,websiteEnquiryEmail} from '../../services/websiteEnquiryEmail.js';

const prefix='website-enquiry-';
const predicate='\"_id\" ~ '+ "'^website-enquiry-[a-f0-9]{24}$'";
const fail=code=>Object.assign(new Error(code),{code});
const expiryMs=12*60*60*1000;

export function planWebsiteEnquiries(env,{origins,send}={}){
 const mode=env.ASAN_PRODUCTION_WEBSITE_ENQUIRIES??'disabled';
 if(mode==='disabled')return Object.freeze({enabled:false});
 if(mode!=='enabled'||!origins?.includes('https://asanrides.com')||typeof send!=='function')
  throw fail('SQL_WEBSITE_ENQUIRY_CONFIGURATION_INVALID');
 return Object.freeze({enabled:true,send});
}

export async function assertWebsiteEnquiryAcl(pool){
 const columns={
  websiteenquiries:{INSERT:['_id','type','name','phone','area','school','pickupLocation','dropLocation','preferredTransport','vehicleType','vehicleNumber','experience','createdAt','updatedAt']},
  website_enquiry_email_queue:{INSERT:['_id','message','createdAt','availableAt'],SELECT:['_id','message','status','attempts','availableAt','createdAt','lease','leaseUntil'],UPDATE:['status','attempts','availableAt','lease','leaseUntil','sentAt','providerId','lastError','message']},
  admin_activity_events:{INSERT:['_id','collection','entity','operation','recordId','details','changedFields','occurredAt']},
 };
 const expected=Object.entries(columns).flatMap(([table,ops])=>Object.entries(ops).flatMap(([op,cols])=>cols.map(column=>({table,op,column}))));
 const q=await pool.query('SELECT coalesce(bool_and(has_column_privilege(current_user,format(\'asan_app.%I\',x."table"),x."column",x.op)),false) AS ready FROM jsonb_to_recordset($1::jsonb) x("table" text,op text,"column" text)',[JSON.stringify(expected)]);
 const {rows:[boundary]}=await pool.query(`SELECT
  NOT has_any_column_privilege(current_user,'asan_app.admin_email_outbox','SELECT,INSERT,UPDATE')
  AND NOT has_table_privilege(current_user,'asan_app.admin_email_outbox','DELETE,TRUNCATE')
  AND NOT has_table_privilege(current_user,'asan_app.website_enquiry_email_queue','DELETE,TRUNCATE,INSERT,SELECT,UPDATE')
  AND NOT has_table_privilege(current_user,'asan_app.websiteenquiries','INSERT,DELETE,TRUNCATE')
  AS ready`);
 if(q.rows[0]?.ready!==true||boundary?.ready!==true)throw fail('SQL_WEBSITE_ENQUIRY_ACL_REQUIRED');
}

export function mountWebsiteEnquiries(app,pool,{now=()=>new Date()}={}){
 const submit=async payload=>{
  const _id=randomBytes(12).toString('hex'),at=now();
  const {type,name,phone,area,school='',pickupLocation='',dropLocation='',preferredTransport='',vehicleType='',vehicleNumber='',experience=''}=payload;
  const notice=websiteEnquiryEmail({...payload,_id},at);
  const c=await pool.connect();
  try{
   await c.query('BEGIN');
   await c.query('INSERT INTO asan_app.websiteenquiries("_id",type,name,phone,area,school,"pickupLocation","dropLocation","preferredTransport","vehicleType","vehicleNumber",experience,"createdAt","updatedAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)',[_id,type,name,phone,area,school,pickupLocation,dropLocation,preferredTransport,vehicleType,vehicleNumber,experience,at]);
   await c.query('INSERT INTO asan_app.website_enquiry_email_queue("_id",message,"createdAt","availableAt") VALUES($1,$2::jsonb,$3,$3)',[prefix+_id,JSON.stringify(notice),at]);
   await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
  return {_id};
 };
 const routes=express();
 routes.disable('x-powered-by');
 // SQL intake uses aggregate/contact budgets, never an unverified forwarding header.
 routes.set('trust proxy',false);
 routes.use(createEnquiryRouter({submit,budget:createWebsiteEnquiryBudgets(),parseBody:express.json({limit:'64kb'})}));
 app.use('/api/enquiries',routes);
}

export function createWebsiteEnquirySupervisor(pool,{send,now=()=>new Date(),schedule=setTimeout,cancel=clearTimeout}={}){
 let closed=false,started=false,timer,active;
 async function run(){
  const at=now(),before=new Date(+at-expiryMs);
  await pool.query("UPDATE asan_app.website_enquiry_email_queue SET status='failed',message='{}',lease=NULL,\"leaseUntil\"=NULL,\"lastError\"='EMAIL_RETRY_WINDOW_EXPIRED' WHERE \"_id\" IN (SELECT \"_id\" FROM asan_app.website_enquiry_email_queue WHERE "+predicate+" AND status IN ('pending','processing') AND (\"createdAt\"<=$1 OR attempts>=10) AND (status='pending' OR \"leaseUntil\"<=$2) ORDER BY \"createdAt\" LIMIT 10 FOR UPDATE SKIP LOCKED)",[before,at]);
  const lease=randomUUID(),until=new Date(+at+120000);
  const {rows:[job]}=await pool.query("WITH next AS (SELECT \"_id\" FROM asan_app.website_enquiry_email_queue WHERE "+predicate+" AND (status='pending' OR (status='processing' AND \"leaseUntil\"<=$1)) AND \"availableAt\"<=$1 AND \"createdAt\">$2 AND attempts<10 ORDER BY \"availableAt\",\"_id\" LIMIT 1 FOR UPDATE SKIP LOCKED) UPDATE asan_app.website_enquiry_email_queue o SET status='processing',attempts=o.attempts+1,lease=$3,\"leaseUntil\"=$4 FROM next WHERE o.\"_id\"=next.\"_id\" RETURNING o.\"_id\",o.message,o.attempts",[at,before,lease,until]);
  if(!job)return false;
  const {subject,text,html}=job.message??{};
  let receipt,error;
  try{
   if([subject,text,html].some(x=>typeof x!=='string'||!x))throw Object.assign(Error('EMAIL_INVALID_PAYLOAD'),{retryable:false});
   const controller=new AbortController();
   let timeout;
   try{
    receipt=await Promise.race([
     Promise.resolve().then(()=>send({from:enquiryEmailSender,to:[...enquiryEmailRecipients],subject,text,html},'website-enquiry/'+job._id.slice(prefix.length),{signal:controller.signal})),
     new Promise((_,reject)=>{timeout=setTimeout(()=>{controller.abort();reject(Error('EMAIL_PROVIDER_TIMEOUT'));},20000);}),
    ]);
   }finally{clearTimeout(timeout);controller.abort();}
   if(typeof receipt!=='string'||!receipt.trim())throw Error('EMAIL_ACCEPTANCE_NOT_CONFIRMED');
  }catch(e){error=e;}
  const current=now();
  if(!error){
   await pool.query("UPDATE asan_app.website_enquiry_email_queue SET status='sent',\"sentAt\"=$3,\"providerId\"=$4,message='{}',lease=NULL,\"leaseUntil\"=NULL,\"lastError\"=NULL WHERE \"_id\"=$1 AND lease=$2 AND status='processing' AND \"leaseUntil\">$3",[job._id,lease,current,receipt]);
  }else{
   const retry=error.retryable!==false&&job.attempts<10;
   await pool.query("UPDATE asan_app.website_enquiry_email_queue SET status=$3,message=CASE WHEN $3='failed' THEN '{}'::jsonb ELSE message END,\"availableAt\"=$4,lease=NULL,\"leaseUntil\"=NULL,\"lastError\"='WEBSITE_ENQUIRY_DELIVERY_FAILED' WHERE \"_id\"=$1 AND lease=$2 AND status='processing' AND \"leaseUntil\">$5",[job._id,lease,retry?'pending':'failed',new Date(+current+Math.min(1800000,15000*2**Math.min(job.attempts,7))),current]);
  }
  return true;
 }
 function queue(ms){if(!closed){timer=schedule(tick,ms);timer?.unref?.();}}
 function tick(){
  if(closed||active)return;
  timer=undefined;
  active=run().then(found=>found?2000:10000,()=>{
   console.warn('Website enquiry delivery unavailable; queued submissions were retained.');
   return 30000;
  }).then(ms=>{active=undefined;queue(ms);});
  return active;
 }
 return Object.freeze({
  start(){if(!closed&&!started){started=true;queue(0);}},
  async stop(){closed=true;if(timer!==undefined)cancel(timer);await active;},
 });
}