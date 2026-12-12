import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import Parent from '../../../models/Parent.js';
import Driver from '../../../models/Driver.js';
import Child from '../../../models/Child.js';
import AuthSession from '../../../models/AuthSession.js';
import Booking from '../../../models/Booking.js';
import Invoice from '../../../models/Invoice.js';
import Trips from '../../../models/Trips.js';
import Notification from '../../../models/Notification.js';
import PushDelivery from '../../../models/PushDelivery.js';
import {createSql as bookingSchema} from './postgresAdapter.js';

const table='booking_routes_qa.records';
const baseKinds="'booking','driver','child','request','payment','parent','session'";
export const createSql=bookingSchema.replace(baseKinds,baseKinds+",'invoice','trip','notice','push','otp'");
const fields=Object.fromEntries(['email','accountId','kind','revokedAt','currentHash','previousHash','driverId','status',
  'assignedDriverId','parent','child','startTime','endTime','childId','month','paymentStatus','accountSource','instituteId',
  'recipientType','driver','read','createdAt','otpHash'].map(k=>[k,"body->>'"+k+"'"]));
fields._id='id';fields.parentId='parent_id';
const oid=()=>randomBytes(12).toString('hex');
const hash=value=>createHash('sha256').update(value).digest('hex');
const asId=id=>{const s=String(id??'');assert.match(s,/^[0-9a-f]{24}$/);return s;};

export function bindIdentityQa(t,db){
  function where(kind,filter){
    const args=[kind];
    const bind=x=>'$'+args.push(String(x));
    const context=f=>Object.entries(f).map(([k,v])=>{
      if(k==='$or')return '('+v.map(x=>'('+context(x)+')').join(' OR ')+')';
      assert.ok(Object.hasOwn(fields,k),'Unexpected fixture query field '+k);
      const c='('+fields[k]+')';
      if(v===null)return c+' IS NULL';
      if(v&&Object.hasOwn(v,'$ne'))return v.$ne===null?c+' IS NOT NULL':c+' IS DISTINCT FROM '+bind(v.$ne);
      if(v&&Object.hasOwn(v,'$in'))return c+'=ANY($'+args.push(v.$in.map(String))+'::text[])';
      return c+'='+bind(v);
    }).join(' AND ');
    return {where:['kind=$1',context(filter)].filter(Boolean).join(' AND '),args};
  }
  async function update(kind,filter,patch,{transaction=false}={}){
    const {where:w,args}=where(kind,filter);
    const data='$'+args.push(JSON.stringify(patch));
    const action=c=>c.query('UPDATE '+table+' SET body=body||'+data+'::jsonb WHERE '+w+' RETURNING body',args);
    const r=transaction?await db.transaction(action):await action(db);
    return r.rows.map(x=>x.body);
  }
  function chain(kind,filter,one=false){
    let newest=false;
    const run=async()=>{
      const {where:w,args}=where(kind,filter);
      const {rows}=await db.query('SELECT body FROM '+table+' WHERE '+w+(newest?" ORDER BY body->>'createdAt' DESC":'')+(one?' LIMIT 1':''),args);
      const docs=rows.map(({body})=>{
        if(kind==='driver'){
          Object.defineProperty(body,'updateLiveLocation',{value:Driver.schema.methods.updateLiveLocation,enumerable:false});
          Object.defineProperty(body,'save',{value:()=>update('driver',{_id:body._id},body),enumerable:false});
        }
        return body;
      });
      return one?docs[0]??null:docs;
    };
    return {select(){return this;},sort(){newest=true;return this;},lean:run,then(ok,fail){return run().then(ok,fail);}};
  }
  async function put(kind,object){
    const body={_id:oid(),createdAt:new Date(),...object};
    const owner=kind==='parent'||kind==='driver'?null:body.parentId||body.parent||body.accountId||'000000000000000000000001';
    await db.query('INSERT INTO '+table+'(kind,id,parent_id,body) VALUES($1,$2,$3,$4::jsonb)',[kind,asId(body._id),owner?asId(owner):null,JSON.stringify(body)]);
    return body;
  }
  const patch=(object,name,fn)=>{
    const prior=Object.getOwnPropertyDescriptor(object,name);
    Object.defineProperty(object,name,{value:fn,writable:true,configurable:true});
    t.after(()=>{if(prior)Object.defineProperty(object,name,prior);else delete object[name];});
  };
  for(const [model,kind] of [[Parent,'parent'],[Driver,'driver'],[Child,'child'],[Booking,'booking'],[Invoice,'invoice'],[Trips,'trip'],[Notification,'notice'],[AuthSession,'session']]){
    patch(model,'find',filter=>chain(kind,filter));
    patch(model,'findOne',filter=>chain(kind,filter,true));
    patch(model,'findById',id=>chain(kind,{_id:id},true));
    patch(model,'exists',async filter=>await chain(kind,filter,true));
  }
  for(const [model,kind] of [[Parent,'parent'],[Driver,'driver']])patch(model,'findByEmail',email=>chain(kind,{email},true));
  patch(AuthSession,'create',body=>put('session',{revokedAt:null,...body}));
  patch(AuthSession,'findOneAndUpdate',(filter,change)=>({lean:async()=> (await update('session',filter,change.$set,{transaction:true}))[0]??null}));
  patch(AuthSession,'updateOne',async(filter,change)=>({matchedCount:(await update('session',filter,change.$set)).length}));
  patch(Notification,'create',body=>put('notice',{read:false,...body}));
  patch(Notification,'countDocuments',async filter=>(await chain('notice',filter)).length);
  patch(PushDelivery,'insertMany',bodies=>Promise.all(bodies.map(body=>put('push',body))));
  return {put,update,find:(kind,filter={})=>chain(kind,filter),
    makeOtp:(actor,email,code)=>put('otp',{kind:actor,email,otpHash:hash(code),expiresAt:new Date(Date.now()+120000)}),
    async consumeOtp(actor,email,code){
      assert.ok(email.endsWith('@example.test'),'No real OTP identities in staging');
      const {where:w,args}=where('otp',{kind:actor,email,otpHash:hash(code)});
      const {rows}=await db.query('DELETE FROM '+table+' WHERE '+w+" AND (body->>'expiresAt')::timestamptz > now() RETURNING id",args);
      return rows.length===1?{valid:true}:{valid:false,status:400,message:'The fictional sign-in code was not accepted.'};
    },
  };
}
