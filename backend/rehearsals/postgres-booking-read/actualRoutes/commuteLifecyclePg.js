import assert from 'node:assert/strict';
import DriverRequestShape from '../../../models/DriverRequest.js';

const table='booking_routes_qa.records';
const kinds=new Set(['request','parent','child','driver','booking']);
const fields={_id:'id',parentId:'parent_id',requestType:"body->>'requestType'",status:"body->>'status'",
  'commute.mode':"body#>>'{commute,mode}'",createdAt:"body->>'createdAt'",driverId:"body->>'driverId'",
  accountSource:"body->>'accountSource'"};
const projected=(input,names)=>names?Object.fromEntries(['_id',...names.split(/\s+/)].filter(k=>input[k]!==undefined).map(k=>[k,input[k]])):input;
export function commutePg(db){
  function where(kind,filter){
    assert.ok(kinds.has(kind));
    const args=[kind],parts=['kind=$1'];
    for(const [key,v] of Object.entries(filter)){
      assert.ok(Object.hasOwn(fields,key),'Unsupported staging column');
      const col='('+fields[key]+')';
      const arg=x=>'$'+args.push(x instanceof Date?x.toISOString():String(x));
      if(v===null)parts.push(col+' IS NULL');
      else if(v&&Object.hasOwn(v,'$ne'))parts.push(col+' IS DISTINCT FROM '+arg(v.$ne));
      else if(v&&Object.hasOwn(v,'$in'))parts.push(col+'=ANY($'+args.push(v.$in.map(String))+'::text[])');
      else parts.push(col+'='+arg(v));
    }
    return {w:parts.join(' AND '),args};
  }
  function chain(kind,filter,one){
    let max=one?1:500,sort=false;
    const pop=[];
    const exec=async()=>{
      const {w,args}=where(kind,filter);
      const {rows}=await db.query('SELECT body FROM '+table+' WHERE '+w+(sort?" ORDER BY (body->>'createdAt') DESC NULLS LAST,id DESC":'')+' LIMIT '+max,args);
      const docs=[];
      for(const row of rows){
        const d=row.body;
        if(d.createdAt)d.createdAt=new Date(d.createdAt);
        const ownerId=d.parentId;
        for(const {name,fields,target} of pop){
          const ref=d[name];
          const ownerFilter=name==='childId' || name==='bookingId'?{parentId:ownerId}:{};
          const linked=ref?await chain(target,{_id:ref,...ownerFilter},true):null;
          if(linked) d[name]=projected(linked,fields);
          else d[name]=null;
        }
        Object.defineProperty(d,'toObject',{value:()=>({...d}),enumerable:false});
        docs.push(d);
      }
      return one?docs[0]??null:docs;
    };
    return {
      // Fields that reach HTTP responses are explicitly selected by the pinned route
      // or projected below for Admin's linked objects.
      select(){return this;},
      sort(){sort=true;return this;},
      limit(n){assert.ok(Number.isInteger(n)&&n>0&&n<=500);max=n;return this;},
      populate(name,fields){const target={parentId:'parent',childId:'child',bookingId:'booking'}[name];assert.ok(target);pop.push({name,fields,target});return this;},
      lean(){return exec();},
      then(resolve,reject){return exec().then(resolve,reject);},
    };
  }
  const mutate=(f)=>db.transaction(f);
  const queryModel=kind=>({find:(f={})=>chain(kind,f,false),findById:id=>chain(kind,{_id:id},true),findOne:f=>chain(kind,f,true)});
  const DriverRequest={
    ...queryModel('request'),
    async create(payload){
      const time=new Date();
      const doc=new DriverRequestShape({...payload,createdAt:time,updatedAt:time});
      const check=doc.validateSync();
      if(check)throw Error('Stage request did not pass pinned model validation');
      const body=JSON.parse(JSON.stringify(doc.toObject({depopulate:true,virtuals:false})));
      try{
        await mutate(c=>c.query('INSERT INTO '+table+"(kind,id,parent_id,body) VALUES('request',$1,$2,$3::jsonb)",
          [body._id,body.parentId,JSON.stringify(body)]));
      }catch(e){if(e.code==='23505')throw Object.assign(new Error('Request exists'),{code:11000});throw e;}
      return body;
    },
    async findOneAndUpdate(filter,patch){
      const {w,args}=where('request',filter);
      const x='$'+args.push(JSON.stringify({...patch.$set,updatedAt:new Date()}));
      const {rows}=await mutate(c=>c.query('UPDATE '+table+' SET body=body||'+x+'::jsonb WHERE '+w+' RETURNING body',args));
      return rows[0]?.body??null;
    },
    async deleteOne(filter){
      const {w,args}=where('request',filter);
      const {rows}=await mutate(c=>c.query('DELETE FROM '+table+' WHERE '+w+' RETURNING id',args));
      return {deletedCount:rows.length};
    },
  };
  return {DriverRequest,Child:queryModel('child'),Driver:queryModel('driver')};
}
