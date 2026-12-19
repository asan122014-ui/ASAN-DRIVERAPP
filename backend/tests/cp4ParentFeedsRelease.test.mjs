import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import express from 'express';
import {mountParentNotificationReads} from '../persistence/postgres/features.js';
import {assertParentFeedReadAcl} from '../runtime/postgres/parentFeedReadAcl.js';

test('release rejects a different database or role before checking data permissions',async()=>{
 let count=0;
 await assert.rejects(assertParentFeedReadAcl({query:async(_sql,args)=>{
  count++;assert.deepEqual(args,['asanrides_prod','asanrides_prod_app']);return {rows:[{target:false}]};
 }}),{code:'SQL_PARENT_FEED_TARGET_INVALID'});
 assert.equal(count,1);
});

test('release requires both feeds to have the exact read grants before startup',async()=>{
 for(const ready of [true,false]){
  const pool={query:async(sql,args)=>{
   if(sql.includes('current_database()'))return {rows:[{target:true}]};
   const checked=JSON.parse(args[0]);
   assert.match(sql,/has_column_privilege/);
   const cols=(table)=>checked.filter(x=>x.table===table).map(x=>x.column);
   assert.ok(cols('notifications').includes('read'));
   assert.ok(!cols('notifications').includes('meta'));
   assert.ok(cols('trips').includes('tracking_run_id'));
   assert.ok(cols('children').includes('parentId'));
   assert.ok(cols('parents').includes('accountSource'));
   assert.ok(cols('drivers').includes('vehicleType'));
   return {rows:[{ready}]};
  }};
  if(ready)assert.equal(await assertParentFeedReadAcl(pool),true);
  else await assert.rejects(assertParentFeedReadAcl(pool),{code:'SQL_PARENT_FEED_READ_GRANTS_REQUIRED'});
 }
});

test('production notification mount serves owner reads only and does not claim writes or driver feeds',async()=>{
 const owner='a'.repeat(24),other='b'.repeat(24),institute='c'.repeat(24),id='d'.repeat(24),requests=[];
 const client={async query(sql,params){requests.push({sql,params});
  if(sql.startsWith('SELECT count'))return {rows:[{unread:'1'}]};
  if(sql.startsWith('SELECT n.'))return {rows:[{_id:id,title:'Fictional ride notice',read:false}]};
  return {rows:[]};
 },release(){}};
 const auth={sessions:{async verifyAccess(token,kind,c){assert.deepEqual(kind,{kind:'parent'});assert.equal(c,client);
  return {id:token==='fixture-one'?owner:other,accountSource:'institute',instituteId:institute};}}};
 const app=express();
 mountParentNotificationReads(app,{connect:async()=>client},auth);
 app.use((_req,res)=>res.status(501).json({success:false}));
 const srv=app.listen(0,'127.0.0.1');await once(srv,'listening');
 try{
  const base='http://127.0.0.1:'+srv.address().port;
  const path='/api/notifications/parent/'+owner;
  const req=async(path,token,method='GET')=>{
   const r=await fetch(base+path,{method,headers:token?{Authorization:'Bearer '+token}:{}});
   return {status:r.status,cache:r.headers.get('cache-control'),body:await r.json()};
  };
  const own=await req(path,'fixture-one');assert.equal(own.status,200);
  assert.equal(own.cache,'private, no-store');assert.equal(own.body.data[0]._id,id);assert.equal(own.body.unreadCount,1);
  assert.equal((await req(path+'?countOnly=true','fixture-one')).body.unreadCount,1);
  assert.equal((await req(path,'fixture-two')).status,403);
  assert.equal((await req(path)).status,401);
  assert.equal((await req(path+'?include=meta','fixture-one')).status,501);
  assert.equal((await req('/api/notifications/'+id+'/read','fixture-one','PUT')).status,501);
  assert.equal((await req('/api/notifications','fixture-one')).status,501);
  assert.equal(requests.filter(x=>x.params).length,3);
  for(const call of requests.filter(x=>x.params))assert.deepEqual(call.params,[owner,'institute',institute]);
 }finally{srv.closeAllConnections();await new Promise(resolve=>srv.close(resolve));}
});

test('candidate leaves health, existing trip mount, and default rollback-only owner SQL in place',async()=>{
 const prod=await readFile(new URL('../runtime/postgres/renderProductionStart.mjs',import.meta.url),'utf8');
 const runtime=await readFile(new URL('../runtime/postgres/runtime.js',import.meta.url),'utf8');
 const composition=await readFile(new URL('../persistence/postgres/trackingComposition.js',import.meta.url),'utf8');
 const sql=await readFile(new URL('../runtime/postgres/parentFeedProductionAcl.review.sql',import.meta.url),'utf8');
 assert.match(prod,/ASAN_POSTGRES_CUTOVER!=='enabled'/);
 assert.match(prod,/parentNotificationReads:true/);
 assert.match(runtime,/if\(parentNotificationReads\)await assertParentFeedReadAcl\(pool\)/);
 assert.match(composition,/app\.use\('\/api\/trip'.*tripReads/);
 assert.match(sql,/NOT rolcanlogin/);assert.match(sql,/^ROLLBACK;\s*$/m);
 assert.doesNotMatch(sql,/\bGRANT (?:INSERT|UPDATE|DELETE|ALL)\b/);
});