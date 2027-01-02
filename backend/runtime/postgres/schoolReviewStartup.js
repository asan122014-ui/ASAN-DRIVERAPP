import {parseInstituteReviewRecipients,createInstituteRequestMailer} from '../../persistence/postgres/instituteRegistrationReview.js';
import {verifyInstituteBridgeHistory} from './instituteBridgeLedger.js';

const fail=code=>Object.assign(new Error(code),{code});
const columns=Object.freeze({
 institute_self_signup_claims:{SELECT:['school_reference','school_name_key','owner_email','institute_id'],INSERT:['school_reference','school_name_key','owner_email','institute_id','created_at']},
 institute_registration_requests:{
  SELECT:['id','school_reference','school_name','school_name_key','contact_name','email','campus','state','created_at','decided_at','approved_until'],
  INSERT:['id','school_reference','school_name','school_name_key','contact_name','email','campus','created_at'],
  UPDATE:['state','decided_by','decided_at','decision_note','approved_until']},
 institute_registration_mail_outbox:{SELECT:['request_id','status','created_at'],INSERT:['request_id','created_at'],UPDATE:['status','claimed_at','provider_id']}
});
export function planSchoolReview(env,{email,from}={}){
 const mode=env.ASAN_SCHOOL_REVIEW??'disabled',mail=env.ASAN_SCHOOL_REVIEW_MAIL??'disabled';
 if(!['enabled','disabled'].includes(mode)||!['enabled','disabled'].includes(mail)||mode==='disabled'&&mail==='enabled')throw fail('SQL_SCHOOL_REVIEW_FLAGS_INVALID');
 if(mode==='disabled')return Object.freeze({enabled:false,mailEnabled:false});
 if(mode==='enabled'&&[env.ASAN_PRODUCTION_INSTITUTE_INVITATIONS,env.ASAN_PRODUCTION_INSTITUTE_STAFF_INVITATIONS].some(value=>value!==undefined&&value!=='disabled'))throw fail('SQL_SCHOOL_REVIEW_UNVERIFIED_INVITATIONS_HELD');
 if(mail==='disabled')return Object.freeze({enabled:true,mailEnabled:false});
 const emails=env.ASAN_SCHOOL_REVIEW_NOTIFY_EMAILS;
 try{parseInstituteReviewRecipients(emails);}catch{throw fail('SQL_SCHOOL_REVIEW_MAIL_CONFIGURATION_INVALID');}
 if(typeof from!=='string'||!from||typeof email?.sendEmail!=='function')throw fail('SQL_SCHOOL_REVIEW_MAIL_CONFIGURATION_INVALID');
 return Object.freeze({enabled:true,mailEnabled:true,mailer:Object.freeze({notificationEmails:emails,async deliver(message){
  const id=await email.sendEmail({from,to:message.to,subject:message.subject,text:message.text},message.idempotencyKey,{signal:message.signal});
  return {accepted:true,id};
 }})});
}
export async function assertSchoolReviewAcl(pool){
 const c=await pool.connect();
 try{
  await c.query('BEGIN READ ONLY');
  const identity=(await c.query("SELECT current_database()='asanrides_prod' AND current_user='asanrides_prod_app' AS ready")).rows[0];
  if(identity?.ready!==true)throw fail('SQL_SCHOOL_REVIEW_WRONG_DATABASE_ROLE');
  const history=(await c.query('SELECT name,ordinal,digest FROM asan_app.runtime_migrations ORDER BY ordinal')).rows;
  if(!['school-review-14','checkout-15','school-offers-16','institute-enrollment-documents-17','website-enquiries-18','direct-school-offers-19','parent-child-deletion-20','daily-ride-attendance-21','nearby-captain-dispatch-22','manual-wallet-23','school-renewals-24','cashfree-25'].includes(await verifyInstituteBridgeHistory(history)))throw fail('SQL_SCHOOL_REVIEW_MIGRATION_REQUIRED');
  const expected=Object.entries(columns).flatMap(([table,ops])=>Object.entries(ops).flatMap(([op,names])=>names.map(column=>({table,op,column}))));
  const result=(await c.query(`WITH expected AS
   (SELECT "table",op,"column" FROM jsonb_to_recordset($1::jsonb) AS m("table" text,op text,"column" text)),
   objects AS (SELECT DISTINCT "table",to_regclass(format('asan_app.%I',"table")) AS oid FROM expected),
   actual AS (
     SELECT o."table",p.op,a.attname::text AS "column" FROM objects o JOIN pg_attribute a ON a.attrelid=o.oid
     CROSS JOIN (VALUES('SELECT'),('INSERT'),('UPDATE')) p(op)
     WHERE a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(current_user,o.oid,a.attnum,p.op)
   )
   SELECT NOT EXISTS ((SELECT * FROM expected EXCEPT SELECT * FROM actual) UNION ALL (SELECT * FROM actual EXCEPT SELECT * FROM expected))
    AND NOT EXISTS(SELECT 1 FROM objects WHERE oid IS NULL OR
      has_table_privilege(current_user,oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES'))
    AND NOT has_schema_privilege(current_user,'asan_app','CREATE') AS ready`,[JSON.stringify(expected)])).rows[0];
  if(result?.ready!==true)throw fail('SQL_SCHOOL_REVIEW_ACL_REQUIRED');
  await c.query('ROLLBACK');
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
export function createSchoolReviewSupervisor(pool,plan,{schedule=setTimeout,cancel=clearTimeout}={}){
 if(plan?.enabled!==true||plan.mailEnabled!==true)throw fail('SQL_SCHOOL_REVIEW_MAIL_HELD');
 const run=createInstituteRequestMailer(pool,plan.mailer);
 let active,timer,started=false,closed=false;
 function queue(delay){if(!closed){timer=schedule(tick,delay);timer?.unref?.();}}
 function tick(){
  if(closed||active)return;
  timer=undefined;
  active=Promise.resolve().then(run).then(result=>result==='uncertain'?30000:5000,()=>30000)
   .then(delay=>{active=undefined;queue(delay);});
  return active;
 }
 return Object.freeze({
  start(){if(!started&&!closed){started=true;queue(0);}},
  async stop(){closed=true;if(timer!==undefined){cancel(timer);timer=undefined;}await active;}
 });
}
