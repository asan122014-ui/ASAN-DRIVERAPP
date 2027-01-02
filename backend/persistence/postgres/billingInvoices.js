import {randomBytes} from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';

const fail=(message,status=400,code)=>Object.assign(new Error(message),{status,code});
const id=value=>{if(typeof value!=='string'||!/^[a-f0-9]{24}$/.test(value))throw fail('Invalid identifier.');return value;};
const invoiceFields=['_id','billingSource','instituteId','instituteName','routeName','driverId','invoiceNumber','month','generatedAt','completedDays','totalDistance','ratePerKm','baseAmount','platformCommission','totalAmount','dueDate','status','paymentMethod','paymentStatus','paidAt','razorpayPaymentId','remarks','createdAt','updatedAt','couponCode','couponAppliedAt','waivedAmount'];
const moneyFields=['baseAmount','platformCommission','totalAmount','waivedAmount'];
const moneyHold=()=>fail('A stored invoice amount needs review before it can be used.',409,'INVOICE_MONEY_REVIEW');
export function invoiceMoneyPaise(value){
 const text=typeof value==='string'?value:String(value??'');
 if(!/^\d+(?:\.\d+)?$/.test(text))throw moneyHold();
 const [whole,fraction='']=text.split('.');if(fraction.length>2&&/[^0]/.test(fraction.slice(2)))throw moneyHold();
 const paise=BigInt(whole)*100n+BigInt(fraction.slice(0,2).padEnd(2,'0'));
 if(paise>BigInt(Number.MAX_SAFE_INTEGER))throw moneyHold();return paise;
}
const decimal=paise=>(paise/100n).toString()+'.'+(paise%100n).toString().padStart(2,'0');
export function invoiceMoneyRupees(value){const paise=invoiceMoneyPaise(value),number=Number(decimal(paise));if(invoiceMoneyPaise(number.toFixed(2))!==paise)throw moneyHold();return number;}
function monthAt(date){if(!Number.isFinite(date.getTime()))throw TypeError('Invalid billing clock');return new Date(+date+19800000).toISOString().slice(0,7);}
function pageInput(query={}){
 const parse=(value,fallback,max)=>{if(value===undefined)return fallback;if(typeof value!=='string'&&typeof value!=='number')throw fail('Invalid pagination.');const text=String(value);if(!/^[1-9]\d*$/.test(text))throw fail('Invalid pagination.');const n=Number(text);if(!Number.isSafeInteger(n)||n>max)throw fail('Invalid pagination.');return n;};
 return {page:parse(query.page,1,10000),limit:parse(query.limit,50,100)};
}
const bearer=req=>{const match=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')??'');if(!match||match[1].length>8192)throw fail('Sign in again.',401);return match[1];};
const actorKind=token=>{const hint=jwt.decode(token);if(!hint||typeof hint!=='object'||!['parent','driver','admin','institute'].includes(hint.tokenType))throw fail('Sign in again.',401);return hint.tokenType;};

/** Opt-in SQL billing reads and explicit fixed-fee batches. No providers or workers. */
export function createPostgresBillingInvoices(pool,{sessions,clock=()=>new Date(),cashfreeSandboxReads=false}={}){
 if(typeof pool?.query!=='function'||typeof pool?.connect!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('An owned PostgreSQL pool and SQL session verifier are required');
 const invoiceRouter=express.Router(),instituteFinanceRouter=express.Router();
 const visibleFields=cashfreeSandboxReads===true?[...invoiceFields,'cashfreeOrderId','cashfreePaymentId']:invoiceFields;
 const now=()=>{const date=new Date(clock());if(!Number.isFinite(+date))throw TypeError('Invalid billing clock');return date;};
 async function transaction(task){const client=await pool.connect();try{await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');const result=await task(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}finally{client.release();}}
 async function authenticated(client,token,kind){return sessions.verifyAccess(token,{kind},client);}
 function invoice(row,{populateParent=false}={}){
  const result=Object.fromEntries(visibleFields.filter(k=>row[k]!==undefined).map(k=>[k,row[k]]));
  for(const key of moneyFields)if(result[key]!=null)result[key]=invoiceMoneyRupees(result[key]);
  for(const key of ['completedDays','totalDistance','ratePerKm'])if(result[key]!=null){const n=Number(result[key]);if(!Number.isFinite(n)||n<0)throw moneyHold();result[key]=n;}
  result.totalAmountPaise=invoiceMoneyPaise(row.totalAmount).toString();
  if(!['Pending','Paid','Processing','Overdue','Cancelled'].includes(row.status)||!['Pending','Success','Failed'].includes(row.paymentStatus)||(row.status==='Paid')!==(row.paymentStatus==='Success'))throw fail('This invoice payment state needs reconciliation.',409,'INVOICE_STATE_REVIEW');
  result.parentId=populateParent?row.parentRef:row.parentId;result.childId=row.childRef;
  result.isPaid=row.status==='Paid'&&row.paymentStatus==='Success';result.isOverdue=!['Paid','Cancelled'].includes(row.status)&&new Date(row.dueDate)<now();
  return result;
 }
 const joined=`SELECT ${visibleFields.map(key=>'i."'+key+'"').join(',')},i."parentId",i."childId",jsonb_build_object('_id',p."_id",'name',p.name,'email',p.email,'phone',p.phone) AS "parentRef",jsonb_build_object('_id',c."_id",'name',c.name,'school',c.school,'grade',c.grade) AS "childRef" FROM asan_app.invoices i JOIN asan_app.parents p ON p."_id"=i."parentId" JOIN asan_app.children c ON c."_id"=i."childId"`;
 function tenantWhere(actor,values){values.push(actor.instituteId??null);return ` AND i."instituteId" IS NOT DISTINCT FROM $${values.length}::text`;}
 async function rows(client,where,values,query,populateParent){const {page,limit}=pageInput(query);const total=Number((await client.query('SELECT count(*)::text AS n FROM asan_app.invoices i WHERE '+where,values)).rows[0].n);if(!Number.isSafeInteger(total))throw fail('Invoice count requires review.',409);const result=(await client.query(joined+' WHERE '+where+' ORDER BY i."createdAt" DESC NULLS LAST,i."_id" DESC LIMIT $'+(values.length+1)+' OFFSET $'+(values.length+2),[...values,limit,(page-1)*limit])).rows;return {success:true,count:result.length,data:result.map(row=>invoice(row,{populateParent})),total,page,pages:Math.ceil(total/limit),limit};}
 async function listParentInvoices(token,parentId,query={}){id(parentId);return transaction(async c=>{const actor=await authenticated(c,token,'parent');if(actor.id!==parentId)throw fail('You cannot access another Parent\'s invoices.',403);const values=[parentId],where='i."parentId"=$1'+tenantWhere(actor,values);return rows(c,where,values,query,false);});}
 async function listDriverInvoices(token,driverId,query={}){if(typeof driverId!=='string'||!driverId.trim()||driverId.length>100)throw fail('Invalid Driver ID.');return transaction(async c=>{const actor=await authenticated(c,token,'driver');if(actor.driverId!==driverId.trim().toUpperCase())throw fail('You cannot access another Driver\'s invoices.',403);const values=[actor.driverId],where='i."driverId"=$1'+tenantWhere(actor,values);return rows(c,where,values,query,true);});}
 async function listAdminInvoices(token,query={}){return transaction(async c=>{await authenticated(c,token,'admin');return rows(c,'true',[],query,true);});}
 async function getInvoice(token,invoiceId){id(invoiceId);const kind=actorKind(token);if(!['parent','admin'].includes(kind))throw fail('Use your account invoice list endpoint.',403);return transaction(async c=>{const actor=await authenticated(c,token,kind),values=[invoiceId];let where='i."_id"=$1';if(kind==='parent'){values.push(actor.id);where+=' AND i."parentId"=$2'+tenantWhere(actor,values);}const row=(await c.query(joined+' WHERE '+where,values)).rows[0];if(!row)throw fail('Invoice not found.',404);return {success:true,data:invoice(row,{populateParent:true})};});}
 async function instituteScope(c,token){const actor=await authenticated(c,token,'institute');const institution=(await c.query('SELECT * FROM asan_app.institutes WHERE "_id"=$1 AND name=$2 FOR SHARE',[actor.instituteId,actor.instituteName])).rows[0];if(!institution)throw fail('Institute membership is unavailable.',403);return {actor,institution};}
 async function instituteFinance(token,query={}){return transaction(async c=>{const {institution}=await instituteScope(c,token);const {page,limit}=pageInput({...query,limit:query.limit??50});const receipt=query.view==='receipts';if(query.view!==undefined&&!['receipts','invoices','fees'].includes(query.view))throw fail('Unknown finance view.');const values=[institution._id],where='i."instituteId"=$1 AND i."billingSource"=\'institute_fixed\''+(receipt?' AND i.status=\'Paid\' AND i."paymentStatus"=\'Success\'':'');
  const result=await rows(c,where,values,{page,limit},true);
  const fees=(await c.query(`SELECT c."_id",c.name,c."parentId",c."monthlyTransportFee",c."assignedRouteName",c."driverId",jsonb_build_object('_id',p."_id",'name',p.name) AS "parentRef" FROM asan_app.active_children c JOIN asan_app.active_parents p ON p."_id"=c."parentId" AND p."instituteId"=c."instituteId" AND p."accountSource"='institute' WHERE c."instituteId"=$1 AND c."accountSource"='institute' AND c."isActive"=true AND p."isActive"=true ORDER BY c.name,c."_id" LIMIT 501`,[institution._id])).rows;
  if(fees.length>500)throw fail('Fee directory exceeds this page. Paginated student-fee browsing is required.',503,'INSTITUTE_FEE_DIRECTORY_HOLD');
  if((await c.query(`SELECT 1 FROM asan_app.invoices WHERE "instituteId"=$1 AND "billingSource"='institute_fixed' AND (status IS NULL OR "paymentStatus" IS NULL OR "totalAmount" IS NULL OR "totalAmount"<>trunc("totalAmount",2) OR (status='Paid') IS DISTINCT FROM ("paymentStatus"='Success')) LIMIT 1`,[institution._id])).rowCount)throw fail('Invoice amounts or payment states need reconciliation.',409,'INVOICE_STATE_REVIEW');
  const totals=(await c.query(`SELECT coalesce(sum("totalAmount") FILTER(WHERE status='Paid' AND "paymentStatus"='Success'),0)::text AS collected,coalesce(sum("totalAmount") FILTER(WHERE status IN('Pending','Overdue','Processing')),0)::text AS outstanding,coalesce(sum("totalAmount") FILTER(WHERE status IN('Pending','Overdue','Processing') AND "dueDate"<$2),0)::text AS overdue FROM asan_app.invoices WHERE "instituteId"=$1 AND "billingSource"='institute_fixed'`,[institution._id,now()])).rows[0];
  const summary=Object.fromEntries(Object.entries(totals).map(([key,value])=>[key,invoiceMoneyRupees(value)]));
  return {invoices:result.data,fees:fees.map(row=>({...row,parentId:row.parentRef,parentRef:undefined,monthlyTransportFee:row.monthlyTransportFee==null?null:invoiceMoneyRupees(row.monthlyTransportFee)})),summary,total:result.total,page,pages:result.pages,limit,generationPolicy:'explicit-reviewed-batch'};
 });}
 async function generateCurrentInstituteFees(token,{kind='institute',instituteId,afterChildId='',limit=100}={}){
  if(!Number.isSafeInteger(limit)||limit<1||limit>500)throw fail('Invalid batch size.');if(afterChildId)id(afterChildId);if(!['admin','institute'].includes(kind))throw fail('Fee generation access is restricted.',403);
  return transaction(async c=>{
   const actor=await authenticated(c,token,kind);let institution;
   if(kind==='admin'){if(actor.role!=='superadmin')throw fail('Super Admin access required.',403);id(instituteId);institution=(await c.query('SELECT * FROM asan_app.institutes WHERE "_id"=$1 FOR SHARE',[instituteId])).rows[0];}
   else {if(!['Institute Admin','Accounts/Admin Staff'].includes(actor.role))throw fail('Fee generation access is restricted.',403);if(instituteId!==undefined&&instituteId!==actor.instituteId)throw fail('Cross-institute access denied.',403);institution=(await c.query('SELECT * FROM asan_app.institutes WHERE "_id"=$1 AND name=$2 FOR SHARE',[actor.instituteId,actor.instituteName])).rows[0];}
   if(!institution)throw fail('Institute not found.',404);const date=now(),month=monthAt(date);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['institute-fee:'+institution._id+':'+month]);
   const batch=(await c.query(`SELECT "_id","parentId","instituteId","accountSource","isActive","deletedAt","instituteName","assignedRouteId","assignedRouteName","driverId","monthlyTransportFee" FROM asan_app.active_children WHERE "instituteId"=$1 AND "accountSource"='institute' AND "isActive"=true AND "_id">$2 ORDER BY "_id" LIMIT $3`,[institution._id,afterChildId,limit+1])).rows;
   const selected=batch.slice(0,limit),held=[],created=[],existing=[];
   // Match checkout ordering: current Parent before its existing invoice. Never
   // lock an already-issued invoice's child merely to preserve its snapshot.
   const parents=(await c.query('SELECT "_id","isActive","deletedAt","accountSource","instituteId" FROM asan_app.parents WHERE "_id"=ANY($1::text[]) ORDER BY "_id" FOR SHARE',[[...new Set(selected.map(row=>row.parentId))].sort()])).rows;
   const parentById=new Map(parents.map(row=>[row._id,row]));
   for(const candidate of selected){
    let child=candidate;
    const old=(await c.query('SELECT "_id","billingSource","instituteId" FROM asan_app.invoices WHERE "childId"=$1 AND month=$2 FOR UPDATE',[child._id,month])).rows[0];
    if(old){if(old.billingSource!=='institute_fixed'||old.instituteId!==institution._id)held.push({childId:child._id,reason:'EXISTING_INVOICE_SCOPE_CONFLICT'});else existing.push(old._id);continue;}
    if(child.instituteName!==institution.name||!child.assignedRouteId||!child.assignedRouteName||!child.driverId||child.monthlyTransportFee==null){held.push({childId:child._id,reason:'ASSIGNMENT_INCOMPLETE'});continue;}
    const parent=parentById.get(child.parentId);
    if(!parent||parent.isActive!==true||parent.deletedAt||parent.accountSource!=='institute'||parent.instituteId!==institution._id){held.push({childId:child._id,reason:'ASSIGNMENT_SCOPE_REVIEW'});continue;}
    const driver=(await c.query(`SELECT "_id" FROM asan_app.active_drivers WHERE "driverId"=$1 AND "accountSource"='institute' AND "instituteId"=$2 AND status='approved' AND "isActive"=true FOR SHARE`,[child.driverId,institution._id])).rows[0];
    child=(await c.query('SELECT "_id","parentId","instituteId","accountSource","isActive","deletedAt","instituteName","assignedRouteId","assignedRouteName","driverId","monthlyTransportFee" FROM asan_app.children WHERE "_id"=$1 FOR UPDATE',[candidate._id])).rows[0];
    if(!child||child.isActive!==true||child.deletedAt||child.accountSource!=='institute'||child.instituteId!==institution._id||child.parentId!==candidate.parentId||child.driverId!==candidate.driverId){held.push({childId:candidate._id,reason:'ASSIGNMENT_CHANGED'});continue;}
    const route=(await c.query(`SELECT id,"routeDriverId",jsonb_build_object('Route name',data->>'Route name','Assigned driver ID',data->>'Assigned driver ID') AS data FROM asan_app.institute_records WHERE id=$1 AND module='Routes' AND "instituteName"=$2 FOR SHARE`,[child.assignedRouteId,institution.name])).rows[0];
    const stableDriver=route?.routeDriverId||route?.data?.['Assigned driver ID'];
    if(!parent||!driver||!route||route.data?.['Route name']!==child.assignedRouteName||stableDriver!==child.driverId||(route.routeDriverId&&route.data?.['Assigned driver ID']&&route.routeDriverId!==route.data['Assigned driver ID'])){held.push({childId:child._id,reason:'ASSIGNMENT_SCOPE_REVIEW'});continue;}
    let amount;try{amount=invoiceMoneyPaise(child.monthlyTransportFee);if(amount<100n||amount>100000000n)throw moneyHold();}catch{held.push({childId:child._id,reason:'MONTHLY_FEE_REVIEW'});continue;}
    const [year,n]=month.split('-').map(Number),invoiceId=randomBytes(12).toString('hex');
    const inserted=await c.query(`INSERT INTO asan_app.invoices ("_id","billingSource","instituteId","instituteName","routeName","parentId","childId","driverId","invoiceNumber",month,"generatedAt","dueDate","ratePerKm","baseAmount","totalAmount","platformCommission",status,"paymentStatus",remarks,"createdAt","updatedAt") VALUES($1,'institute_fixed',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$12::numeric,$12::numeric,0,'Pending','Pending',$13,$10,$10) ON CONFLICT("childId",month) DO NOTHING RETURNING "_id"`,[invoiceId,institution._id,institution.name,child.assignedRouteName,child.parentId,child._id,child.driverId,'ASAN-INS-'+month.replace('-','')+'-'+child._id.toUpperCase(),month,date,new Date(Date.UTC(year,n,0,18,29,59)),decimal(amount),'Fixed monthly Institute transport fee - '+child.assignedRouteName]);
    if(inserted.rows.length)created.push(invoiceId);else held.push({childId:child._id,reason:'CONCURRENT_INVOICE_REVIEW'});
   }
   return {month,examined:selected.length,generated:created.length,existing:existing.length,held,invoiceIds:created,hasMore:batch.length>limit,nextAfterChildId:batch.length>limit?selected.at(-1)._id:null,unattendedActivation:false};
  });
 }
 const handle=fn=>async(req,res,next)=>{try{res.set('Cache-Control','no-store');await fn(req,res,next);}catch(error){const status=Number.isInteger(error.status)?error.status:503;res.status(status).json({success:false,...(error.code?{code:error.code}:{}),message:status===503?'Billing is temporarily unavailable.':error.message});}};
 invoiceRouter.get('/',handle(async(req,res)=>res.json(await listAdminInvoices(bearer(req),req.query))));
 invoiceRouter.get('/parent/:parentId',handle(async(req,res)=>res.json(await listParentInvoices(bearer(req),req.params.parentId,req.query))));
 invoiceRouter.get('/driver/:driverId',handle(async(req,res,next)=>{if(req.params.driverId==='payouts')return next('router');res.json(await listDriverInvoices(bearer(req),req.params.driverId,req.query));}));
 invoiceRouter.get('/:id',handle(async(req,res)=>res.json(await getInvoice(bearer(req),req.params.id))));
 instituteFinanceRouter.get('/',handle(async(req,res)=>res.json(await instituteFinance(bearer(req),req.query))));
 return Object.freeze({invoiceRouter,instituteFinanceRouter,listParentInvoices,listDriverInvoices,listAdminInvoices,getInvoice,instituteFinance,generateCurrentInstituteFees});
}

