import express from 'express';
import {createHash,randomBytes} from 'node:crypto';
import {quoteForDistance} from '../../services/bookingPricing.js';

// Source contract pinned to canonical backend-origin/main 2fa5e44e:
// services/commuteQuote.js + commuteRequest.js + parentCommuteTracker.js.
// The current original checkout does not ship those routes. This opt-in SQL
// slice is not shipping startup, Admin assignment, payments or socket parity.
// Original pricing engine always prices two legs; half-distance for one leg
// is exactly the canonical single-rider formula, including rounding/version.
const quoteSingleRiderForDistance=(km,vehicle,days,legs)=>quoteForDistance(km*legs/2,vehicle,1,days);


const DAY_MS = 86400000;
const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export class CommuteQuoteInputError extends Error {}

function invalid(message) { throw new CommuteQuoteInputError(message); }

function dateOnlyInIndia(now) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (type) => Number(parts.find((entry) => entry.type === type).value);
  return Date.UTC(part("year"), part("month") - 1, part("day"));
}

function point(value) {
  if (!Number.isFinite(value?.lat) || !Number.isFinite(value?.lng) || Math.abs(value.lat) > 90 || Math.abs(value.lng) > 180) {
    invalid("Confirm your pickup and destination on the map.");
  }
  return { lat: value.lat, lng: value.lng };
}

export function commuteServiceDays(startDate, period, days, now = new Date()) {
  if (typeof startDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) invalid("Choose a valid start date.");
  const parsed = new Date(startDate + "T00:00:00Z");
  const start = parsed.getTime();
  const today = dateOnlyInIndia(now);
  if (!Number.isFinite(start) || parsed.toISOString().slice(0, 10) !== startDate || start < today || start > today + 366 * DAY_MS) {
    invalid("Choose a start date from today through the next year.");
  }
  if (period !== "weekly" && period !== "monthly") invalid("Choose a valid booking period.");
  if (!Array.isArray(days) || days.length < 1 || days.length > 7 || days.some((d) => !weekdayNames.includes(d)) || new Set(days).size !== days.length) {
    invalid("Choose at least one valid ride day.");
  }
  const y = parsed.getUTCFullYear();
  const m = parsed.getUTCMonth();
  const d = parsed.getUTCDate();
  const end = period === "weekly" ? start + 7 * DAY_MS : Date.UTC(y, m + 1, Math.min(d, new Date(Date.UTC(y, m + 2, 0)).getUTCDate()));
  const selected = new Set(days);
  let workingDays = 0;
  for (let day = start; day < end; day += DAY_MS) {
    if (selected.has(weekdayNames[new Date(day).getUTCDay()])) workingDays += 1;
  }
  return { workingDays, startDate, lastDate: new Date(end - DAY_MS).toISOString().slice(0, 10) };
}

export async function calculateCommuteQuote(input, getRoute, now = new Date()) {
  const { mode, period, direction, vehicleType, startDate, days } = input || {};
  if (!["office", "tuition"].includes(mode)) invalid("Select Office or Tuition.");
  if (mode === "tuition" && period !== "monthly") invalid("Tuition is monthly only.");
  if (!["one-way", "return"].includes(direction)) invalid("Choose one-way or return.");
  if (!["AUTO", "VAN"].includes(vehicleType)) invalid("Choose Auto or Van.");
  const schedule = commuteServiceDays(startDate, period, days, now);
  const pickup = point(input.pickupCoordinates);
  const dropoff = point(input.dropoffCoordinates);
  const route = await getRoute(pickup, dropoff);
  const legs = direction === "return" ? 2 : 1;
  const pricing = quoteSingleRiderForDistance(route.distanceMeters / 1000, vehicleType, schedule.workingDays, legs);
  const { totalMonthly, childCount: _childCount, additionalChildCharge: _additionalChildCharge, ...quote } = pricing;
  return {
    mode, period, direction, ...schedule,
    route: { distanceMeters: route.distanceMeters, dailyDistanceMeters: route.distanceMeters * legs },
    quote: { ...quote, total: totalMonthly },
  };
}



