// Staging only: adapter over PostgreSQL for the existing renewal service.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import BookingModel from '../../../models/Booking.js';
import DriverRequestModel from '../../../models/DriverRequest.js';
import ChildModel from '../../../models/Child.js';
import {renewBooking} from '../../../services/renewBooking.js';

const schema='booking_routes_qa';
const records=schema+'.records';
const locks=schema+'.parent_locks';
const idPattern=/^[a-f0-9]{24}$/;
const asId=value=>{
  const id=String(value??'');
  assert.match(id,idPattern,'Use a canonical fixture ID');
  return id;
};
const newId=()=>randomBytes(12).toString('hex');
const json=x=>JSON.stringify(x);
const kindSet=new Set(['booking','driver','child','request','payment','parent','session']);
const columns={_id:'id',parentId:'parent_id',accountId:"body->>'accountId'",kind:"body->>'kind'",status:"body->>'status'",
  revokedAt:"body->>'revokedAt'",renewedFromBookingId:"body->>'renewedFromBookingId'",driverId:"body->>'driverId'",
  accountSource:"body->>'accountSource'",name:"body->>'name'",age:"body->>'age'",school:"body->>'school'"};

export const createSql=[
  'CREATE SCHEMA '+schema,
  'CREATE TABLE '+records+" (kind text NOT NULL CHECK (kind IN ('booking','driver','child','request','payment','parent','session')), id text NOT NULL CHECK(id~'^[a-f0-9]{24}$'), parent_id text CHECK(parent_id~'^[a-f0-9]{24}$'), body jsonb NOT NULL CHECK(jsonb_typeof(body)='object'), PRIMARY KEY(kind,id), CHECK(kind IN ('parent','driver') OR parent_id IS NOT NULL))",
  'CREATE INDEX actual_booking_owner ON '+records+' (kind,parent_id,id)',
  "CREATE UNIQUE INDEX actual_renewed_source ON "+records+" ((body->>'renewedFromBookingId')) WHERE kind='booking' AND body->>'renewedFromBookingId' IS NOT NULL",
  'CREATE TABLE '+locks+" (parent_id text PRIMARY KEY CHECK(parent_id~'^[a-f0-9]{24}$'))",
].join(';\n')+';';

const valuesOf = (kind, filter)=>{
  assert.ok(kindSet.has(kind));
  const args=[kind], pieces=['kind=$1'];
  for(const [key,val] of Object.entries(filter)){
    assert.ok(Object.hasOwn(columns,key),'Unexpected staging model filter');
    const col='('+columns[key]+')';
    const bind=x=>'$'+args.push(String(x));
    if(val===null)pieces.push(col+' IS NULL');
    else if(typeof val==='object' && val!==null && Object.hasOwn(val,'$ne'))pieces.push(col+' IS DISTINCT FROM '+bind(val.$ne));
    else if(typeof val==='object' && val!==null && Object.hasOwn(val,'$in'))pieces.push(col+'=ANY($'+args.push(val.$in.map(String))+'::text[])');
    else pieces.push(col+'='+bind(val));
  }
  return {where:pieces.join(' AND '),args};
};
function selected(kind,filter,db,one){
  const {where,args}=valuesOf(kind,filter);
  return db.query('SELECT body FROM '+records+' WHERE '+where+' ORDER BY id'+(one?' LIMIT 1':''),args)
    .then(r=>one?r.rows[0]?.body??null:r.rows.map(x=>x.body));
}
async function putRecord(db,kind,doc){
  assert.ok(kindSet.has(kind));
  const id=asId(doc._id);
  const parent=doc.parentId??doc.accountId??null;
  await db.query('INSERT INTO '+records+' (kind,id,parent_id,body) VALUES ($1,$2,$3,$4::jsonb)',[kind,id,parent==null?null:asId(parent),json(doc)]);
  return doc;
}
function shape(kind,row){
  const Model={booking:BookingModel,request:DriverRequestModel,child:ChildModel}[kind];
  if(!Model)return row;
  const now=new Date();
  const instance=new Model({...row,createdAt:now,updatedAt:now,__v:0});
  const error=instance.validateSync();
  if(error)throw Error('The generated QA document did not pass the current backend model');
  return JSON.parse(json(instance.toObject({depopulate:true,virtuals:false})));
}

