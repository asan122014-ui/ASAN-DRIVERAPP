import {randomBytes} from 'node:crypto';
import Driver from '../../models/Driver.js';
import Parent from '../../models/Parent.js';
import Child from '../../models/Child.js';
import Record from '../../institute/models/Record.js';
import Invoice from '../../models/Invoice.js';
import Notification from '../../models/Notification.js';
import PushDelivery from '../../models/PushDelivery.js';
import Asset from '../../institute/models/EnrollmentAsset.js';
import AdminLog from '../../models/AdminLog.js';
import RejectedDriver from '../../models/RejectedDriver.js';

const types={drivers:Driver,parents:Parent,children:Child,institute_records:Record,invoices:Invoice,notifications:Notification,pushdeliveries:PushDelivery,instituteenrollmentassets:Asset,adminlogs:AdminLog,rejecteddrivers:RejectedDriver};
const quote=s=>'"'+s.replaceAll('"','""')+'"';
export async function saveEntity(client,table,input){
 const Model=types[table];if(!Model)throw new TypeError('Unsupported entity');
 const model=new Model({...input,_id:input._id??randomBytes(12).toString('hex'),createdAt:input.createdAt??new Date(),updatedAt:new Date()});
 await model.validate();const row=model.toObject({virtuals:false,transform:false,flattenMaps:true});
 const keys=[...new Set(Object.keys(Model.schema.paths).map(k=>k.split('.')[0]))].filter(k=>row[k]!==undefined);
 const values=keys.map(k=>{const value=row[k],path=Model.schema.path(k);if(value===null)return null;if(path?.instance==='ObjectId')return value.toString();if(!path||path.instance==='Array'||path.instance==='Mixed'||path.instance==='Map'||path.schema)return JSON.stringify(value);return value;});
 const result=await client.query(`INSERT INTO asan_app.${quote(table)} (${keys.map(quote).join(',')}) VALUES (${keys.map((_,i)=>'$'+(i+1)).join(',')}) ON CONFLICT ("_id") DO UPDATE SET ${keys.filter(k=>!['_id','createdAt'].includes(k)).map(k=>quote(k)+'=EXCLUDED.'+quote(k)).join(',')} RETURNING *`,values);
 return new Model(result.rows[0]).toObject({virtuals:false,transform:false});
}
