import express from 'express';
import {createAdminLocationChangesRouter,createParentLocationChangesRouter} from './childLocationChanges.js';
import {createSchoolBookingsRouter} from './schoolBookings.js';
import {createCommuteBookingsRouter} from './commuteBookings.js';
import {createBookingCheckoutRouter} from './bookingCheckout.js';
import {createInstituteInvoiceCheckoutRouter} from './instituteInvoiceCheckout.js';
import {createPostgresBillingInvoices} from './billingInvoices.js';
import {createPostgresPayoutLedger} from './payoutLedger.js';
import {createCaptainManualWithdrawals} from './captainManualWithdrawals.js';
import {queueCaptainNotice} from './captainNotices.js';
import {createHash} from 'node:crypto';
import {createBookingActivation} from './bookingActivation.js';

const held=(_req,res)=>res.status(501).json({success:false,code:'POSTGRES_FINANCE_ROUTE_HOLD',message:'This operation is not enabled in the PostgreSQL backend.'});
const noStore=(_req,res,next)=>{res.set('Cache-Control','private, no-store');next();};
const bearer=req=>req.get('authorization')?.match(/^Bearer ([^\s]{1,8192})$/i)?.[1];

function createBillingSettingsRouter(simpleRecords,sessions){
 const router=express.Router();
 const verify=async(req,client,write)=>{
  const actor=await sessions.verifyAccess(bearer(req),{kind:'admin'},client);
  if(write&&actor.role!=='superadmin')throw Object.assign(new Error('Super Admin access required.'),{status:403});
 };
 const respond=work=>async(req,res)=>{
  try{res.json({success:true,data:await work(req)});}
  catch(error){
   const status=[401,403].includes(error?.status)?error.status:(error?.name==='ValidationError'?400:503);
   res.status(status).json({success:false,message:status===503?'Billing settings unavailable.':status===400?'Invalid billing settings.':'Admin access is required.'});
  }
 };
 router.get('/',respond(async req=>{await verify(req);return simpleRecords.getBillingSettings();}));
 router.put('/',respond(async req=>{
  await verify(req,undefined,true);
  const patch=req.body;
  if(!patch||typeof patch!=='object'||Array.isArray(patch))throw Object.assign(new Error('Invalid settings'),{name:'ValidationError'});
  return simpleRecords.updateBillingSettings(patch,{authorize:client=>verify(req,client,true)});
 }));
 return router;
}

