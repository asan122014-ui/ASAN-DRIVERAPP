// Application integration must load the attempt under the obligation's SQL
// lock; the UI must not supply provider, account, or fallback selection.
// No Cashfree production activation is possible in this candidate.
const fail=()=>Object.assign(new Error('Existing checkout requires reconciliation; no new payable order.'),{status:503,code:'PAYMENT_PROVIDER_HELD'});
export function resolveCheckoutProvider({attempt,defaultProvider='razorpay',environment,gateways,waived=false}={}){
 if(!['sandbox','production'].includes(environment)||!gateways||!['razorpay','cashfree'].includes(defaultProvider))throw fail();
 // Waiver is terminal only with no unresolved provider attempt. Existing
 // booking/invoice coupon eligibility and ledger checks remain mandatory.
 if(waived){if(attempt)throw fail();return {action:'waived'};}
 if(attempt){
  const {provider,environment:recordedEnvironment,accountRef,state}=attempt;
  if(recordedEnvironment!==environment||!['razorpay','cashfree'].includes(provider)||typeof accountRef!=='string'||!accountRef||
     !['creating','unknown','order_known','captured','blocked'].includes(state))throw fail();
  const gateway=gateways[provider];
  if(!gateway||gateway.provider!==provider||gateway.environment!==environment||gateway.accountRef!==accountRef||provider==='cashfree'&&environment!=='sandbox')throw fail();
  if(state==='captured'){if(!attempt.orderId||!attempt.paymentId)throw fail();return {action:'already_paid',provider};}
  if(state!=='order_known'||!attempt.orderId)throw fail();
  return {action:'reconcile_existing',provider,gateway,orderId:attempt.orderId};
 }
 if(defaultProvider==='cashfree'&&environment!=='sandbox')throw fail();
 const gateway=gateways[defaultProvider];
 if(!gateway||gateway.provider!==defaultProvider||gateway.environment!==environment||typeof gateway.accountRef!=='string'||!gateway.accountRef)throw fail();
 return {action:'reserve_new',provider:defaultProvider,gateway,accountRef:gateway.accountRef};
}
