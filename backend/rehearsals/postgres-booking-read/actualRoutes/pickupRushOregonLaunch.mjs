import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

// Temporary, offline-triggered benchmark installed only on the separate Oregon fixture.
export function launchPickupRushIfEnabled({hosted,mode,origin}){
  let secret=process.env.ASAN_PICKUP_RUSH_QA_PASSWORD;
  if(!secret)return false;
  if(!hosted||mode!=='backend'||origin!=='https://asan-parent-split-api.onrender.com'||!/^[a-f0-9]{64}$/.test(secret)){
    console.warn('PICKUP_REGION_QA refused staging preconditions');return false;
  }
  delete process.env.ASAN_PICKUP_RUSH_QA_PASSWORD;
  const file=fileURLToPath(new URL('./pickupRushOregon.runner.mjs',import.meta.url));
  const worker=spawn(process.execPath,['--experimental-test-module-mocks','--test',file],{
    env:{PATH:process.env.PATH,ASAN_PICKUP_INTERNAL_PASSWORD:secret},stdio:['ignore','pipe','ignore'],shell:false,
  });
  secret=null;
  console.log('PICKUP_REGION_QA started');
  const fail=(label)=>console.log('PICKUP_REGION_QA '+label);
  const lines=createInterface({input:worker.stdout,crlfDelay:Infinity});
  lines.on('line',line=>{
    const clean=line.trim();
    const x=clean.match(/^# (PICKUP_QA|PICKUP_QA_RTT|PICKUP_QA_SQL) (\{[\d.,":{}A-Za-z _-]+\})$/);
    if(x){
      try{
        const v=JSON.parse(x[2]); if(Object.values(v).some(n=>n!==null&&(typeof n!=='number'||!Number.isFinite(n))))return;
        console.log(x[1]+' '+JSON.stringify(v));
      }catch{}
    }else if(/^ok 1 - one School ride:/.test(clean))fail('complete_ride_passed');
    else if(/^not ok 1 - one School ride:/.test(clean))fail('complete_ride_failed');
    else if(clean.startsWith('# Verified the temporary schema contains no test records.'))fail('synthetic_rows_cleared');
    else if(clean.includes('Managed Neon preflight failed:'))fail('Neon_preflight_failed');
  });
  const stop=setTimeout(()=>{worker.kill('SIGTERM');fail('worker_timeout');},220000);
  stop.unref();
  worker.once('error',()=>{clearTimeout(stop);fail('worker_start_failed');});
  worker.once('close',(code,signal)=>{clearTimeout(stop);console.log('PICKUP_REGION_QA exit '+(Number.isInteger(code)?code:-1)+(signal?' interrupted':''));});
  return true;
}