// Explicit SQL payment composition. Never opens a listener or enables workers,
// and has no default provider, SMTP, maps, socket or legacy route fallback.
export function preparePostgresFinance(pool,{auth,config,simpleRecords}){
 const live=config?.liveEnabled===true, disabled=config?.productionPaymentsDisabled===true;
 const environment=live||disabled?'production':'sandbox';
 if(!auth?.sessions||!simpleRecords||
    (disabled&&(live||config.testOnly===true||config.gateway||config.keyId))||
    (live&&(config.testOnly===true||!config.gateway))||
    (!disabled&&!live&&config?.testOnly!==true))throw new TypeError('Explicit payment mode and authentication required');
 if((config.cashfreeSandboxGateway||config.cashfreeSandboxDefault)&&(config.testOnly!==true||environment!=='sandbox'||!config.gateway||config.manualWalletSandbox===true))throw new TypeError('Cashfree composition requires an isolated sandbox with legacy gateway');
 if((config.cashfreeLiveGateway||config.cashfreeLiveDefault||config.cashfreeLiveReady)&&(!live||config.cashfreeLiveReady!==true||!config.cashfreeLiveGateway||config.cashfreeSandboxGateway||config.cashfreeSandboxDefault))throw new TypeError('Cashfree production requires verified dual-provider readiness');
 const cashfreeOptions={cashfreeSandboxGateway:config.cashfreeSandboxGateway,cashfreeSandboxDefault:config.cashfreeSandboxDefault===true,cashfreeLiveGateway:config.cashfreeLiveGateway,cashfreeLiveDefault:config.cashfreeLiveDefault===true,cashfreeLiveReady:config.cashfreeLiveReady===true};
 const allowCashfreeLive=!!config.cashfreeLiveGateway;
 const allowCashfreeSandbox=!!config.cashfreeSandboxGateway;
 const {sessions}=auth,authApi={sessions,authenticate:sessions.verifyAccess};
 const billing=createPostgresBillingInvoices(pool,{sessions,clock:config.clock,cashfreeSandboxReads:allowCashfreeSandbox||allowCashfreeLive});
 const payouts=createPostgresPayoutLedger(pool,{sessions,clock:config.clock,resolveProof:config.resolvePayoutProof,paymentEnvironment:environment,restrictedPayoutWrites:live||disabled||config.manualWalletSandbox===true,restrictedCheckoutLocks:live,allowCashfreeSandbox,allowCashfreeLive});
 const manualWallet=createCaptainManualWithdrawals(pool,{sessions,paymentEnvironment:environment,clock:config.clock,enabled:(config.testOnly===true&&config.manualWalletSandbox===true&&!live&&!disabled)||(live&&config.manualWalletMode==='enabled'&&config.manualWalletProductionReady===true),
 readOnly:environment==='production'&&config.manualWalletMode==='read_only'&&config.manualWalletProductionReady===true,productionReady:config.manualWalletProductionReady===true,allowCashfreeLive:allowCashfreeLive&&config.manualWalletProductionReady===true,
 onDone:async(c,row)=>{const driver=(await c.query('SELECT "driverId" FROM asan_app.drivers WHERE "_id"=$1',[row.driver_id])).rows[0];
 if(!driver?.driverId)throw Error('Withdrawal owner unavailable');
 await queueCaptainNotice(c,{driverRef:driver.driverId,key:'CAPTAIN_PAYOUT_PROCESSED',sourceId:createHash('sha256').update(row.id).digest('hex').slice(0,24),at:row.updated_at,detail:'Your manual withdrawal has been marked paid. View the recorded transfer reference in Payments.'});}});
 const school=createSchoolBookingsRouter(pool,{clock:config.clock,...config.school,...authApi});
 const commute=createCommuteBookingsRouter(pool,{now:config.clock,...config.commute,...authApi});
 const gateway=config.gateway;
 const keyId=config.keyId;
 const keyPattern=live?/^rzp_live_[A-Za-z0-9]+$/:/^rzp_test_[A-Za-z0-9]+$/;
 if(gateway&&!(typeof keyId==='string'&&keyPattern.test(keyId)))throw new TypeError('Payment key must match the selected mode');
 const common={...authApi,gateway,keyId,environment,clock:config.clock,restrictedCheckoutLocks:live,renewalGate:config.renewalGate===true,...cashfreeOptions};
 const finalizeCaptured=createBookingActivation({ensureBookingPayouts:payouts.ensureBookingPayouts,restrictedCheckoutLocks:live,allowCashfreeSandbox,allowCashfreeLive});
 const checkout=gateway?createBookingCheckoutRouter(pool,{...common,finalizeCaptured,onCaptured:finalizeCaptured}):null;
 const invoiceCheckout=gateway?createInstituteInvoiceCheckoutRouter(pool,common):null;
 function mount(app) {
  if(app.locals.postgresFinance)throw new TypeError('PostgreSQL finance is already mounted');
  const body=express.json({limit:'64kb'});
  const parserErrors=(error,_req,res,next)=>{
   if(error?.type==='entity.too.large'||error?.type==='entity.parse.failed')return res.status(error.status).json({success:false,message:'Invalid request body.'});
   next(error);
  };
  const mountAt=(path,...routers)=>app.use(path,noStore,body,...routers.filter(Boolean),held,parserErrors);
  mountAt('/api/bookings',commute,school);
  mountAt('/api/booking-payments',checkout);
  mountAt('/api/invoices',manualWallet.router,payouts.router,invoiceCheckout,billing.invoiceRouter);
  mountAt('/api/institute/finance',billing.instituteFinanceRouter);
  mountAt('/api/admin/billing',createBillingSettingsRouter(simpleRecords,sessions));
  mountAt('/api/child-location-changes',createParentLocationChangesRouter(pool,{sessions}),createAdminLocationChangesRouter(pool,{sessions}));
  app.locals.postgresFinance=true;
 }
 return Object.freeze({billing,payouts,checkout,invoiceCheckout,mount});
}

