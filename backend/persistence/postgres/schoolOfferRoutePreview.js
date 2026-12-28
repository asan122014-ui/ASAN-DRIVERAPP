// Only return canonical tokens from ASAN's recognized service areas. Pickup is
// parent-supplied display text, not a verified geocoder component: do not return
// any arbitrary segment, even if it looks like a locality.
const areas=['Manikonda','Narsingi','Puppalaguda','Shaikpet','Mehdipatnam','Moinabad','Hyderabad','Telangana'];
const key=s=>s.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
const segmentKeys=s=>typeof s==='string'?s.split(',').map(key):[];
export const pickupUnavailable='Pickup locality unavailable';
export const schoolUnavailable='School location unavailable';

export function pickupLocality(address){
 const parts=segmentKeys(address);
 // Allow postal codes only as a trailing suffix to a known canonical token.
 // Never return the postal code, home number, street, or another input token.
 return areas.find(area=>parts.some(part=>part===key(area)||part.replace(/ [1-9][0-9]{5}$/,'')===key(area)))??pickupUnavailable;
}

export function schoolRoutePreview(pickup,school,sameCoordinates=false){
 const locality=pickupLocality(pickup);
 // The school route destination is deliberately permitted for the current
 // offered Captain. Do not use b.child or any other free text fields.
 // Suppress accidentally copied pickup coordinates/addresses and location text
 // carrying a raw decimal coordinate pair.
 if(typeof school!=='string'||typeof pickup!=='string'||sameCoordinates||!school.trim()||school.length>2000||/[\x00-\x1f\x7f]/.test(school)||/[-+]?\d{1,3}\.\d{3,}\s*[, ]\s*[-+]?\d{1,3}\.\d{3,}/.test(school))return {pickup:locality,dropoff:schoolUnavailable};
 const normalizedPickup=key(pickup),normalizedSchool=key(school);
 const [prefix]=segmentKeys(pickup);
 const knownPrefix=areas.some(area=>prefix===key(area)||prefix?.replace(/ [1-9][0-9]{5}$/,'')===key(area));
 if(!normalizedPickup||normalizedSchool.includes(normalizedPickup)||normalizedPickup===normalizedSchool||prefix&&!knownPrefix&&segmentKeys(school).includes(prefix))return {pickup:locality,dropoff:schoolUnavailable};
 return {pickup:locality,dropoff:school.trim()};
}
