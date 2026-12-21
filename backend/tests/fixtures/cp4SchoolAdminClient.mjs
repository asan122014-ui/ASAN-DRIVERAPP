const path='/driver-request';
const isId=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
const isRef=v=>typeof v==='string'&&/^ASAN-[A-Z0-9]{1,40}$/.test(v);
const reload=()=>Object.assign(new Error('Refresh eligible drivers before sending a School offer.'),{code:'SQL_SCHOOL_NOMINEES_REFRESH_REQUIRED'});

// Staged contract aid only. The supplied transport must be isolated and carry
// the signed reviewer session. No production API default, fallback, or retry.
export function createStagedSchoolAdminClient(transport,{testOnly}={}){
 if(testOnly!==true||typeof transport?.get!=='function'||typeof transport?.put!=='function')throw TypeError('Explicit staging test transport required');
 let latest,sequence=0,busy=false;
 async function load(requestId){
  if(!isId(requestId)||busy)throw reload();
  const epoch=++sequence;
  latest=null;
  const envelope=(await transport.get(path+'/'+requestId+'/eligible-drivers'))?.data;
  const row=envelope?.data;
  if(epoch!==sequence||envelope?.success!==true||row?.requestId!==requestId||!isId(row.bookingId)||
      !(row.previousGeneration===null||row.previousGeneration===1||row.previousGeneration===2)||
      !Array.isArray(row.drivers)||row.drivers.length>20||typeof row.hasMore!=='boolean')throw reload();
  const seen=new Set();
  const drivers=row.drivers.map(candidate=>{
   if(!isRef(candidate?.driverId)||seen.has(candidate.driverId))throw reload();
   seen.add(candidate.driverId);
   return Object.freeze({driverId:candidate.driverId});
  });
  latest=Object.freeze({requestId,bookingId:row.bookingId,previousGeneration:row.previousGeneration,hasMore:row.hasMore,drivers:Object.freeze(drivers)});
  return latest;
 }
 async function send(scope,nominee){
  if(busy||!latest||scope!==latest||!scope.drivers.includes(nominee))throw reload();
  latest=null;
  busy=true;
  try{
   const {requestId,bookingId,previousGeneration}=scope;
   const data={driverId:nominee.driverId};
   if(previousGeneration!==null)data.previousGeneration=previousGeneration;
   const envelope=(await transport.put(path+'/'+requestId+'/dispatch',data))?.data;
   const offer=envelope?.data;
   if(envelope?.success!==true||offer?.requestId!==requestId||offer.bookingId!==bookingId||
      offer.generation!==(previousGeneration??0)+1||!Number.isFinite(Date.parse(offer.expiresAt)))throw reload();
   return {requestId,bookingId,generation:offer.generation,expiresAt:offer.expiresAt};
  }finally{busy=false;}
 }
 return Object.freeze({load,send});
}
