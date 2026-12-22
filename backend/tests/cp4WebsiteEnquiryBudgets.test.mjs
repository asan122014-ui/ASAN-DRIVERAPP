import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import express from 'express';
import {createEnquiryRouter} from '../routes/enquiryRoutes.js';
import {createWebsiteEnquiryBudgets} from '../runtime/postgres/websiteEnquiryBudgets.js';

const res=()=>({set(name,value){this[name]=value;return this;},status(status){this.statusCode=status;return this;},json(payload){this.payload=payload;return this;}});
function attempt(limits,req={}){
 const out=res();let next=0;limits.beforeBody(req,out,()=>next++);
 return {out,next};
}
function contact(limits,phone){
 const out=res();return {allowed:limits.allowContact(phone,out),out};
}

test('all parsed and unparsed intake attempts share a rolling, bounded request budget',()=>{
 let now=0;
 const limits=createWebsiteEnquiryBudgets({windowMs:2000,attemptLimit:3,submissionLimit:2,contactLimit:1,now:()=>now});
 for(const ip of ['A','B','C'])assert.equal(attempt(limits,{headers:{'x-forwarded-for':ip}}).next,1);
 let hit=attempt(limits,{headers:{'x-forwarded-for':'D'}});
 assert.equal(hit.next,0);
 assert.equal(hit.out.statusCode,429);
 assert.equal(hit.out['Retry-After'],'2');
 assert.equal(hit.out.payload.success,false);
 now=1999;assert.equal(attempt(limits).out['Retry-After'],'1');
 now=2000;assert.equal(attempt(limits).next,1);
});

test('separate contact buckets preserve a new contact until the aggregate SQL-admission cap',()=>{
 let now=0;
 const limits=createWebsiteEnquiryBudgets({windowMs:2000,attemptLimit:5,submissionLimit:3,contactLimit:2,now:()=>now});
 const a='9876500001',b='9876500002',c='9876500003';
 assert.throws(()=>contact(limits,'unvalidated'),/Validated enquiry contact/);
 assert.equal(contact(limits,a).allowed,true);
 assert.equal(contact(limits,a).allowed,true);
 assert.equal(contact(limits,a).out.statusCode,429);
 // Rejected repeat submissions do not exhaust other users' valid budget.
 assert.equal(contact(limits,b).allowed,true);
 assert.equal(contact(limits,c).out.statusCode,429);
 now=1999;assert.equal(contact(limits,c).out['Retry-After'],'1');
 now=2000;assert.equal(contact(limits,c).allowed,true);
 now=2100;assert.equal(contact(limits,c).allowed,true);
 now=1900;assert.equal(contact(limits,c).allowed,false,'backwards clocks do not reset the budget');
});

test('budgets are explicitly instance-local and reset on process replacement',()=>{
 const opts={windowMs:1000,attemptLimit:1,submissionLimit:1,contactLimit:1,now:()=>0};
 const a=createWebsiteEnquiryBudgets(opts),b=createWebsiteEnquiryBudgets(opts);
 assert.equal(attempt(a).next,1);assert.equal(attempt(a).next,0);assert.equal(attempt(b).next,1);
 assert.equal(contact(a,'9876500001').allowed,true);
 assert.equal(contact(a,'9876500001').allowed,false);
 assert.equal(contact(b,'9876500001').allowed,true);
});

test('legacy Mongo route factory keeps its original ten requests per peer',async()=>{
 let saved=0;
 const app=express();
 app.use(express.json());
 app.use('/api/enquiries',createEnquiryRouter({submit:async()=>{saved++;return {_id:'fictional'};}}));
 const server=app.listen(0,'127.0.0.1');
 try{
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/api/enquiries/parent';
  const payload={parentName:'Synthetic Guardian',phone:'9876500001',school:'Synthetic School',area:'Synthetic Area',pickup:'Synthetic Pick',drop:'Synthetic Drop',vehicle:'van'};
  const post=()=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
  for(let i=0;i<10;i++)assert.equal((await post()).status,201);
  assert.equal((await post()).status,429);
  assert.equal(saved,10);
 }finally{await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});}
});
