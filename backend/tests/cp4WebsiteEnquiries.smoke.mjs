import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {startProductionPostgres} from '../runtime/postgres/runtime.js';
import {instituteBridgeManifest,verifyInstituteBridgeHistory} from '../runtime/postgres/instituteBridgeLedger.js';
import {assertWebsiteEnquiryAcl,planWebsiteEnquiries} from '../runtime/postgres/websiteEnquiries.js';
import {enquiryEmailRecipients,enquiryEmailSender} from '../services/websiteEnquiryEmail.js';

const modulePath=process.env.ASAN_REHEARSAL_PGLITE;
if(!modulePath)throw Error('Set ASAN_REHEARSAL_PGLITE to an installed local PGlite entrypoint.');
const {PGlite}=await import(pathToFileURL(modulePath).href);
const origin='https://asanrides.com',flags={ASAN_PRODUCTION_WEBSITE_ENQUIRIES:'enabled'};
const paymentEnv={ASAN_PRODUCTION_DATABASE:'asanrides_prod',ASAN_LIVE_PAYMENTS:'disabled',ASAN_LIVE_PAYMENT_RECOVERY:'disabled'};
const grants={
 websiteenquiries:{INSERT:['_id','type','name','phone','area','school','pickupLocation','dropLocation','preferredTransport','vehicleType','vehicleNumber','experience','createdAt','updatedAt']},
 admin_activity_events:{INSERT:['_id','collection','entity','operation','recordId','details','changedFields','occurredAt']},
 website_enquiry_email_queue:{INSERT:['_id','message','createdAt','availableAt'],SELECT:['_id','message','status','attempts','availableAt','createdAt','lease','leaseUntil'],UPDATE:['status','attempts','availableAt','lease','leaseUntil','sentAt','providerId','lastError','message']},
};
const parent={parentName:'Synthetic Guardian',phone:'9876500001',school:'Synthetic School <review>',area:'Synthetic Area',pickup:'Synthetic Pick',drop:'Synthetic Drop',vehicle:'van'};
const driver={name:'Synthetic Captain',phone:'9876500002',area:'Synthetic Area',vehicleType:'auto',vehicleNumber:'TS00AA0000',experience:'3-5'};

