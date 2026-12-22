import express from 'express';
import {validateAudience,validateAnnouncement,audienceHash,hashValue,MAX_RECIPIENTS,announcementError} from '../../services/announcementPolicy.js';
const eligible=type=>type==='parent'?'active_parents':'active_drivers';
const where=type=>type==='parent'?'\"isActive\"=true':"\"isActive\"=true AND status='approved' AND coalesce(\"driverId\",'')<>''";
const pageOf=value=>Math.max(1,Math.min(10000,Number.parseInt(value,10)||1));
const bearer=req=>req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];
const fail=(res,e)=>res.status([400,401,403,409].includes(e?.status)?e.status:503).json({success:false,message:[400,401,403,409].includes(e?.status)?e.message:'Announcements temporarily unavailable. Please retry.'});
function check(result){
 if(result?.error==='ADMIN_REQUIRED')throw announcementError('Super Admin access required.',403);
 if(result?.error==='INVALID')throw announcementError('Invalid announcement input.');
 if(result?.error==='REQUEST_REUSED')throw announcementError('This send request was already used for a different message.',409);
 if(result?.error==='AUDIENCE_CHANGED')throw announcementError('The audience changed. Review recipients again before sending.',409);
 if(!result||result.error)throw Error('Announcement operation held');
 return result;
}
export function createProductionAnnouncementRouter(pool,{sessions}={}){
 if(typeof pool?.query!=='function'||typeof sessions?.verifyAccess!=='function')throw TypeError('SQL and sessions required');
 const router=express.Router();
 const run=fn=>async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  try{const token=bearer(req);if(!token)throw announcementError('Admin sign-in required.',401);
   const admin=await sessions.verifyAccess(token,{kind:'admin'});
   if(admin?.role!=='superadmin')throw announcementError('Super Admin access required.',403);
   await fn(req,res,admin);
  }catch(e){fail(res,e);}
 };
 router.get('/recipients',run(async(req,res)=>{
  const type=req.query.recipientType;
  if(!['parent','driver'].includes(type))throw announcementError('Choose parents or drivers.');
  const page=pageOf(req.query.page),search=String(req.query.search??'').trim().slice(0,100);
  const filter=where(type)+` AND "_id" ~ '^[a-f0-9]{24}$' AND ($1='' OR strpos(lower(name),lower($1))>0 OR strpos(lower(email),lower($1))>0 OR strpos(lower(coalesce("driverId",'')),lower($1))>0)`;
  const data=(await pool.query(`SELECT "_id",name,email,"driverId" FROM asan_app.${eligible(type)} WHERE ${filter} ORDER BY name,"_id" LIMIT 30 OFFSET $2`,[search,(page-1)*30])).rows;
  const total=Number((await pool.query(`SELECT count(*) n FROM asan_app.${eligible(type)} WHERE ${filter}`,[search])).rows[0].n);
  res.json({success:true,data,total,page,pages:Math.ceil(total/30)});
 }));
 router.post('/preview',run(async(req,res)=>{
  const input=validateAudience(req.body);
  const rows=(await pool.query(`SELECT "_id",name,email,"driverId" FROM asan_app.${eligible(input.recipientType)} WHERE ${where(input.recipientType)} AND "_id" ~ '^[a-f0-9]{24}$' ${input.scope==='selected'?'AND "_id"=ANY($1::text[])':''} ORDER BY "_id" LIMIT ${MAX_RECIPIENTS+1}`,input.scope==='selected'?[input.recipientIds]:[])).rows;
  if(!rows.length||rows.length>MAX_RECIPIENTS||(input.scope==='selected'&&rows.length!==input.recipientIds.length))throw announcementError('No eligible or too many recipients. Review your selection.',409);
  res.json({success:true,count:rows.length,audienceHash:audienceHash(input.recipientType,rows.map(r=>r._id)),sample:rows.slice(0,8).map(({name,email,driverId})=>({name,email,driverId}))});
 }));
 router.get('/',run(async(req,res,a)=>{
  const {rows:[row]}=await pool.query('SELECT asan_app.list_admin_announcements($1,$2,$3) AS result',[a._id,a.sessionVersion,pageOf(req.query.page)]);
  res.json(check(row?.result));
 }));
 router.post('/',run(async(req,res,a)=>{
  const input=validateAnnouncement(req.body);
  if(process.env.ASAN_PRODUCTION_PARENT_FCM!=='enabled'&&input.recipientType==='parent'||process.env.ASAN_PRODUCTION_CAPTAIN_FCM!=='enabled'&&input.recipientType==='driver')throw Error('FCM held');
  const {rows:[row]}=await pool.query('SELECT asan_app.send_admin_announcement($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result',[a._id,a.sessionVersion,input.recipientType,input.scope,input.recipientIds,input.title,input.message,input.requestId,input.audienceHash,hashValue(input)]);
  const result=check(row?.result);res.status(result.alreadySent?200:201).json({success:true,...result});
 }));
 return router;
}
