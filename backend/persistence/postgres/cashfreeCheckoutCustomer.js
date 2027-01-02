const bad=()=>Object.assign(Error('Your registered Indian mobile number is needed before payment.'),{status:409,code:'CHECKOUT_CONTACT_REQUIRED'});
export function productionCheckoutCustomer(parent){
 const id=parent?._id;
 if(typeof id!=='string'||!/^[a-f0-9]{24}$/.test(id)||typeof parent.phone!=='string')throw bad();
 const match=/^(?:\+91|91)?([6-9][0-9]{9})$/.exec(parent.phone.trim().replace(/[ -]/g,''));
 if(!match)throw bad();
 return {customerId:'asan_'+id,customerPhone:match[1]};
}
export function requireCashfreeClient(capability){
 if(capability?.cashfreeCheckoutVersion!=='1')throw Object.assign(Error('Update the ASAN Rides app before starting this payment.'),{status:426,code:'CHECKOUT_APP_UPDATE_REQUIRED'});
}
