// Explicit SQL staging adapter. No provider call or secret read on import.
const unavailable=()=>Object.assign(new Error('Driving route verification is unavailable.'),{code:'MAPS_ROUTE_UNAVAILABLE',status:503});
const validPoint=p=>p&&Number.isFinite(p.lat)&&Math.abs(p.lat)<=90&&Number.isFinite(p.lng)&&Math.abs(p.lng)<=180;
export function createParentRouteEstimator({apiKey,fetchImpl=fetch}={}){
 if(typeof apiKey!=='string'||!apiKey.trim()||typeof fetchImpl!=='function')throw TypeError('Explicit route provider configuration required');
 return async({pickup,drop,signal})=>{
  if(!validPoint(pickup)||!validPoint(drop))throw Object.assign(new Error('Choose valid pickup and drop-off coordinates.'),{code:'INVALID_ROUTE_COORDINATES',status:400});
  const waypoint=p=>({location:{latLng:{latitude:p.lat,longitude:p.lng}}});
  let response,payload;
  try{
   response=await fetchImpl('https://routes.googleapis.com/directions/v2:computeRoutes',{
    method:'POST',signal:signal??AbortSignal.timeout(8000),redirect:'error',
    headers:{'Content-Type':'application/json','X-Goog-Api-Key':apiKey,'X-Goog-FieldMask':'routes.distanceMeters,routes.duration'},
    body:JSON.stringify({origin:waypoint(pickup),destination:waypoint(drop),travelMode:'DRIVE',routingPreference:'TRAFFIC_AWARE',computeAlternativeRoutes:false,units:'METRIC'})
   });
   if(!response.ok)throw unavailable();
   payload=await response.json();
  }catch{throw unavailable();}
  const route=payload?.routes?.[0],distance=route?.distanceMeters,duration=route?.duration;
  const seconds=typeof duration==='string'&&/^\d+(?:\.\d{1,9})?s$/.test(duration)?Number(duration.slice(0,-1)):NaN;
  if(!Number.isSafeInteger(distance)||distance<=0||distance>1000000||!Number.isFinite(seconds)||seconds<=0||seconds>86400)throw unavailable();
  return{routeDistance:distance/1000,estimatedDuration:seconds/60};
 };
}
