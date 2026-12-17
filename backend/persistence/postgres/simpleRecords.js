import { randomBytes } from 'node:crypto';
import BillingSettings from '../../models/BillingSettings.js';
import WebsiteEnquiry from '../../models/WebsiteEnquiry.js';
import Announcement from '../../models/Announcement.js';
import Location from '../../models/Location.js';
import DemoEnquiry from '../../institute/models/DemoEnquiry.js';
import {pushDeliveryState} from '../../services/announcementPolicy.js';

const models={billingsettings:BillingSettings,websiteenquiries:WebsiteEnquiry,announcements:Announcement,locations:Location,institute_demo_enquiries:DemoEnquiry};
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const id=()=>randomBytes(12).toString('hex');
export function createSimpleRecords(database){
 if(!database || typeof database.query!=='function'||typeof database.connect!=='function')throw new TypeError('A PostgreSQL connection pool is required');
 const modelFor=name=>{if(!Object.hasOwn(models,name))throw new TypeError('Unsupported simple record');return models[name];};
 const fieldsFor=model=>[...new Set(Object.keys(model.schema.paths).map(k=>k.split('.')[0]))];
 const hydrate=(model,row)=>row?new model(row).toJSON():null;
 async function prepare(model,input){
  const doc=new model(input);await doc.validate();return doc.toObject({virtuals:false,transform:false});
 }
 async function insert(name,input,connection=database){
  const model=modelFor(name),data=await prepare(model,{...input,_id:input._id??id(),createdAt:input.createdAt??new Date(),updatedAt:input.updatedAt??new Date()});
  const keys=fieldsFor(model).filter(k=>data[k]!==undefined);
  const values=keys.map(k=>{const value=data[k],path=model.schema.path(k);if(path?.instance==='ObjectId')return value?.toString()??null;if(value!==null&&(path?.instance==='Array'||path?.instance==='Mixed'||path?.schema||!path))return JSON.stringify(value);return value;});
  const result=await connection.query(`INSERT INTO asan_app.${quote(name)} (${keys.map(quote).join(',')}) VALUES (${keys.map((_,i)=>'$'+(i+1)).join(',')}) RETURNING *`,values);
  return hydrate(model,result.rows[0]);
 }
 async function list(name,{limit=20,offset=0,filter={}}={}){
  const model=modelFor(name),allowed=fieldsFor(model);
  if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0)throw new TypeError('Invalid pagination');
  const values=[],where=[];
  for(const [key,value] of Object.entries(filter)){
   if(!allowed.includes(key)||key.includes('.')||value!==null&&typeof value==='object')throw new TypeError('Unsupported lookup');
   if(value===null)where.push(quote(key)+' IS NULL');else{values.push(value);where.push(quote(key)+' = $'+values.length);}
  }
  values.push(limit,offset);
  const result=await database.query(`SELECT * FROM asan_app.${quote(name)}${where.length?' WHERE '+where.join(' AND '):''} ORDER BY "createdAt" DESC NULLS LAST,"_id" DESC LIMIT $${values.length-1} OFFSET $${values.length}`,values);
  return result.rows.map(row=>hydrate(model,row));
 }
 async function byId(name,recordId){const model=modelFor(name);return hydrate(model,(await database.query(`SELECT * FROM asan_app.${quote(name)} WHERE "_id"=$1`,[String(recordId)])).rows[0]);}
 async function updateEnquiryStatus(name,recordId,status){
  if(!['websiteenquiries','institute_demo_enquiries'].includes(name))throw new TypeError('Unsupported status update');
  const model=modelFor(name),allowed=model.schema.path('status').enumValues;
  if(!allowed.includes(status))throw Object.assign(new Error('Invalid enquiry status'),{name:'ValidationError'});
  return hydrate(model,(await database.query(`UPDATE asan_app.${quote(name)} SET status=$1,"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"=$2 RETURNING *`,[status,String(recordId)])).rows[0]);
 }
 async function announcementArchive(page=1){
  if(!Number.isSafeInteger(page)||page<1||page>1000000)throw new TypeError('Invalid announcement page');
  const data=await list('announcements',{limit:15,offset:(page-1)*15});
  const total=Number((await database.query('SELECT count(*) AS total FROM asan_app.announcements')).rows[0].total);
  const deliveries=data.length?(await database.query('SELECT "announcementId","tokenCount","acceptedCount","failedCount","expiresAt" FROM asan_app.announcementdeliveries WHERE "announcementId"=ANY($1::text[])',[data.map(item=>String(item._id))])).rows:[];
  const groups=new Map(data.map(item=>[String(item._id),{inbox:0,accepted:0,partial:0,partial_pending:0,pending:0,no_device:0,failed:0,expired:0}]));
  for(const row of deliveries){const group=groups.get(row.announcementId);group.inbox++;group[pushDeliveryState({...row,tokenCount:Number(row.tokenCount),acceptedCount:Number(row.acceptedCount),failedCount:Number(row.failedCount)})]++;}
  return {data:data.map(item=>({...item,delivery:groups.get(String(item._id))})),total,page,pages:Math.ceil(total/15)};
 }
 // A transaction-scoped advisory lock serializes default creation and updates.
 // pool.connect() pins BEGIN/COMMIT and every statement to the same connection.
 async function billing(patch,{authorize}={}){
  const client=await database.connect();
  try{
   await client.query('BEGIN');if(authorize)await authorize(client);await client.query('SELECT pg_advisory_xact_lock(73100421)');
   let row=(await client.query('SELECT * FROM asan_app.billingsettings WHERE "isActive"=true ORDER BY "updatedAt" DESC NULLS LAST,"_id" DESC LIMIT 1 FOR UPDATE')).rows[0];
   if(patch){
    const keys=Object.keys(patch),allowed=['ratePerKm','platformCommission','billingType','minimumFare','paymentDueDays'];
    if(!keys.length||keys.some(k=>!allowed.includes(k)))throw Object.assign(new Error('Invalid billing fields'),{name:'ValidationError'});
    if(patch.paymentDueDays!==undefined&&!Number.isInteger(Number(patch.paymentDueDays)))throw Object.assign(new Error('Payment due days must be a positive whole number'),{name:'ValidationError'});
    const data=await prepare(BillingSettings,{...row,...patch,_id:row?._id??id(),isActive:true});
    if(row){
     const values=allowed.map(k=>data[k]);values.push(new Date(),row._id);
     row=(await client.query(`UPDATE asan_app.billingsettings SET ${allowed.map((k,i)=>quote(k)+'=$'+(i+1)).join(',')},"updatedAt"=$6 WHERE "_id"=$7 RETURNING *`,values)).rows[0];
    }else row=await insert('billingsettings',data,client);
    await client.query('UPDATE asan_app.billingsettings SET "isActive"=false,"updatedAt"=CURRENT_TIMESTAMP WHERE "_id"<>$1 AND "isActive"=true',[String(row._id)]);
   }else if(!row)row=await insert('billingsettings',{},client);
   await client.query('COMMIT');return hydrate(BillingSettings,row);
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
 return Object.freeze({create:insert,list,byId,updateEnquiryStatus,announcementArchive,
  latestLocation:async driverId=>(await list('locations',{limit:1,filter:{driverId:String(driverId).trim().toUpperCase()}}))[0]??null,
  getBillingSettings:()=>billing(),updateBillingSettings:(patch,options)=>billing(patch,options)});
}

export function attachSimpleRecords(app,database){
 const repository=createSimpleRecords(database);app.locals.simpleRecords=repository;return repository;
}