export function createBookingPgAdapter(db,{beforeDriverRequest=null}={}){
  assert.equal(typeof db?.query,'function');
  assert.equal(typeof db?.transaction,'function');
  function queryModel(kind){
    const find=(filter,one)=>({
      session(session){return selected(kind,filter,session.required(),one);},
      then(resolve,reject){return selected(kind,filter,db,one).then(resolve,reject);},
    });
    return {
      init:async()=>{},
      findOne:filter=>find(filter,true),
      find:filter=>find(filter,false),
      async updateOne(filter,cmd,{session}){
        const {where,args}=valuesOf(kind,filter);
        assert.ok(filter._id && filter.parentId && cmd.$set);
        const dataKey='$'+args.push(json({...cmd.$set,updatedAt:new Date()}));
        const result=await session.required().query('UPDATE '+records+' SET body=body||'+dataKey+'::jsonb WHERE '+where+' RETURNING id',args);
        return {matchedCount:result.rows.length};
      },
      async create(rows,{session}){
        if(kind==='request'&&beforeDriverRequest)await beforeDriverRequest();
        return Promise.all(rows.map(async input=>{
          const body=shape(kind,{...input,_id:newId()});
          await putRecord(session.required(),kind,body);
          if(kind==='booking')Object.defineProperty(body,'save',{enumerable:false,value:async({session:saveSession})=>{
            assert.equal(saveSession,session);
            assert.ok(body.driverRequestId);
            const saved=await session.required().query('UPDATE '+records+" SET body=body||jsonb_build_object('driverRequestId',$3::text) WHERE kind='booking' AND id=$1 AND parent_id=$2 RETURNING id",
              [asId(body._id),asId(body.parentId),asId(body.driverRequestId)]);
            assert.equal(saved.rows.length,1);
          }});
          return body;
        }));
      },
    };
  }
  const models={Booking:queryModel('booking'),Driver:queryModel('driver'),Child:queryModel('child'),DriverRequest:queryModel('request')};
  const startSession=async parentId=>{
    let client=null;
    return {
      async withTransaction(job){
        return db.transaction(async connection=>{
          assert.equal(client,null);
          const id=asId(parentId);
          await connection.query('INSERT INTO '+locks+'(parent_id) VALUES ($1) ON CONFLICT DO NOTHING',[id]);
          await connection.query('SELECT parent_id FROM '+locks+' WHERE parent_id=$1 FOR UPDATE',[id]);
          client=connection;
          try{return await job();}finally{client=null;}
        });
      },
      required(){assert.ok(client,'A live SQL transaction is required');return client;},
      async endSession(){assert.equal(client,null);},
    };
  };

  const listParentBookings=async parentId=>{
    const {rows}=await db.query([
      'SELECT b.body, c.body AS child, r.body AS request, p.body AS payment FROM '+records+' b',
      'LEFT JOIN '+records+" c ON c.kind='child' AND c.parent_id=b.parent_id AND c.id=b.body->>'childId'",
      'LEFT JOIN '+records+" r ON r.kind='request' AND r.parent_id=b.parent_id AND r.id=b.body->>'driverRequestId' AND (r.body->>'bookingId' IS NULL OR r.body->>'bookingId'=b.id)",
      'LEFT JOIN '+records+" p ON p.kind='payment' AND p.parent_id=b.parent_id AND p.id=b.body->>'paymentId' AND p.body->>'bookingId'=b.id",
      "WHERE b.kind='booking' AND b.parent_id=$1 ORDER BY (b.body->>'createdAt')::timestamptz DESC NULLS LAST,b.id DESC",
    ].join('\n'),[asId(parentId)]);
    const pick=(row,fields,virtualId=false)=>row?{
      ...Object.fromEntries(['_id',...fields].filter(key=>key in row).map(key=>[key,row[key]])),
      ...(virtualId?{id:row._id}:{})
    }:null;
    return rows.map(row=>({...row.body,childId:pick(row.child,['name','school','grade'],true),
      driverRequestId:pick(row.request,['status','matchingStatus','assignedDriverId','rejectionReason','offerExpiresAt'],true),
      paymentId:pick(row.payment,['amount','currency','status','paymentId','paidAt','provider'])}));
  };
  return {
    listParentBookings,
    renewBooking:(parent,id)=>renewBooking(parent,id,models,()=>startSession(parent._id)),
    loadParent:id=>selected('parent',{_id:asId(id)},db,true),
    sessionExists:filter=>selected('session',filter,db,true),
    insertFixture:(kind,row)=>putRecord(db,kind,row),
    selectFixtures:(kind,filter={})=>selected(kind,filter,db,false),
  };
}
