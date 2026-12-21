import multer from 'multer';
import sharp from 'sharp';
import {documentFields} from '../../institute/enrollmentPolicy.js';

// PostgreSQL-only composition. The injected service must repeat current
// session, tenant, role, reservation and exact asset checks itself.
const id=/^[a-f0-9]{24}$/i;
const uploadSize=10*1024*1024;
const normalizedSize=5*1024*1024;
const allowedFields=new Set(documentFields);
const readRoles=new Set(['Institute Admin','Transport Manager']);
const unavailable='Institute documents are temporarily unavailable.';
const noStore=res=>res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'});
const reject=(res,status,message)=>res.status(status).json({message});
const validOrigin=value=>{try{const u=new URL(value);return u.protocol==='https:'&&u.origin===value&&!u.username&&!u.password;}catch{return false;}};
export const instituteDocumentBearer=req=>{const t=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')??'')?.[1];return t&&t.length<=8192?t:null;};
function failure(res,error){
 const status=[400,401,403,404,409,413,429].includes(error?.status)?error.status:503;
 const messages={400:'Check the document type and image.',401:'Sign in again.',403:'Document access is restricted.',404:'Document not found.',409:'The document changed. Try again.',413:'Upload one image of at most 10 MB.',429:'Please wait before uploading another document.'};
 return reject(res,status,messages[status]??unavailable);
}
function originalName(value,field){
 const label=typeof value==='string'?value.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g,'').trim():null;
 return label?.length?label.slice(0,150):field+'.jpg';
}
const parse=multer({storage:multer.memoryStorage(),limits:{fileSize:uploadSize,files:1,fields:1,fieldNameSize:24,fieldSize:80,parts:3,headerPairs:40}}).single('image');
const normalize=buffer=>sharp(buffer,{limitInputPixels:40000000,failOn:'error',pages:1}).rotate()
 .resize({width:2400,height:2400,fit:'inside',withoutEnlargement:true}).jpeg({quality:88}).toBuffer();

export function mountSqlInstituteDocuments(panel,{enabled=false,service,readOrigin,parseImage=parse,normalizeImage=normalize}={}){
 const available=enabled===true&&validOrigin(readOrigin)&&typeof service?.upload==='function'&&typeof service?.read==='function';
 let active=0;
 function scope(req,res,upload){
  noStore(res);
  const bearer=instituteDocumentBearer(req),principal=req.user;
  if(!bearer||!id.test(principal?.id??principal?._id??'')||!id.test(principal?.instituteId??'')){reject(res,401,'Sign in again.');return;}
  if(upload?principal.role!=='Institute Admin':!readRoles.has(principal.role)){reject(res,403,'Document access is restricted.');return;}
  if(!available){reject(res,503,unavailable);return;}
  return {token:bearer,principal};
 }
 panel.post('/enrollment/documents',(req,res)=>{
  const auth=scope(req,res,true);if(!auth)return;
  const contentType=req.get('content-type')??'',len=req.get('content-length');
  if(contentType.length>512||!/^multipart\/form-data\s*;/i.test(contentType)||!/boundary=(?:"[^"\r\n]{1,70}"|[^;\s]{1,70})(?:\s*;|\s*$)/i.test(contentType))return reject(res,400,'Upload one multipart image.');
  if(len!==undefined&&(!/^\d{1,12}$/.test(len)||Number(len)>uploadSize+65536))return reject(res,413,'Upload one image of at most 10 MB.');
  if(active>=2)return reject(res,429,'Please wait before uploading another document.');
  active++;
  let started=false,released=false;
  const release=()=>{if(!released){released=true;active--;}};
  const onAbort=()=>{if(!started){started=true;release();}};
  req.once('aborted',onAbort);
  const finish=async error=>{
   if(started)return;
   started=true;req.off('aborted',onAbort);
   try{
    if(error)return reject(res,error.code==='LIMIT_FILE_SIZE'?413:400,'Upload one image of at most 10 MB.');
    if(req.aborted)return;
    const field=req.body?.field,buf=req.file?.buffer;
    if(Object.keys(req.body??{}).length!==1||!allowedFields.has(field)||!Buffer.isBuffer(buf)||!buf.length||buf.length>uploadSize)return reject(res,400,'Choose a document type and image.');
    const name=originalName(req.file.originalname,field);
    let jpeg;try{jpeg=await normalizeImage(buf);}catch{return reject(res,400,'The image could not be decoded.');}
    if(!Buffer.isBuffer(jpeg)||jpeg.length<4||jpeg.length>normalizedSize||jpeg[0]!==255||jpeg[1]!==216||jpeg.at(-2)!==255||jpeg.at(-1)!==217)return reject(res,400,'The image could not be processed.');
    if(req.aborted)return;
    const asset=await service.upload({...auth,field,jpeg,name});
    if(!id.test(asset?.id??'')||asset.field!==field)return reject(res,503,unavailable);
    return res.status(201).json({id:asset.id,field,name:originalName(asset.name??name,field)});
   }catch(err){if(!req.aborted)return failure(res,err);}
   finally{release();}
  };
  try{parseImage(req,res,error=>{void finish(error);});}catch(error){void finish(error);}
 });
 panel.head('/enrollment/documents/:id',(_req,res)=>{noStore(res);return res.status(405).end();});
 panel.get('/enrollment/documents/:id',async(req,res)=>{
  const auth=scope(req,res,false);if(!auth)return;
  const assetId=req.params.id;if(!id.test(assetId??''))return reject(res,404,'Document not found.');
  try{
   const result=await service.read({...auth,assetId:assetId.toLowerCase()});
   const value=result?.url;
   if(typeof value!=='string'||value.length>4096||/[\r\n]/.test(value))return reject(res,503,unavailable);
   let url;try{url=new URL(value);}catch{return reject(res,503,unavailable);}
   if(url.origin!==readOrigin||url.username||url.password||url.hash||!url.search)return reject(res,503,unavailable);
   return res.json({url:value});
  }catch(error){return failure(res,error);}
 });
}
