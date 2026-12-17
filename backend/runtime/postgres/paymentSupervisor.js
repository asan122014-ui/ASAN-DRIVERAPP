// Serial private-stage polling. SQL owns retry timing, leases and replay safety.
export function createPaymentSupervisor(recovery,{schedule=setTimeout,cancel=clearTimeout}={}){
 if(typeof recovery?.runBatch!=='function')throw TypeError('Recovery engine required');
 let timer,active,started=false,closed=false,healthy=true;
 function queue(delay){
  if(!closed)timer=schedule(tick,delay);
 }
 function tick(){
  if(closed||active)return;
  timer=undefined;
  active=Promise.resolve().then(()=>recovery.runBatch({limit:1})).then(
   ()=>{healthy=true;},
   ()=>{healthy=false;} // Never log provider or DB exception details.
  ).finally(()=>{active=undefined;queue(healthy?5000:15000);});
  return active;
 }
 function start(){if(!started&&!closed){started=true;queue(0);}}
 async function stop(){
  closed=true;
  if(timer!==undefined){cancel(timer);timer=undefined;}
  await active;
 }
 return Object.freeze({start,stop,healthy:()=>healthy});
}
