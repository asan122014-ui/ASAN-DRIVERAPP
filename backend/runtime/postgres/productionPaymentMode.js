const fault=()=>Object.assign(new Error('Specify one explicit PostgreSQL payment mode'),{code:'SQL_PRODUCTION_PAYMENT_MODE_REQUIRED'});

export function productionPaymentMode(env){
 if(env?.ASAN_LIVE_PAYMENTS==='enabled'&&env.ASAN_LIVE_PAYMENT_RECOVERY==='enabled')return 'live';
 if(env?.ASAN_LIVE_PAYMENTS==='disabled'&&env.ASAN_LIVE_PAYMENT_RECOVERY==='disabled')return 'disabled';
 throw fault();
}
