import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomBytes} from 'node:crypto';
import express from 'express';
import {registerSchoolBookingQa} from './schoolMutationHandlers.js';
import {removeCancelledBookingChildren} from './schoolChildCleanup.js';
import BookingShape from '../../../models/Booking.js';
import ChildShape from '../../../models/Child.js';
import RequestShape from '../../../models/DriverRequest.js';

const dbTable='booking_routes_qa.records';
const fields={_id:'id',parentId:'parent_id',status:"body->>'status'",name:"body->>'name'",school:"body->>'school'",
  age:"body->>'age'",bookingId:"body->>'bookingId'",childId:"body->>'childId'",childIds:"body->'childIds'",
  activeBookingId:"body->>'activeBookingId'",driverId:"body->>'driverId'",accountSource:"body->>'accountSource'",
  requestedDriverId:"body->>'requestedDriverId'",assignedDriverId:"body->>'assignedDriverId'",qaIntent:"body->>'qaIntent'"};
const live=['quoted','awaiting_driver','driver_searching','driver_accepted','awaiting_payment','active'];
const mapper={booking:BookingShape,child:ChildShape,request:RequestShape};
const norm=x=>String(x??'').normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase();
const contract=(data)=>{
  const {children,route,quote,driverChoice,requestedDriverId,startDate}=data;
  const sorted=children.map(c=>[norm(c.name),norm(c.school)]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash('sha256').update(JSON.stringify([
    sorted,
    String(route.pickup).trim(),String(route.dropoff).trim(),String(route.pickupTime),String(route.schoolPickupTime),
    Number(route.pickupCoordinates?.lat),Number(route.pickupCoordinates?.lng),Number(route.dropoffCoordinates?.lat),Number(route.dropoffCoordinates?.lng),
    quote.vehicleType,quote.workingDays,driverChoice,driverChoice==='existing'?norm(requestedDriverId):'',startDate?String(startDate):''
  ])).digest('hex');
};
class AbortMutation extends Error {}
const id=()=>randomBytes(12).toString('hex');

export function schoolQaRouter(db,verifyParent,{harden=true,failAt=()=>false,gateway=()=>({paid:false})}={}){
  const state=new AsyncLocalStorage();
  const tx=()=>state.getStore();
  const sql=()=>tx()?.client??db;
  function where(kind,filter){
    const args=[kind];
    const bind=value=>'$'+args.push(String(value));
    const build=f=>Object.entries(f).map(([key,val])=>{
      if(key==='$or')return '('+val.map(x=>'('+build(x)+')').join(' OR ')+')';
      if(!Object.hasOwn(fields,key))throw Error('Unsupported QA field');
      const col='('+fields[key]+')';
      if(val===null)return col+' IS NULL';
      if(val&&Object.hasOwn(val,'$ne'))return col+' IS DISTINCT FROM '+bind(val.$ne);
      if(val&&Object.hasOwn(val,'$in')){
        const list='$'+args.push(val.$in.map(String))+'::text[]';
        if(key==='childIds')return "EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE("+col+",'[]'::jsonb)) AS ids(ref) WHERE ref=ANY("+list+"))";
        return col+'=ANY('+list+')';
      }
      return col+'='+bind(val);
    }).join(' AND ');
    return {args,w:['kind=$1',build(filter)].filter(Boolean).join(' AND ')};
  }
  async function select(kind,filter,one=false){
    const {args,w}=where(kind,filter);
    const r=await sql().query('SELECT body FROM '+dbTable+' WHERE '+w+' ORDER BY id'+(one?' LIMIT 1':''),args);
    return one?r.rows[0]?.body??null:r.rows.map(x=>x.body);
  }
  const chain=execute=>({
    select(){return this;},
    lean(){return execute();},
    then(resolve,reject){return execute().then(resolve,reject);},
  });
  async function update(kind,filter,patch,one=false){
    const {w,args}=where(kind,filter);
    const v='$'+args.push(JSON.stringify(patch));
    const r=await sql().query('UPDATE '+dbTable+' SET body=body || '+v+'::jsonb WHERE '+w+' RETURNING body',args);
    return one?r.rows[0]?.body??null:{matchedCount:r.rows.length};
  }
  function model(kind){
    return {
      findOne:f=>chain(()=>select(kind,f,true)),
      find:f=>chain(()=>select(kind,f)),
      findById:i=>select(kind,{_id:i},true),
      findOneAndUpdate:(f,p)=>update(kind,f,p.$set,true),
      updateOne:(f,p)=>update(kind,f,p.$set),
      async deleteMany(f){const {w,args}=where(kind,f);await sql().query('DELETE FROM '+dbTable+' WHERE '+w,args);},
      async create(values){
        if(kind==='request'&&failAt('before_request'))throw Error('QA request insert failure');
        const instant=new Date(), generated={...values,_id:id(),createdAt:instant,updatedAt:instant,__v:0};
        const document=new mapper[kind](generated);
        if(document.validateSync())throw Error('Booking fixture failed application model validation');
        const body=JSON.parse(JSON.stringify(document.toObject({depopulate:true,virtuals:false})));
        if(kind==='booking'&&tx()?.intent)body.qaIntent=tx().intent;
        await sql().query('INSERT INTO '+dbTable+'(kind,id,parent_id,body) VALUES($1,$2,$3,$4::jsonb)',[kind,body._id,body.parentId,JSON.stringify(body)]);
        if(kind==='booking')Object.defineProperty(body,'save',{enumerable:false,value:()=>update(kind,{_id:body._id,parentId:body.parentId},{driverRequestId:body.driverRequestId})});
        return body;
      },
    };
  }
  const Booking=model('booking'), Child=model('child'), Driver=model('driver'), DriverRequest=model('request'), BookingPayment=model('payment');
  const atomic=(mode,handler)=>async(req,res)=>{
    let answer, http=200;
    const capture={status(value){http=value;return this;},json(body){answer=body;return this;}};
    const beforeParent=req.parent;
    try{
      const work=async client=>{
        if(harden){
          const parentId=String(beforeParent._id);
          await client.query('INSERT INTO booking_routes_qa.parent_locks(parent_id) VALUES($1) ON CONFLICT DO NOTHING',[parentId]);
          await client.query('SELECT parent_id FROM booking_routes_qa.parent_locks WHERE parent_id=$1 FOR UPDATE',[parentId]);
        }
        return state.run({client,intent:null},async()=>{
          req.parent={...beforeParent,save:async()=>update('parent',{_id:beforeParent._id},{driverId:req.parent.driverId,driverIds:req.parent.driverIds})};
          await handler(req,capture);
          if(harden&&mode==='cancel'&&http===200&&failAt('before_cancel_commit'))throw Error('QA late cancellation failure');
          if(harden&&http>=400)throw new AbortMutation();
        });
      };
      if(harden)await db.transaction(work);else await work(db);
    }catch(error){
      if(!(error instanceof AbortMutation))return res.status(500).json({success:false,message:'Staging command failed and was rolled back'});
    }finally{req.parent=beforeParent;}
    return res.status(http).json(answer);
  };
  const router=express.Router();
  registerSchoolBookingQa(router,{
    verifyParent,Booking,Child,Driver,DriverRequest,BookingPayment,atomic,
    admission:async(parent,payload)=>{
      if(!harden)return null;
      tx().intent=contract(payload);
      const booking=await select('booking',{parentId:parent,qaIntent:tx().intent,status:{$in:live}},true);
      if(!booking)return null;
      const request=await select('request',{_id:booking.driverRequestId,parentId:parent},true);
      if(!request)throw Error('A matching driver request was not found');
      return {booking,request,targetDriverId:booking.requestedDriverId||null,offerSent:request.matchingStatus==='Offered'};
    },
    removeCancelledBookingChildren:booking=>removeCancelledBookingChildren(booking,{Booking,Child}),
    // No live provider, admin channel, or notifications in this staging harness.
    dispatchNextOfferBatch:async({requestId})=>({request:await select('request',{_id:requestId},true),offersSent:0}),
    reconcilePayment:async()=>gateway(),
    notifyBookingStatus:async()=>{},
  });
  return router;
}