export class CommuteRequestError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

function normalizeRiderPhone(input) {
  if (typeof input !== "string" || input.length > 32) return "";
  const compact = input.trim().replace(/[ ()\u00A0\u202F-]/g, "");
  if (/^[1-9]\d{9}$/.test(compact)) return "+91" + compact;
  if (/^91[1-9]\d{9}$/.test(compact)) return "+" + compact;
  if (/^0[1-9]\d{9}$/.test(compact)) return "+91" + compact.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(compact) ? compact : "";
}

const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const isTime = (value) => typeof value === "string" && timePattern.test(value);
const week = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const address = (value) => {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result || result.length > 500 || /[\r\n]/.test(result)) throw new CommuteRequestError(400, "Confirm both addresses on the map.");
  return result;
};

export async function submitCommuteRequest(input, parentId, { findChild, findRequest, getRoute, persist, now = new Date() }) {
  const body = input || {};
  const riders = body.mode === "tuition" ? ["child", "new-child"] : body.mode === "office" ? ["me", "other"] : [];
  if (!riders.includes(body.rider)) throw new CommuteRequestError(400, "Choose a valid ride and rider.");
  const riderName = ["new-child", "other"].includes(body.rider) && typeof body.riderName === "string" ? body.riderName.trim() : "";
  if (["new-child", "other"].includes(body.rider) && (!riderName || riderName.length > 100 || /[\r\n]/.test(riderName))) {
    throw new CommuteRequestError(400, "Enter a valid rider name.");
  }
  const riderPhone = body.rider === "other" ? normalizeRiderPhone(body.riderPhone) : "";
  if (body.rider === "other" && !riderPhone) throw new CommuteRequestError(400, "Enter a valid rider phone number.");
  const newChild = body.rider === "new-child";
  const guardianPhone = newChild ? normalizeRiderPhone(body.guardianPhone) : "";
  // Keep old Parent builds working, but never fall back when a contact was supplied.
  const riderAge = newChild && !guardianPhone && body.guardianPhone === undefined ? body.riderAge : null;
  if (newChild && !guardianPhone && (!Number.isInteger(riderAge) || riderAge < 1 || riderAge > 17)) {
    throw new CommuteRequestError(400, "Enter a valid parent or guardian contact number.");
  }
  if (body.rider === "child" && (typeof body.childId !== "string" || !/^[a-f0-9]{24}$/i.test(body.childId))) {
    throw new CommuteRequestError(400, "Choose a saved child.");
  }
  if (!isTime(body.pickupTime) || (body.direction === "return" && !isTime(body.returnTime))) {
    throw new CommuteRequestError(400, "Choose valid pickup and return times.");
  }
  const child = body.rider === "child" ? await findChild(body.childId, parentId) : null;
  if (body.rider === "child" && !child) throw new CommuteRequestError(404, "Choose a saved child from your account.");
  const pickup = address(body.pickup);
  const destination = address(body.destination);
  if (!Number.isSafeInteger(body.reviewedTotalPaise) || body.reviewedTotalPaise <= 0) {
    throw new CommuteRequestError(400, "Review the fare before requesting a ride.");
  }
  const days = Array.isArray(body.days) ? week.filter((day) => body.days.includes(day)) : [];
  const intent = {
    mode: body.mode, period: body.period, rider: body.rider, riderName, riderAge, childId: child?._id ? String(child._id) : null, pickup, destination,
    pickupCoordinates: body.pickupCoordinates, dropoffCoordinates: body.dropoffCoordinates,
    startDate: body.startDate, days, direction: body.direction, vehicleType: body.vehicleType,
    pickupTime: body.pickupTime, returnTime: body.direction === "return" ? body.returnTime : null,
  };
  // An identical retry (including after a lost HTTP response) uses the same MongoDB key.
  const points = [intent.pickupCoordinates, intent.dropoffCoordinates].map((point) => [point?.lat, point?.lng]);
  const key = createHash("sha256").update(JSON.stringify([
    intent.mode, String(parentId), intent.rider, intent.childId, ...points, intent.startDate,
    days, intent.period, intent.riderName.toLowerCase(), ...(riderPhone ? [riderPhone] : []), guardianPhone || intent.riderAge, intent.direction, intent.vehicleType, intent.pickupTime, intent.returnTime,
  ])).digest("hex").slice(0, 24);
  const existing = await findRequest(key, parentId);
  if (existing) return { request: existing, created: false };

  const estimate = await calculateCommuteQuote(body, getRoute, now);
  if (Math.round(estimate.quote.total * 100) !== body.reviewedTotalPaise) {
    throw new CommuteRequestError(409, "The fare changed. Review the new estimate before sending.", estimate);
  }
  const details = {
    mode: intent.mode, period: intent.period, rider: intent.rider, riderName, ...(guardianPhone ? { guardianPhone } : { riderAge }), ...(riderPhone ? { riderPhone } : {}), pickup, destination,
    pickupCoordinates: { lat: intent.pickupCoordinates.lat, lng: intent.pickupCoordinates.lng },
    dropoffCoordinates: { lat: intent.dropoffCoordinates.lat, lng: intent.dropoffCoordinates.lng },
    startDate: estimate.startDate, lastDate: estimate.lastDate, days, workingDays: estimate.workingDays,
    direction: intent.direction, vehicleType: intent.vehicleType, pickupTime: intent.pickupTime, returnTime: intent.returnTime,
    distanceMeters: estimate.route.dailyDistanceMeters, estimatedTotal: estimate.quote.total,
  };
  return persist({
    _id: key, parentId, childId: child?._id || null, requestType: "commute", matchingStatus: "Searching",
    status: "Pending", notes: "Commute driver search", commute: details,
  });
}

