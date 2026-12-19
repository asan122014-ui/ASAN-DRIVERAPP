// Read only an externally reviewed school authority snapshot, never signup input.
import {createHash} from 'node:crypto';
const refPattern=/^[A-Za-z0-9][A-Za-z0-9:-]{2,127}$/;
const digestPattern=/^[0-9a-f]{64}$/;
const mailPattern=/^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const bad=()=>Object.assign(new Error('Trusted school authority source is not ready.'),{code:'SQL_INSTITUTE_AUTHORITY_SOURCE_HELD'});
const text=(s,max)=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=max&&!/[\x00-\x1f\x7f]/.test(s);
const exactKeys=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
export function createInstituteAuthorityDirectory(snapshot,{expectedSha256,now=()=>Date.now()}={}){
 if(!Buffer.isBuffer(snapshot)||snapshot.length===0||snapshot.length>5_000_000||!digestPattern.test(expectedSha256??'')||
  createHash('sha256').update(snapshot).digest('hex')!==expectedSha256)throw bad();
 let data;try{data=JSON.parse(snapshot.toString('utf8'));}catch{throw bad();}
 if(!exactKeys(data,['schema','asOf','expiresAt','schools'])||data.schema!==1||!Array.isArray(data.schools)||!data.schools.length||data.schools.length>20_000)throw bad();
 const start=Date.parse(data.asOf), end=Date.parse(data.expiresAt);
 const current=()=>{const ms=Number(now());return Number.isFinite(ms)&&start<=ms&&ms<end;};
 if(!(start<end)||end-start>30*86400000||!current())throw bad();
 const verified=new Map();
 for(const r of data.schools){
  if(!exactKeys(r,['schoolReference','schoolName','ownerEmail','campus','sourceReference'])||!refPattern.test(r.schoolReference??'')||!text(r.schoolName,200)||
   !text(r.ownerEmail,254)||!mailPattern.test(r.ownerEmail)||r.ownerEmail!==r.ownerEmail.toLowerCase()||!text(r.sourceReference,200)||
   !exactKeys(r.campus,['lat','lng','address'])||!text(r.campus.address,500)||typeof r.campus.lat!=='number'||typeof r.campus.lng!=='number'||
   !Number.isFinite(r.campus.lat)||!Number.isFinite(r.campus.lng)||Math.abs(r.campus.lat)>90||Math.abs(r.campus.lng)>180||verified.has(r.schoolReference))throw bad();
  verified.set(r.schoolReference,Object.freeze({status:'verified',schoolReference:r.schoolReference,schoolName:r.schoolName,ownerEmail:r.ownerEmail,campus:Object.freeze({...r.campus})}));
 }
 return Object.freeze({async resolveVerifiedOwner(ref){
  if(!current())throw bad();
  return typeof ref==='string'&&refPattern.test(ref)?verified.get(ref)??null:null;
 }});
}
