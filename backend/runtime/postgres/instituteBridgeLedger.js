import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {productionMigrationManifest} from './manifest.js';
const pins={"current":{"count":12,"last":"016-booking-payout-lock","sha256":"c5fb6326de3a4dbfa29fdc2afbad7b0967506e8fc7e839dd8acc9ee0315f140f"},"successor":{"count":13,"last":"018-institute-private-document-boundary","sha256":"9dad955ebb6b085efd86589f59d879dbe2fefba95d1e2ac2253a275a08e6cc64","migrationSha256":"f937fb95635243dbab69f8cf8b354c1d70447229c497815bc5dded4ab853bb16"}};
const sha=x=>createHash('sha256').update(x).digest('hex');
export const schoolReviewMigrationPin=Object.freeze({ordinal:14,name:'019-institute-registration-review',digest:'7ca61236c93163132f847ef5d5a223b2b142a0cb24edd7e3bb4d7ca3b0e431ea'});
const fault=code=>Object.assign(new Error(code),{code});
const flags=['ASAN_PRODUCTION_INSTITUTE_DOCUMENTS','ASAN_PRODUCTION_INSTITUTE_INVITATIONS','ASAN_PRODUCTION_INSTITUTE_STAFF_INVITATIONS'];
export function assertInstituteBridgeFeatureOff(env){if(flags.some(k=>env[k]!==undefined&&env[k]!=='disabled'))throw fault('SQL_INSTITUTE_BRIDGE_FEATURES_HELD');}
export async function instituteBridgeManifest(){
 const old=(await productionMigrationManifest()).map(({ordinal,name,digest})=>[ordinal,name,digest]);
 if(old.length!==12||old.at(-1)?.[1]!==pins.current.last||sha(JSON.stringify(old))!==pins.current.sha256)throw fault('SQL_INSTITUTE_BRIDGE_SOURCE_PIN_MISMATCH');
 const sql=(await readFile(new URL('../../persistence/postgres/migrations/018-institute-private-document-boundary.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 const next=[...old,[13,pins.successor.last,sha(sql)]];
 if(next.at(-1)[2]!==pins.successor.migrationSha256||sha(JSON.stringify(next))!==pins.successor.sha256)throw fault('SQL_INSTITUTE_BRIDGE_SOURCE_PIN_MISMATCH');
 const schoolSql=(await readFile(new URL('../../persistence/postgres/migrations/019-institute-registration-review.sql',import.meta.url),'utf8')).replaceAll('\\r\\n','\\n');
 if(sha(schoolSql)!==schoolReviewMigrationPin.digest)throw fault('SQL_SCHOOL_REVIEW_SOURCE_PIN_MISMATCH');
 const schoolReview=[...next,[schoolReviewMigrationPin.ordinal,schoolReviewMigrationPin.name,schoolReviewMigrationPin.digest]];
 return Object.freeze({current:old.map(Object.freeze),successor:next.map(Object.freeze),schoolReview:schoolReview.map(Object.freeze)});}
export async function verifyInstituteBridgeHistory(rows){
 const m=await instituteBridgeManifest(); const exp=rows.length===12?m.current:rows.length===13?m.successor:rows.length===14?m.schoolReview:[];
 if(!exp.length||rows.some((r,i)=>!r||!((Number.isSafeInteger(r.ordinal)&&r.ordinal===i+1)||r.ordinal===String(i+1))||r.name!==exp[i][1]||r.digest!==exp[i][2]))throw fault('SQL_STAGING_MIGRATION_DIGEST_MISMATCH');
 return rows.length===12?'current-12':rows.length===13?'successor-13':'school-review-14';}
