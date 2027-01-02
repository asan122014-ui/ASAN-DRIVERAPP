import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {productionMigrationManifest} from './manifest.js';
const pins={"current":{"count":12,"last":"016-booking-payout-lock","sha256":"c5fb6326de3a4dbfa29fdc2afbad7b0967506e8fc7e839dd8acc9ee0315f140f"},"successor":{"count":13,"last":"018-institute-private-document-boundary","sha256":"9dad955ebb6b085efd86589f59d879dbe2fefba95d1e2ac2253a275a08e6cc64","migrationSha256":"f937fb95635243dbab69f8cf8b354c1d70447229c497815bc5dded4ab853bb16"}};
const sha=x=>createHash('sha256').update(x).digest('hex');
export const schoolReviewMigrationPin=Object.freeze({ordinal:14,name:'019-institute-registration-review',digest:'7ca61236c93163132f847ef5d5a223b2b142a0cb24edd7e3bb4d7ca3b0e431ea'});
export const checkoutMigrationPin=Object.freeze({ordinal:15,name:'020-checkout-runtime-permissions',digest:'84bf8c4117d32345e60f69f04a92aaf1d07bd4a35dc0719721789d1972cc6127'});
export const schoolOfferMigrationPin=Object.freeze({ordinal:16,name:'021-school-offer-runtime-permissions',digest:'17c38385e9d5b83d11fdee148d759d031e8cd81fa2e423c31ab22b1aff872739'});
export const instituteEnrollmentDocumentMigrationPin=Object.freeze({ordinal:17,name:'022-institute-enrollment-document-verifier',digest:'0a1037245e7b4cc4d1294277e4fcfedf645bc97d1f7c4fb9cc2b7c94e59e307d'});
export const websiteEnquiryMigrationPin=Object.freeze({ordinal:18,name:'023-website-enquiry-dedicated-queue',digest:'d959d9467e2a521fab82a4556f2af53df112f628cd506076c260014c48d12d74'});
export const directSchoolOfferMigrationPin=Object.freeze({ordinal:19,name:'024-parent-direct-school-offers',digest:'dc703449277415b750edde90efcd59e1487dd667c395c51e15bc415f77575845'});
export const parentChildDeletionMigrationPin=Object.freeze({ordinal:20,name:'025-parent-child-deletion',digest:'4bb460234e06f9547a9eb4ddf8758daf13d839420563e47e8d1d5743acc4bac7'});
export const dailyRideAttendanceMigrationPin=Object.freeze({ordinal:21,name:'026-daily-ride-attendance',digest:'31651c912ac3a79e2b862986d988d59fe8cf2cdfe29c622f1ea1443579dc95d5'});
export const nearbyCaptainDispatchMigrationPin=Object.freeze({ordinal:22,name:'027-captain-nearby-dispatch',digest:'1ae5c79ecb131adae3166cbde76a4e2bd01aabb03503a812aefe6d6ee6de37ed'});
export const manualWalletMigrationPin=Object.freeze({ordinal:23,name:'028-captain-manual-withdrawals',digest:'9676a16441ba898f303b7670dafbc588898d567195bd458d96c88f9b087fa1cb'});
export const schoolRenewalMigrationPin=Object.freeze({ordinal:24,name:'029-school-renewal-offers',digest:'73a0e3819494e7c6ec5cf67ea75e6ea5b2d82128c6f90148a58036194c15fd17'});
export const cashfreeMigrationPin=Object.freeze({ordinal:25,name:'030-cashfree-dual-provider',digest:'a59a38041b7f70a6db6f92d8bef9f2212565f60cb5f0cea1a9dd8dd279e94e29'});
const fault=code=>Object.assign(new Error(code),{code});
const inviteFlags=['ASAN_PRODUCTION_INSTITUTE_INVITATIONS','ASAN_PRODUCTION_INSTITUTE_STAFF_INVITATIONS'];
export function assertInstituteBridgeFeatureOff(env,{reviewedRenderDocuments=false}={}){
 if(inviteFlags.some(k=>env[k]!==undefined&&env[k]!=='disabled') ||
    (env.ASAN_PRODUCTION_INSTITUTE_DOCUMENTS!==undefined&&env.ASAN_PRODUCTION_INSTITUTE_DOCUMENTS!=='disabled'&&
     !(reviewedRenderDocuments===true&&env.ASAN_PRODUCTION_INSTITUTE_DOCUMENTS==='enabled')))throw fault('SQL_INSTITUTE_BRIDGE_FEATURES_HELD');
}
export async function instituteBridgeManifest(){
 const old=(await productionMigrationManifest()).map(({ordinal,name,digest})=>[ordinal,name,digest]);
 if(old.length!==12||old.at(-1)?.[1]!==pins.current.last||sha(JSON.stringify(old))!==pins.current.sha256)throw fault('SQL_INSTITUTE_BRIDGE_SOURCE_PIN_MISMATCH');
 const sql=(await readFile(new URL('../../persistence/postgres/migrations/018-institute-private-document-boundary.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 const next=[...old,[13,pins.successor.last,sha(sql)]];
 if(next.at(-1)[2]!==pins.successor.migrationSha256||sha(JSON.stringify(next))!==pins.successor.sha256)throw fault('SQL_INSTITUTE_BRIDGE_SOURCE_PIN_MISMATCH');
 const schoolSql=(await readFile(new URL('../../persistence/postgres/migrations/019-institute-registration-review.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(schoolSql)!==schoolReviewMigrationPin.digest)throw fault('SQL_SCHOOL_REVIEW_SOURCE_PIN_MISMATCH');
 const schoolReview=[...next,[schoolReviewMigrationPin.ordinal,schoolReviewMigrationPin.name,schoolReviewMigrationPin.digest]];
 const checkoutSql=(await readFile(new URL('../../persistence/postgres/migrations/'+checkoutMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(checkoutSql)!==checkoutMigrationPin.digest)throw fault('SQL_CHECKOUT_MIGRATION_SOURCE_PIN_MISMATCH');
 const checkout=[...schoolReview,[checkoutMigrationPin.ordinal,checkoutMigrationPin.name,checkoutMigrationPin.digest]];
 const offersSql=(await readFile(new URL('../../persistence/postgres/migrations/'+schoolOfferMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(offersSql)!==schoolOfferMigrationPin.digest)throw fault('SQL_SCHOOL_OFFER_MIGRATION_SOURCE_PIN_MISMATCH');
 const schoolOffers=[...checkout,[schoolOfferMigrationPin.ordinal,schoolOfferMigrationPin.name,schoolOfferMigrationPin.digest]];
 const verifierSql=(await readFile(new URL('../../persistence/postgres/migrations/'+instituteEnrollmentDocumentMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(verifierSql)!==instituteEnrollmentDocumentMigrationPin.digest)throw fault('SQL_INSTITUTE_DOCUMENT_MIGRATION_SOURCE_PIN_MISMATCH');
 const instituteEnrollmentDocuments=[...schoolOffers,[instituteEnrollmentDocumentMigrationPin.ordinal,instituteEnrollmentDocumentMigrationPin.name,instituteEnrollmentDocumentMigrationPin.digest]];
 const websiteSql=(await readFile(new URL('../../persistence/postgres/migrations/'+websiteEnquiryMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(websiteSql)!==websiteEnquiryMigrationPin.digest)throw fault('SQL_WEBSITE_ENQUIRY_MIGRATION_SOURCE_PIN_MISMATCH');
 const websiteEnquiries=[...instituteEnrollmentDocuments,[websiteEnquiryMigrationPin.ordinal,websiteEnquiryMigrationPin.name,websiteEnquiryMigrationPin.digest]];
 const directSql=(await readFile(new URL('../../persistence/postgres/migrations/'+directSchoolOfferMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(directSql)!==directSchoolOfferMigrationPin.digest)throw fault('SQL_DIRECT_SCHOOL_OFFER_MIGRATION_SOURCE_PIN_MISMATCH');
 const directSchoolOffers=[...websiteEnquiries,[directSchoolOfferMigrationPin.ordinal,directSchoolOfferMigrationPin.name,directSchoolOfferMigrationPin.digest]];
 const deleteSql=(await readFile(new URL('../../persistence/postgres/migrations/'+parentChildDeletionMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(deleteSql)!==parentChildDeletionMigrationPin.digest)throw fault('SQL_PARENT_CHILD_DELETION_MIGRATION_SOURCE_PIN_MISMATCH');
 const parentChildDeletion=[...directSchoolOffers,[parentChildDeletionMigrationPin.ordinal,parentChildDeletionMigrationPin.name,parentChildDeletionMigrationPin.digest]];
 const attendanceSql=(await readFile(new URL('../../persistence/postgres/migrations/'+dailyRideAttendanceMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(attendanceSql)!==dailyRideAttendanceMigrationPin.digest)throw fault('SQL_DAILY_ATTENDANCE_MIGRATION_SOURCE_PIN_MISMATCH');
 const dailyRideAttendance=[...parentChildDeletion,[dailyRideAttendanceMigrationPin.ordinal,dailyRideAttendanceMigrationPin.name,dailyRideAttendanceMigrationPin.digest]];
 const nearbySql=(await readFile(new URL('../../persistence/postgres/migrations/'+nearbyCaptainDispatchMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(nearbySql)!==nearbyCaptainDispatchMigrationPin.digest)throw fault('SQL_NEARBY_DISPATCH_SOURCE_PIN_MISMATCH');
 const nearbyCaptainDispatch=[...dailyRideAttendance,[22,nearbyCaptainDispatchMigrationPin.name,nearbyCaptainDispatchMigrationPin.digest]];
 const walletSql=(await readFile(new URL('../../persistence/postgres/migrations/'+manualWalletMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(walletSql)!==manualWalletMigrationPin.digest)throw fault('SQL_MANUAL_WALLET_MIGRATION_SOURCE_PIN_MISMATCH');
 const manualWallet=[...nearbyCaptainDispatch,[23,manualWalletMigrationPin.name,manualWalletMigrationPin.digest]];
 const renewalSql=(await readFile(new URL('../../persistence/postgres/migrations/'+schoolRenewalMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(renewalSql)!==schoolRenewalMigrationPin.digest)throw fault('SQL_SCHOOL_RENEWAL_MIGRATION_SOURCE_PIN_MISMATCH');
 const schoolRenewals=[...manualWallet,[24,schoolRenewalMigrationPin.name,schoolRenewalMigrationPin.digest]];
 const cashfreeSql=(await readFile(new URL('../../persistence/postgres/migrations/'+cashfreeMigrationPin.name+'.sql',import.meta.url),'utf8')).replaceAll('\r\n','\n');
 if(sha(cashfreeSql)!==cashfreeMigrationPin.digest)throw fault('SQL_CASHFREE_MIGRATION_SOURCE_PIN_MISMATCH');
 const cashfree=[...schoolRenewals,[25,cashfreeMigrationPin.name,cashfreeMigrationPin.digest]];
 return Object.freeze({cashfree:cashfree.map(Object.freeze),schoolRenewals:schoolRenewals.map(Object.freeze),manualWallet:manualWallet.map(Object.freeze),nearbyCaptainDispatch:nearbyCaptainDispatch.map(Object.freeze),dailyRideAttendance:dailyRideAttendance.map(Object.freeze),parentChildDeletion:parentChildDeletion.map(Object.freeze),directSchoolOffers:directSchoolOffers.map(Object.freeze),websiteEnquiries:websiteEnquiries.map(Object.freeze),current:old.map(Object.freeze),successor:next.map(Object.freeze),schoolReview:schoolReview.map(Object.freeze),checkout:checkout.map(Object.freeze),schoolOffers:schoolOffers.map(Object.freeze),instituteEnrollmentDocuments:instituteEnrollmentDocuments.map(Object.freeze)});}
export async function verifyInstituteBridgeHistory(rows){
 const m=await instituteBridgeManifest(); const exp=rows.length===12?m.current:rows.length===13?m.successor:rows.length===14?m.schoolReview:rows.length===15?m.checkout:rows.length===16?m.schoolOffers:rows.length===17?m.instituteEnrollmentDocuments:rows.length===18?m.websiteEnquiries:rows.length===19?m.directSchoolOffers:rows.length===20?m.parentChildDeletion:rows.length===21?m.dailyRideAttendance:rows.length===22?m.nearbyCaptainDispatch:rows.length===23?m.manualWallet:rows.length===24?m.schoolRenewals:rows.length===25?m.cashfree:[];
 if(!exp.length||rows.some((r,i)=>!r||!((Number.isSafeInteger(r.ordinal)&&r.ordinal===i+1)||r.ordinal===String(i+1))||r.name!==exp[i][1]||r.digest!==exp[i][2]))throw fault('SQL_STAGING_MIGRATION_DIGEST_MISMATCH');
 return rows.length===12?'current-12':rows.length===13?'successor-13':rows.length===14?'school-review-14':rows.length===15?'checkout-15':rows.length===16?'school-offers-16':rows.length===17?'institute-enrollment-documents-17':rows.length===18?'website-enquiries-18':rows.length===19?'direct-school-offers-19':rows.length===20?'parent-child-deletion-20':rows.length===21?'daily-ride-attendance-21':rows.length===22?'nearby-captain-dispatch-22':rows.length===23?'manual-wallet-23':rows.length===24?'school-renewals-24':'cashfree-25';}
