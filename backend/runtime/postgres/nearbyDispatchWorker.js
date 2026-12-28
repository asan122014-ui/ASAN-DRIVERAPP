import {createNearbyBroadcastService} from '../../persistence/postgres/nearbyDispatchBroadcast.js';
import {clearStaleCaptainAvailability} from '../../persistence/postgres/nearbyDispatchSelection.js';
export function nearbyDispatchMode(env={}){
 const flag=env.ASAN_NEARBY_CAPTAIN_DISPATCH??'disabled';
 if(!['enabled','disabled'].includes(flag)||flag==='enabled'&&(env.ASAN_SCHOOL_OFFERS!=='enabled'||env.ASAN_DIRECT_SCHOOL_OFFERS!=='enabled'))throw Error('SQL_NEARBY_DISPATCH_CONFIGURATION_INVALID');
 return flag==='enabled';
}
export function createNearbyDispatchWorker(pool,{sessions,clock=()=>new Date(),onError=()=>{},intervalMs=15000}={}){
 let timer,active,closed=false;const nearby=createNearbyBroadcastService(pool,{sessions,clock});
 async function runOnce(){
  const date=new Date(clock());await clearStaleCaptainAvailability(pool,date);
  return nearby.expireBatch();
 }
 function queue(){if(!closed){timer=setTimeout(tick,intervalMs);timer.unref?.();}}
 function tick(){if(closed||active)return;active=runOnce().catch(()=>onError('SQL_NEARBY_DISPATCH_FAILED')).finally(()=>{active=undefined;queue();});}
 return Object.freeze({runOnce,start(){if(!closed&&!timer&&!active)queue();},async stop(){closed=true;clearTimeout(timer);await active;}});
}
export async function assertNearbyDispatchAcl(pool){
 const {rows:[r]}=await pool.query(`SELECT
   has_table_privilege(current_user,'asan_app.captain_dispatch_availability','SELECT') AND has_table_privilege(current_user,'asan_app.captain_dispatch_availability','INSERT') AND has_table_privilege(current_user,'asan_app.captain_dispatch_availability','UPDATE') AND
   has_table_privilege(current_user,'asan_app.nearby_dispatch_batches','SELECT') AND has_table_privilege(current_user,'asan_app.nearby_dispatch_batches','INSERT') AND
   has_column_privilege(current_user,'asan_app.nearby_dispatch_batches','state','UPDATE') AND
   has_column_privilege(current_user,'asan_app.nearby_dispatch_batches','winner_id','UPDATE') AND
   has_table_privilege(current_user,'asan_app.nearby_dispatch_recipients','SELECT') AND has_table_privilege(current_user,'asan_app.nearby_dispatch_recipients','INSERT') AND
   has_column_privilege(current_user,'asan_app.nearby_dispatch_recipients','declined_at','UPDATE') AND
   has_column_privilege(current_user,'asan_app.notifications','meta','SELECT') AS ready`);
 if(r?.ready!==true)throw Error('SQL_NEARBY_DISPATCH_ACL_REQUIRED');
}