const fault=(message,status=400,code='COMMUTE_INVALID')=>Object.assign(new Error(message),{status,code});
const bearer=req=>{const m=/^Bearer\s+([^\s]+)$/i.exec(req.get('authorization')||'');if(!m||m[1].length>8192)throw fault('Please sign in again.',401,'SESSION_INVALID');return m[1];};
const modeOf=value=>typeof value==='string'&&['office','tuition'].includes(value)?value:null;
const versionOf=value=>{if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))return null;const d=new Date(value);return Number.isFinite(+d)&&d.toISOString()===value?d:null;};
const safeId=value=>typeof value==='string'&&/^[a-f0-9]{24}$/i.test(value);

/** Mount before legacy /api/bookings; requires reviewed migrations 004-006. */
export function createCommuteBookingsRouter(pool,{authenticate,getRoute,now=()=>new Date()}={}){
 if(typeof pool?.connect!=='function'||typeof pool?.query!=='function'||typeof authenticate!=='function')throw new TypeError('Explicit PostgreSQL pool and SQL authenticator required');
 const router=express.Router();
 const time=()=>{const d=new Date(now());if(!Number.isFinite(+d))throw TypeError('Invalid commute clock');return d;};
 const current=async(token,c=pool)=>{const p=await authenticate(token,{kind:'parent'},c);if(!safeId(p?._id)||p.accountSource!=='individual'||p.instituteId||p.isActive!==true)throw fault('Individual Parent account required.',403,'INDIVIDUAL_PARENT_REQUIRED');return p;};
 async function tx(task){const c=await pool.connect();try{await c.query('BEGIN');const v=await task(c);await c.query('COMMIT');return v;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
 async function budget(parent,purpose,limit){const d=time(),slot=Math.floor(+d/60000),key=createHash('sha256').update(JSON.stringify(['commute-budget',parent,purpose,slot])).digest('hex');const r=await pool.query(`INSERT INTO asan_app.loginbudgets ("_id",count,"expiresAt") VALUES($1,1,$2) ON CONFLICT("_id") DO UPDATE SET count=asan_app.loginbudgets.count+1 WHERE asan_app.loginbudgets.count<$3 RETURNING "_id"`,[key,new Date((slot+3)*60000),limit]);if(!r.rows.length)throw fault('Too many requests. Try again in a minute.',429,'COMMUTE_RATE_LIMITED');}
 async function route(a,b){if(typeof getRoute!=='function')throw fault('Route verification is not configured.',503,'COMMUTE_ROUTE_HOLD');let timer;try{const r=await Promise.race([getRoute(a,b),new Promise((_,reject)=>{timer=setTimeout(()=>reject(fault('Route verification unavailable.',503,'COMMUTE_ROUTE_HOLD')),10000);})]);if(!Number.isSafeInteger(r?.distanceMeters)||r.distanceMeters<=0||r.distanceMeters>40000000)throw fault('Route verification unavailable.',503,'COMMUTE_ROUTE_HOLD');return{distanceMeters:r.distanceMeters};}catch(e){if(e.code==='COMMUTE_ROUTE_HOLD')throw e;throw fault('Route verification unavailable.',503,'COMMUTE_ROUTE_HOLD');}finally{clearTimeout(timer);}}
 const handle=(work)=>async(req,res,next)=>{res.set('Cache-Control','private, no-store');try{const token=bearer(req),parent=await current(token);await work(req,res,{token,parent});}catch(e){const status=e instanceof CommuteQuoteInputError?400:e.status||500;return res.status(status).json({success:false,code:e.code||'COMMUTE_UNAVAILABLE',message:status<500?e.message:'Ride requests are temporarily unavailable.',...(e instanceof CommuteRequestError&&e.data?{data:e.data}:{})});}};
 router.get('/commute-request/availability',handle(async(_req,res)=>res.json({success:true,data:{available:typeof getRoute==='function',tuitionGuardianContact:true}})));
 router.post('/commute-quote',handle(async(req,res,{parent})=>{await budget(parent._id,'quote',12);const data=await calculateCommuteQuote(req.body,route,time());return res.json({success:true,data});}));
 router.get('/commute-requests',handle(async(req,res,{parent})=>{const mode=modeOf(req.query.mode);if(!mode)throw fault('Choose Office or Tuition.');const rows=(await pool.query(`SELECT "_id",status,"createdAt",commute FROM asan_app.driverrequests WHERE "parentId"=$1 AND "requestType"='commute' AND commute->>'mode'=$2 ORDER BY "createdAt" DESC,"_id" DESC LIMIT 50`,[parent._id,mode])).rows;const data=rows.map(r=>({id:r._id,status:r.status,cancelVersion:r.status==='Pending'&&r.createdAt instanceof Date&&Number.isFinite(+r.createdAt)?r.createdAt.toISOString():null,period:r.commute?.period,vehicleType:r.commute?.vehicleType,startDate:r.commute?.startDate,lastDate:r.commute?.lastDate}));return res.json({success:true,data});}));
 router.delete('/commute-requests/:id',handle(async(req,res,{token})=>{const version=versionOf(req.query.version);if(!safeId(req.params.id)||!version)throw fault('Refresh your requests and try again.');const removed=await tx(async c=>{const p=await current(token,c);const rows=(await c.query(`DELETE FROM asan_app.driverrequests WHERE "_id"=$1 AND "parentId"=$2 AND "requestType"='commute' AND status='Pending' AND commute->>'mode' IN ('office','tuition') AND "createdAt"=$3 AND "bookingId" IS NULL AND COALESCE("assignedDriverId",'')='' AND COALESCE("currentOfferDriverIds",'[]'::jsonb)='[]'::jsonb RETURNING "_id","createdAt"`,[req.params.id,p._id,version])).rows;if(!rows.length)return false;await c.query(`INSERT INTO asan_app.commute_request_generations(request_id,last_created_at) VALUES($1,$2) ON CONFLICT(request_id) DO UPDATE SET last_created_at=GREATEST(asan_app.commute_request_generations.last_created_at,EXCLUDED.last_created_at)`,[rows[0]._id,rows[0].createdAt]);const cancelledAt=time();await c.query(`INSERT INTO asan_app.notifications("_id",parent,"recipientType",title,message,type,"notificationKey",meta,"createdAt","updatedAt") VALUES($1,$2,'parent','Booking Cancelled','Your ride request has been cancelled.','general','COMMUTE_REQUEST_CANCELLED',$3::jsonb,$4,$4)`,[createHash('sha256').update(JSON.stringify(['commute-cancelled',rows[0]._id,rows[0].createdAt])).digest('hex').slice(0,24),p._id,JSON.stringify({requestId:rows[0]._id}),cancelledAt]);return true;});if(!removed)throw fault('This request is no longer pending or has already been removed.',409);return res.json({success:true,message:'Request cancelled and deleted.'});}));
 router.post('/commute-request',handle(async(req,res,{token,parent})=>{
  await budget(parent._id,'create',6);if(typeof getRoute!=='function')throw fault('Route verification is not configured.',503,'COMMUTE_ROUTE_HOLD');
  const findRequest=async(id,owner,c=pool)=>(await c.query(`SELECT "_id",status FROM asan_app.driverrequests WHERE "_id"=$1 AND "parentId"=$2 AND "requestType"='commute'`,[id,owner])).rows[0];
  const findChild=async(id,owner,c=pool)=>(await c.query(`SELECT "_id" FROM asan_app.children WHERE "_id"=$1 AND "parentId"=$2 AND "isActive"=true AND "deletedAt" IS NULL AND "accountSource"='individual' AND "instituteId" IS NULL`+(c!==pool?' FOR SHARE':''),[id,owner])).rows[0];
  const result=await submitCommuteRequest(req.body,parent._id,{findChild,findRequest,getRoute:route,now:time(),persist:record=>tx(async c=>{
   const p=await current(token,c);if(p._id!==parent._id)throw fault('Please sign in again.',401);await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['commute:'+record._id]);
   const existing=await findRequest(record._id,p._id,c);if(existing)return{request:existing,created:false};
   if(record.childId&&!await findChild(record.childId,p._id,c))throw fault('Choose a saved child from your account.',404);
   const generation=(await c.query(`INSERT INTO asan_app.commute_request_generations(request_id,last_created_at) VALUES($1,$2) ON CONFLICT(request_id) DO UPDATE SET last_created_at=GREATEST(EXCLUDED.last_created_at,asan_app.commute_request_generations.last_created_at+INTERVAL '1 millisecond') RETURNING last_created_at`,[record._id,time()])).rows[0].last_created_at;
   const inserted=(await c.query(`INSERT INTO asan_app.driverrequests("_id","parentId","childId","requestType","matchingStatus",status,notes,commute,"createdAt","updatedAt") VALUES($1,$2,$3,'commute','Searching','Pending',$4,$5::jsonb,$6,$6) ON CONFLICT("_id") DO NOTHING RETURNING "_id",status`,[record._id,p._id,record.childId,record.notes,JSON.stringify(record.commute),generation])).rows[0];if(!inserted)throw fault('Request identity needs review. Try again later.',409,'COMMUTE_ID_CONFLICT');
   await c.query(`INSERT INTO asan_app.notifications("_id",parent,"recipientType",title,message,type,"notificationKey",meta,"createdAt","updatedAt") VALUES($1,$2,'parent','Ride Request Sent',$3,'general',$6,$4::jsonb,$5,$5)`,[randomBytes(12).toString('hex'),p._id,record.commute.mode==='office'?'Your office ride request has been received.':'Your tuition ride request has been received.',JSON.stringify({requestId:record._id}),generation,record.commute.mode==='office'?'OFFICE_REQUEST_SUBMITTED':'TUITION_REQUEST_SUBMITTED']);
   return{request:inserted,created:true};
  })});return res.status(result.created?201:200).json({success:true,data:{requestId:result.request._id,status:result.request.status}});
 }));
 // No fallthrough to an accidentally mounted legacy Mongo commute handler.
 router.use(/^\/commute(?:-|\/|$).*/,handle(async()=>{throw fault('This commute operation has not been migrated.',503,'COMMUTE_OPERATION_HOLD');}));
 return router;
}