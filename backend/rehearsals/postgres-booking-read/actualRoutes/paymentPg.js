// Test-only SQL adapter for the pinned School payment service; no production connector.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';

export const table='payment_routes_qa.records';
export const createSql=`
CREATE SCHEMA payment_routes_qa;
CREATE TABLE ${table} (kind text NOT NULL CHECK(kind IN ('booking','payment','child','parent','notice','payout','location')),
  id text NOT NULL CHECK(id~'^[a-f0-9]{24}$'), body jsonb NOT NULL CHECK(jsonb_typeof(body)='object'), PRIMARY KEY(kind,id));
CREATE UNIQUE INDEX qa_payment_booking ON ${table} ((body->>'bookingId')) WHERE kind='payment';
CREATE UNIQUE INDEX qa_payment_order ON ${table} ((body->>'orderId')) WHERE kind='payment';
CREATE UNIQUE INDEX qa_payment_capture ON ${table} ((body->>'paymentId')) WHERE kind='payment' AND body->>'paymentId'<>'';
CREATE UNIQUE INDEX qa_payout_installment ON ${table} ((body->>'bookingId'),(body->>'installment')) WHERE kind='payout';
`;
const newId=()=>randomBytes(12).toString('hex');
const fields=new Set(['_id','parentId','bookingId','orderId','status','updatedAt']);
const scalar=value=>value instanceof Date?value.toISOString():String(value);

export function adaptPayments(db){
  let failNotices=false;
  function where(kind,filter){
    const args=[kind];
    const bind=v=>'$'+args.push(v);
    const predicates=Object.entries(filter).map(([key,value])=>{
      assert.ok(fields.has(key),'Unknown query field');
      const col=key==='_id'?'id':"(body->>'"+key+"')";
      if(value&&Object.hasOwn(value,'$in')) return col+'=ANY('+bind(value.$in.map(scalar))+'::text[])';
      if(value&&Object.hasOwn(value,'$nin')) return 'NOT ('+col+'=ANY('+bind(value.$nin.map(scalar))+'::text[]))';
      return col+'='+bind(scalar(value));
    });
    return {where:['kind=$1',...predicates].join(' AND '),args};
  }
  async function update(kind,filter,command,connection){
    const {where:w,args}=where(kind,filter);
    const patch={...command.$set,updatedAt:new Date()};
    let json='body||$'+args.push(JSON.stringify(patch))+'::jsonb';
    if(command.$inc){assert.deepEqual(command.$inc,{attempt:1});json+="||jsonb_build_object('attempt',(body->>'attempt')::int+1)";}
    const {rows}=await connection.query('UPDATE '+table+' SET body='+json+' WHERE '+w+' RETURNING body',args);
    return rows.map(x=>x.body);
  }
  function doc(kind,body,connection){
    const d={...body};
    for(const key of ['createdAt','updatedAt','paidAt','serviceStartsAt','serviceEndsAt'])if(d[key])d[key]=new Date(d[key]);
    const plain=()=>JSON.parse(JSON.stringify(d));
    Object.defineProperties(d,{
      toObject:{value:plain},
      save:{value:async({session}={})=>{
        // Outside the transaction only the two snapshots are saved. Do not overwrite a concurrent status change.
        const patch=session?plain():{quoteSnapshot:d.quoteSnapshot,routeSnapshot:d.routeSnapshot};
        const rows=await update(kind,{_id:d._id},{$set:patch},session?.connection()??connection);
        assert.equal(rows.length,1);
      }},
    });
    return d;
  }
  function query(kind,filter,one){
    let connection=db, locking=false, sorted=false;
    const find=async()=>{
      const {where:w,args}=where(kind,filter);
      const {rows}=await connection.query('SELECT body FROM '+table+' WHERE '+w+
        (sorted?" ORDER BY body->>'appliedAt' ASC,id":' ORDER BY id')+(one?' LIMIT 1':'')+(locking?' FOR UPDATE':''),args);
      const docs=rows.map(x=>doc(kind,x.body,connection));
      return one?docs[0]??null:docs;
    };
    return {session(s){connection=s.connection();locking=true;return this;},select(){return this;},sort(){sorted=true;return this;},
      lean:find,then(resolve,reject){return find().then(resolve,reject);}};
  }
  async function put(kind,input,connection=db){
    if(kind==='notice'&&failNotices)throw Error('QA fixture: simulated write failure');
    const d={_id:newId(),createdAt:new Date(),updatedAt:new Date(),...(kind==='payment'?{attempt:1,currency:'INR',paymentId:''}:{}),...input};
    try{await connection.query('INSERT INTO '+table+' (kind,id,body) VALUES($1,$2,$3::jsonb)',[kind,d._id,JSON.stringify(d)]);}
    catch(e){if(e.code==='23505') e.code=11000;throw e;}
    return doc(kind,d,connection);
  }
  function model(kind){
    return {
      findOne:filter=>query(kind,filter,true),findById:id=>query(kind,{_id:id},true),find:filter=>query(kind,filter,false),
      create:async(input,opts={})=>Array.isArray(input)?Promise.all(input.map(x=>put(kind,x,opts.session?.connection()))):put(kind,input),
      async updateOne(filter,cmd){return {matchedCount:(await update(kind,filter,cmd,db)).length};},
      async updateMany(filter,cmd,{session}){return {matchedCount:(await update(kind,filter,cmd,session.connection())).length};},
      async findOneAndUpdate(filter,cmd){const rows=await update(kind,filter,cmd,db);assert.ok(rows.length<=1);return rows[0]?doc(kind,rows[0],db):null;},
    };
  }
  return {model,put,all:kind=>query(kind,{},false),failNotices(value){failNotices=value;},
    async startSession(){
      let active;
      return {connection(){assert.ok(active);return active;},endSession:async()=>{},
        withTransaction:job=>db.transaction(async c=>{active=c;try{return await job();}finally{active=null;}})};
    },
    async listParentBookings(parentId){
      const {rows}=await db.query(`SELECT b.body, p.body AS payment FROM ${table} b
        LEFT JOIN ${table} p ON p.kind='payment' AND p.id=b.body->>'paymentId' AND p.body->>'parentId'=b.body->>'parentId'
        WHERE b.kind='booking' AND b.body->>'parentId'=$1 ORDER BY b.body->>'createdAt' DESC,b.id`,[parentId]);
      return rows.map(({body,payment})=>({...body,paymentId:payment?Object.fromEntries(
        ['_id','amount','currency','status','paymentId','paidAt','provider'].map(k=>[k,payment[k]])):null}));
    },
  };
}
