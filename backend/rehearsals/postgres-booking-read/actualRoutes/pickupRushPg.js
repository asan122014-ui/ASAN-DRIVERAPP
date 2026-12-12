// Isolated staging models for the end-to-end School ride and pickup-rush rehearsal.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import mongoose from 'mongoose';
import Parent from '../../../models/Parent.js';
import Driver from '../../../models/Driver.js';
import Child from '../../../models/Child.js';
import Booking from '../../../models/Booking.js';
import BookingPayment from '../../../models/BookingPayment.js';
import DriverRequest from '../../../models/DriverRequest.js';
import DriverPayout from '../../../models/DriverPayout.js';
import ChildLocationChangeRequest from '../../../models/ChildLocationChangeRequest.js';
import Notification from '../../../models/Notification.js';
import Trips from '../../../models/Trips.js';
import Invoice from '../../../models/Invoice.js';
import AuthSession from '../../../models/AuthSession.js';
import {createSql as base} from './postgresAdapter.js';

const table='booking_routes_qa.records';
const extraKinds=",'notice','trip','payout','location','invoice'";
export const createSql=base.replace("'parent','session'))","'parent','session'"+extraKinds+"))")+[
  "CREATE INDEX qa_rush_driver_trip ON "+table+" ((body->>'driverId'),(body->>'status')) WHERE kind='trip'",
  "CREATE INDEX qa_rush_parent_trip ON "+table+" ((body->>'parent')) WHERE kind='trip'",
  "CREATE INDEX qa_rush_driver_identity ON "+table+" ((body->>'driverId')) WHERE kind IN ('child','driver')",
  "CREATE UNIQUE INDEX qa_rush_payment_booking ON "+table+" ((body->>'bookingId')) WHERE kind='payment'",
].join(';')+';';
const oid=()=>randomBytes(12).toString('hex');
const iso=x=>x instanceof Date?x.toISOString():String(x);
const fields=new Set(['_id','parentId','accountId','kind','revokedAt','status','driverId','assignedDriverId','parent','child',
  'startTime','endTime','tripType','createdAt','childId','month','paymentStatus','accountSource','instituteId','bookingId',
  'orderId','updatedAt','matchingStatus','currentOfferDriverIds','rejectedDriverIds','offerExpiresAt','recipientType','driver','read']);
const refs={parentId:'parent',parent:'parent',child:'child'};
const dateFields=['createdAt','updatedAt','paidAt','startTime','endTime','offerExpiresAt','pickupTime','dropTime','serviceStartsAt','serviceEndsAt'];
const modelKinds=[[Parent,'parent'],[Driver,'driver'],[Child,'child'],[Booking,'booking'],[BookingPayment,'payment'],
  [DriverRequest,'request'],[DriverPayout,'payout'],[ChildLocationChangeRequest,'location'],[Notification,'notice'],
  [Trips,'trip'],[Invoice,'invoice'],[AuthSession,'session']];

