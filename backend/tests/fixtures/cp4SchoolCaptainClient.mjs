const path='/driver-request';
const isId=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const allowed=new Set(['accept','decline']);
const unavailable=()=>Object.assign(new Error('Refresh School offers before responding.'),{code:'SQL_SCHOOL_OFFER_REFRESH_REQUIRED'});
// Rehearsal adapter only. Supply a segregated test transport; the shipping
// Captain axios singleton and legacy socket merge must not be passed here.
export function createStagedSchoolOfferClient(transport,{testOnly,clock=Date.now}={}){
 if(testOnly!==true)throw TypeError('Explicit staging test transport required');
 return createVersionedSchoolOfferClient(transport,{clock});
}
export function createVersionedSchoolOfferClient(transport,{clock=Date.now}={}){
 if(typeof transport?.get!=='function'||typeof transport?.put!=='function')throw TypeError('Explicit staging test transport required');
 let live=new Map(),sequence=0;
 const pending=new Set();
 function now(){const n=Number(clock());if(!Number.isFinite(n))throw unavailable();return n;}
 async function refresh(){
  const requested=++sequence;
  live=new Map();
  const envelope=(await transport.get(path+'/offers'))?.data;
  if(requested!==sequence)throw unavailable();
  const data=envelope?.data;
  if(envelope?.success!==true||!Array.isArray(data)||data.length>20)throw unavailable();
  const next=new Map(),seen=new Set(),at=now();
  for(const row of data){
   if(!isId(row?.requestId)||!isId(row.bookingId)||!Number.isInteger(row.generation)||row.generation<1||row.generation>3||
      row.rideType!=='school'||typeof row.expiresAt!=='string'||seen.has(row.requestId)||!Number.isFinite(Date.parse(row.expiresAt)))throw unavailable();
   seen.add(row.requestId);
   if(Date.parse(row.expiresAt)<=at||pending.has(row.requestId))continue;
   const offer=Object.freeze({requestId:row.requestId,bookingId:row.bookingId,generation:row.generation,rideType:'school',expiresAt:row.expiresAt});
   next.set(row.requestId,offer);
  }
  live=next;
  return [...next.values()];
 }
 async function respond(offer,action){
  if(!allowed.has(action)||!offer||live.get(offer.requestId)!==offer||pending.has(offer.requestId)||Date.parse(offer.expiresAt)<=now())throw unavailable();
  live.delete(offer.requestId);
  pending.add(offer.requestId);
  try{
   const envelope=(await transport.put(path+'/'+offer.requestId+'/'+action,{generation:offer.generation}))?.data;
   if(envelope?.success!==true||envelope?.data?.requestId!==offer.requestId||envelope?.data?.generation!==offer.generation)throw unavailable();
   return envelope.data;
  }finally{pending.delete(offer.requestId);}
 }
 return Object.freeze({refresh,respond});
}