test('production route, CORS, least-privilege SQL, durable mail, rollback and contact isolation behind one peer',async()=>{
 const db=new PGlite(), sent=[], timers=[];
 let live;
 const saved=Object.fromEntries(['ASAN_POSTGRES_CUTOVER','RENDER','IS_PULL_REQUEST','PORT'].map(k=>[k,process.env[k]]));
 Object.assign(process.env,{ASAN_POSTGRES_CUTOVER:'enabled',RENDER:'true',IS_PULL_REQUEST:'false',PORT:'24672'});
 const pool={query:(q,args)=>db.query(q,args),connect:async()=>({...pool,release(){}}),end:async()=>{}};
 const localize=sql=>sql.replace(/(current_database\(\)\s*<>\s*)'asanrides_prod'/g,"$1'template1'")
  .replace(/ OR NOT coalesce\(\(SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid\(\)\),false\)/g,'')
  .replace(/ OR NOT EXISTS\(SELECT 1 FROM pg_stat_ssl WHERE pid=pg_backend_pid\(\) AND ssl\)/g,'');
 const send=async(message,key)=>{sent.push({message,key});return 'fixture-receipt';};
 try{
  assert.deepEqual(planWebsiteEnquiries({}),{enabled:false});
  assert.throws(()=>planWebsiteEnquiries(flags,{origins:['https://parent.asanrides.com'],send}),{code:'SQL_WEBSITE_ENQUIRY_CONFIGURATION_INVALID'});
  const {websiteEnquiries}=await instituteBridgeManifest();
  await db.exec('CREATE ROLE asanrides_prod_app NOLOGIN;');
  for(const [ordinal,name,digest] of websiteEnquiries){
   const sql=await readFile(new URL('../persistence/postgres/migrations/'+name+'.sql',import.meta.url),'utf8');
   // Embedded PostgreSQL has no TLS listener or production database name.
   // Only the location prerequisites are localized; execute all 18 schema bodies.
   await db.exec(localize(sql));
   if(ordinal===1)await db.exec('CREATE TABLE asan_app.runtime_migrations(ordinal integer PRIMARY KEY,name text NOT NULL,digest text NOT NULL)');
   await db.query('INSERT INTO asan_app.runtime_migrations VALUES($1,$2,$3)',[ordinal,name,digest]);
  }
  assert.equal(await verifyInstituteBridgeHistory((await db.query('SELECT * FROM asan_app.runtime_migrations ORDER BY ordinal')).rows),'website-enquiries-18');
  await db.exec('GRANT USAGE ON SCHEMA asan_app TO asanrides_prod_app; SET ROLE asanrides_prod_app;');
  await assert.rejects(assertWebsiteEnquiryAcl(pool),{code:'SQL_WEBSITE_ENQUIRY_ACL_REQUIRED'});
  await assert.rejects(pool.query('SELECT message FROM asan_app.admin_email_outbox'),{code:'42501'});
  await assert.rejects(pool.query("UPDATE asan_app.admin_email_outbox SET message='{}'"),{code:'42501'});
  await db.exec('RESET ROLE');
  for(const [table,ops] of Object.entries({admin_activity_events:grants.admin_activity_events}))for(const [op,columns] of Object.entries(ops))
   await db.exec('GRANT '+op+' ('+columns.map(c=>'"'+c+'"').join(',')+') ON asan_app.'+table+' TO asanrides_prod_app');
  await db.exec("INSERT INTO asan_app.admin_email_outbox(\"_id\",message) VALUES('activity-held','{}'); SET ROLE asanrides_prod_app;");
  await assertWebsiteEnquiryAcl(pool);
  await assert.rejects(pool.query('DELETE FROM asan_app.website_enquiry_email_queue'),{code:'42501'});
  await db.exec('RESET ROLE; GRANT SELECT (message) ON asan_app.admin_email_outbox TO asanrides_prod_app; SET ROLE asanrides_prod_app');
  await assert.rejects(assertWebsiteEnquiryAcl(pool),{code:'SQL_WEBSITE_ENQUIRY_ACL_REQUIRED'});
  await db.exec('RESET ROLE; REVOKE SELECT (message) ON asan_app.admin_email_outbox FROM asanrides_prod_app; SET ROLE asanrides_prod_app');
  const noop=()=>{};
  live=await startProductionPostgres({
   purpose:'production',deploymentTarget:'render',host:'0.0.0.0',port:24672,database:{expectedDatabase:'asanrides_prod',expectedRole:'asanrides_prod_app'},
   paymentEnv,origins:[origin],tracking:{productionEnabled:true,photoStorage:{read:noop,remove:noop,upload:noop}},
   websiteEnquiries:{...planWebsiteEnquiries(flags,{origins:[origin],send}),schedule:fn=>{timers.push(fn);return timers.length;},cancel:noop},
  },{openPool:async()=>pool,verifyDatabase:async()=>{},attachFeatures:()=>({auth:{staff:{requireAdmin:noop,requireInstitute:noop}},instituteRecords:{}}),
   createHttpServer:app=>{const server=createServer(app),listen=server.listen.bind(server);server.listen=(_port,_host,cb)=>listen(0,'127.0.0.1',cb);return server;}});
  const path=(kind)=>'http://127.0.0.1:'+live.address.port+'/api/enquiries/'+kind;
  const post=(kind,body,from=origin,forwarded='198.51.100.50')=>fetch(path(kind),{method:'POST',headers:{origin:from,'content-type':'application/json','x-forwarded-for':forwarded},body:JSON.stringify(body)});
  let r=await fetch(path('parent'),{method:'OPTIONS',headers:{origin,'access-control-request-method':'POST','access-control-request-headers':'content-type'}});
  assert.equal(r.status,204);assert.equal(r.headers.get('access-control-allow-origin'),origin);
  assert.equal((await post('parent',parent,'https://unapproved.invalid')).status,403);
  assert.equal((await post('parent',{...parent,phone:'wrong'})).status,400);
  r=await post('parent',{...parent,to:['untrusted@example.invalid'],status:'Closed'});
  assert.equal(r.status,201);assert.equal(r.headers.get('cache-control'),'no-store');
  const p=await r.json();assert.deepEqual(Object.keys(p).sort(),['enquiryId','message','success']);assert.match(p.enquiryId,/^[a-f0-9]{24}$/);
  r=await post('driver',driver);assert.equal(r.status,201);const d=await r.json();
  await db.exec('RESET ROLE');
  const {rows}=await db.query('SELECT "_id",type,status FROM asan_app.websiteenquiries ORDER BY type');
  assert.deepEqual(rows,[{_id:d.enquiryId,type:'driver',status:'New'},{_id:p.enquiryId,type:'parent',status:'New'}]);
  const queued=(await db.query("SELECT message FROM asan_app.website_enquiry_email_queue WHERE \"_id\"=$1 AND status='pending'",['website-enquiry-'+p.enquiryId])).rows[0].message;
  assert.deepEqual(queued.to,enquiryEmailRecipients);
  assert.match(queued.html,/&lt;review&gt;/);
  assert.equal((await db.query("SELECT count(*)::int n FROM asan_app.admin_activity_events WHERE collection='websiteenquiries'")).rows[0].n,2);
  // An outbox insertion failure must not leave the enquiry or its audit event behind.
  await db.exec('REVOKE INSERT (message) ON asan_app.website_enquiry_email_queue FROM asanrides_prod_app; SET ROLE asanrides_prod_app;');
  assert.equal((await post('parent',parent)).status,500);
  await db.exec('RESET ROLE');
  assert.equal((await db.query('SELECT count(*)::int n FROM asan_app.websiteenquiries')).rows[0].n,2);
  assert.equal((await db.query("SELECT count(*)::int n FROM asan_app.admin_activity_events WHERE collection='websiteenquiries'")).rows[0].n,2);
  await db.exec('GRANT INSERT (message) ON asan_app.website_enquiry_email_queue TO asanrides_prod_app; SET ROLE asanrides_prod_app;');
  // A new worker turn starts after route completion; no delivery is needed for 201.
  assert.equal(sent.length,0);
  await timers.shift()();await timers.shift()();await timers.shift()();
  assert.deepEqual(sent.map(x=>x.key).sort(),[p.enquiryId,d.enquiryId].map(x=>'website-enquiry/'+x).sort());
  for(const {message} of sent){assert.deepEqual(message.to,enquiryEmailRecipients);assert.equal(message.from,enquiryEmailSender);}
  await db.exec('RESET ROLE');
  const out=(await db.query('SELECT "_id",status,message FROM asan_app.website_enquiry_email_queue ORDER BY "_id"')).rows;
  const activity=(await db.query('SELECT status FROM asan_app.admin_email_outbox')).rows;
  assert.deepEqual(activity,[{status:'pending'}]);assert.equal(out.length,2);
  for(const record of out){assert.equal(record.status,'sent');assert.deepEqual(record.message,{});}
  await db.exec('SET ROLE asanrides_prod_app;');
  const additional={...parent,phone:'9876500003'};
  const badJson=await fetch(path('parent'),{method:'POST',headers:{origin,'content-type':'application/json'},body:'{broken'});
  assert.equal(badJson.status,400);
  for(let i=0;i<12;i++)assert.equal((await post('parent',{...parent,phone:'bad'},origin,'198.51.100.'+(51+i))).status,400);
  for(let i=0;i<3;i++)assert.equal((await post('parent',additional)).status,201);
  const denied=await post('driver',{...driver,phone:'+91 98765 00003'},origin,'198.51.100.99');
  assert.equal(denied.status,429);assert.match(denied.headers.get('retry-after'),/^\d+$/);
  // Same socket peer and forwarding header; an unrelated contact still succeeds.
  assert.equal((await post('parent',{...parent,phone:'9876500004'},origin,'198.51.100.99')).status,201);
  await db.exec('RESET ROLE');
  assert.equal((await db.query("SELECT count(*)::int n FROM asan_app.websiteenquiries WHERE phone='9876500003'")).rows[0].n,3);
 }finally{
  await live?.close();await db.close();
  for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;
 }
});