export function bindRush(t,db){
  function where(kind,filter){
    const a=[kind], arg=v=>'$'+a.push(v);
    function fragment(match){
      return Object.entries(match).map(([k,v])=>{
        if(k==='$or')return '('+v.map(x=>'('+fragment(x)+')').join(' OR ')+')';
        assert.ok(fields.has(k),'Unsupported test query field '+k);
        const col=k==='_id'?'id':k==='parentId'?'parent_id':"(body->>'"+k+"')";
        if(v===null)return col+' IS NULL';
        if(v&&Object.hasOwn(v,'$in'))return col+'=ANY('+arg(v.$in.map(iso))+'::text[])';
        if(v&&Object.hasOwn(v,'$nin')){
          if(k==='rejectedDriverIds')return 'NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(body->\'rejectedDriverIds\',\'[]\'::jsonb)) AS q(v) WHERE q.v=ANY('+arg(v.$nin.map(iso))+'::text[]))';
          return '('+col+' IS NULL OR NOT '+col+'=ANY('+arg(v.$nin.map(iso))+'::text[]))';
        }
        if(v&&Object.hasOwn(v,'$ne'))return v.$ne===null?col+' IS NOT NULL':col+' IS DISTINCT FROM '+arg(iso(v.$ne));
        if(v&&typeof v==='object'&&!(v instanceof Date)){
          const compare={$gt:'>',$gte:'>=',$lt:'<',$lte:'<=',$exists:null};
          return '('+Object.entries(v).map(([op,val])=>{assert.ok(Object.hasOwn(compare,op));return op==='$exists'?col+(val?' IS NOT NULL':' IS NULL'):col+compare[op]+arg(iso(val));}).join(' AND ')+')';
        }
        if(k==='currentOfferDriverIds')return "COALESCE(body->'currentOfferDriverIds','[]'::jsonb) ? "+arg(iso(v));
        return col+'='+arg(iso(v));
      }).join(' AND ');
    }
    return {a,w:['kind=$1',fragment(filter)].filter(Boolean).join(' AND ')};
  }
  async function put(kind,input,c=db){
    const doc={_id:oid(),createdAt:new Date(),updatedAt:new Date(),...(kind==='payment'?{attempt:1,currency:'INR',paymentId:''}:{}),
      ...(kind==='trip'?{pickupStatus:false,dropStatus:false,morningDrop:{},afternoonPickup:{}}:{}),...(kind==='notice'?{read:false}:{}),...input};
    const owner=['parent','driver'].includes(kind)?null:doc.parentId||doc.parent||doc.accountId||'000000000000000000000001';
    await c.query('INSERT INTO '+table+'(kind,id,parent_id,body) VALUES($1,$2,$3,$4::jsonb)',[kind,doc._id,owner,JSON.stringify(doc)]);
    return wrap(kind,doc,c);
  }
  async function edit(kind,filter,delta,c=db){
    const {a,w}=where(kind,filter);
    const p='$'+a.push(JSON.stringify({updatedAt:new Date(),...delta}));
    return (await c.query('UPDATE '+table+' SET body=body||'+p+'::jsonb WHERE '+w+' RETURNING body',a)).rows.map(r=>r.body);
  }
  function wrap(kind,value,connection){
    const doc={...value};
    for(const k of dateFields)if(doc[k]&&typeof doc[k]==='string'&&doc[k].includes('T')&&Number.isFinite(Date.parse(doc[k])))doc[k]=new Date(doc[k]);
    const plain=()=>JSON.parse(JSON.stringify({...doc}));
    function flat(){
      const data=plain();
      for(const k of Object.keys(refs))if(data[k]?._id)data[k]=data[k]._id;
      return data;
    }
    Object.defineProperties(doc,{toObject:{value:plain},toJSON:{value:plain},
      save:{value:async({session}={})=>{
        const patch=kind==='payment'&&!session?{quoteSnapshot:doc.quoteSnapshot,routeSnapshot:doc.routeSnapshot}:flat();
        const c=session?await session.connection():connection;
        assert.equal((await edit(kind,{_id:doc._id},patch,c)).length,1);
      }},
    });
    const schema={trip:Trips.schema,driver:Driver.schema}[kind];
    if(schema)for(const k of ['updateLiveLocation','addMorningDropPhoto','addAfternoonPickupPhoto'])if(schema.methods[k])
      Object.defineProperty(doc,k,{value:schema.methods[k]});
    if(kind==='driver'&&doc.lastLocation?.updatedAt)doc.lastLocation.updatedAt=new Date(doc.lastLocation.updatedAt);
    return doc;
  }
  function chain(kind,f={},one=false){
    let using=null,sort='',limit=one?1:null;
    const pops=[];
    async function run(){
      const c=using?await using.connection():db;
      const {a,w}=where(kind,f);
      const {rows}=await c.query('SELECT body FROM '+table+' WHERE '+w+' ORDER BY '+(sort||'id')+(limit===null?'':' LIMIT '+limit)+(using?' FOR UPDATE':''),a);
      const docs=[];
      for(const row of rows){
        const doc=wrap(kind,row.body,c);
        for(const p of pops){
          if(!doc[p])continue;
          const object=await c.query('SELECT body FROM '+table+' WHERE kind=$1 AND id=$2',[refs[p],doc[p]]);
          if(object.rows.length)doc[p]=object.rows[0].body;
        }
        docs.push(doc);
      }
      return one?docs[0]??null:docs;
    }
    return {
      session(s){using=s;return this;},select(){return this;},lean:run,
      sort(spec){assert.ok(Object.hasOwn(spec,'createdAt')||Object.hasOwn(spec,'appliedAt'));sort=Object.hasOwn(spec,'createdAt')?"body->>'createdAt' DESC,id":"body->>'appliedAt' ASC,id";return this;},
      populate(k){assert.ok(refs[k]);pops.push(k);return this;},
      limit(n){assert.ok(Number.isSafeInteger(n)&&n>=1);limit=n;return this;},then(yes,no){return run().then(yes,no);},
    };
  }
  for(const [m,k] of modelKinds){
    const mth=(key,fn)=>t.mock.method(m,key,fn);
    mth('find',f=>chain(k,f));mth('findOne',f=>chain(k,f,true));mth('findById',id=>chain(k,{_id:id},true));
    mth('exists',async f=>await chain(k,f,true));
    mth('create',async(input,opts={})=>{const c=opts.session?await opts.session.connection():db;return Array.isArray(input)?Promise.all(input.map(x=>put(k,x,c))):put(k,input,c);});
    mth('insertMany',async(input,opts={})=>{const c=opts.session?await opts.session.connection():db;return Promise.all(input.map(x=>put(k,x,c)));});
    mth('updateOne',async(f,d,o={})=>({matchedCount:(await edit(k,f,d.$set,o.session?await o.session.connection():db)).length}));
    mth('updateMany',async(f,d,o={})=>({matchedCount:(await edit(k,f,d.$set,o.session?await o.session.connection():db)).length}));
    mth('findByIdAndUpdate',async(id,d,o={})=>{const c=o.session?await o.session.connection():db;const [r]=await edit(k,{_id:id},d.$set,c);return r?wrap(k,r,c):null;});
    mth('findOneAndUpdate',async(f,d,o={})=>{assert.ok(!d.$inc,'Unexpected update operator');const c=o.session?await o.session.connection():db;const [r]=await edit(k,f,d.$set,c);return r?wrap(k,r,c):null;});
  }
  t.mock.method(mongoose,'startSession',async()=>{
    let conn=null, closing=null;
    return {
      startTransaction(){assert.equal(conn,null);conn=db.begin();conn.catch(()=>{});},
      connection(){assert.ok(conn,'No SQL transaction');return conn;},
      inTransaction(){return !!conn&&!closing;},
      async commitTransaction(){closing='COMMIT';await (await conn).finish(true);},
      async abortTransaction(){closing='ROLLBACK';await (await conn).finish(false);},
      async endSession(){if(conn&&!closing){closing='ROLLBACK';await (await conn).finish(false);}},
      async withTransaction(job){
        this.startTransaction();
        try{const result=await job();await this.commitTransaction();return result;}
        catch(e){if(this.inTransaction())await this.abortTransaction();throw e;}
      },
    };
  });
  return {put,edit,find:(k,f={})=>chain(k,f),one:(k,f={})=>chain(k,f,true),async listBookings(parentId){
    const q=await db.query(`SELECT b.body,p.body AS payment FROM ${table} b LEFT JOIN ${table} p
      ON p.kind='payment' AND p.id=b.body->>'paymentId' AND p.parent_id=b.parent_id
      WHERE b.kind='booking' AND b.parent_id=$1 ORDER BY b.body->>'createdAt' DESC,b.id`,[parentId]);
    return q.rows.map(({body,payment})=>({...body,paymentId:payment?{status:payment.status,amount:payment.amount,paymentId:payment.paymentId,currency:payment.currency}:null}));
  }};
}

export function addBegin(db){
  // Keep explicit Mongoose-style transactions pinned to a single SQL connection.
  return {...db,begin(){
    let resolve,reject,unlock,abort;
    const acquired=new Promise((r,j)=>{resolve=r;reject=j;});
    const done=new Promise((r,j)=>{unlock=r;abort=j;});done.catch(()=>{});
    let run;
    run=db.transaction(async c=>{
      resolve({query:c.query.bind(c),async finish(commit){if(commit)unlock();else abort(new Error('QA intentional rollback'));try{await run;}catch(e){if(commit)throw e;}}});
      await done;
    });
    run.catch(reject);
    return acquired;
  }};
}
