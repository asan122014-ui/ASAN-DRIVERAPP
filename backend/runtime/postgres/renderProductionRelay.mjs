import net from 'node:net';
import tls from 'node:tls';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

const fault=code=>Object.assign(new Error(code),{code});
const relayIdentity='asan-db-relay.asanrides.com';
const relayPort=18437;
export async function openRenderProductionRelay(env){
 if(env.RENDER!=='true'||env.IS_PULL_REQUEST!=='false'||env.ASAN_PRODUCTION_TRANSPORT!=='mtls-relay')throw fault('SQL_RENDER_RELAY_EXPLICIT_MODE_REQUIRED');
 const host=env.ASAN_RENDER_RELAY_HOST;
 if(!host||!(net.isIP(host)===4||host===relayIdentity)||!/^[0-9a-f]{64}$/.test(env.ASAN_RENDER_RELAY_CA_SHA256??''))throw fault('SQL_RENDER_RELAY_IDENTITY_REQUIRED');
 if(net.isIP(host)===4&&/^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2[0-9]|3[01]))(?:\.|$)/.test(host))throw fault('SQL_RENDER_RELAY_ADDRESS_INVALID');
 const ca=await readFile(env.ASAN_RENDER_RELAY_CA_PATH);
 if(createHash('sha256').update(ca).digest('hex')!==env.ASAN_RENDER_RELAY_CA_SHA256)throw fault('SQL_RENDER_RELAY_CA_MISMATCH');
 const [key,cert]=await Promise.all([readFile(env.ASAN_RENDER_RELAY_CLIENT_KEY_PATH),readFile(env.ASAN_RENDER_RELAY_CLIENT_CERT_PATH)]);
 const secureContext=tls.createSecureContext({key,cert,ca,minVersion:'TLSv1.3'});
 const sockets=new Set();let active=0;
 const server=net.createServer(local=>{
  if(active>=5){local.destroy();return;}
  active++;sockets.add(local);local.pause();
  const remote=tls.connect({host,port:relayPort,servername:relayIdentity,secureContext,rejectUnauthorized:true,minVersion:'TLSv1.3'});
  sockets.add(remote);
  const deadline=setTimeout(()=>{local.destroy();remote.destroy();},8000);deadline.unref();
  const destroy=()=>{local.destroy();remote.destroy();};
  local.once('error',destroy);remote.once('error',destroy);
  local.once('close',()=>{active--;sockets.delete(local);remote.destroy();});
  remote.once('close',()=>{clearTimeout(deadline);sockets.delete(remote);local.destroy();});
  remote.once('secureConnect',()=>{
   clearTimeout(deadline);
   if(!remote.authorized){destroy();return;}
   local.pipe(remote);remote.pipe(local);local.resume();
  });
 });
 await new Promise((resolve,reject)=>{const fail=()=>reject(fault('SQL_RENDER_RELAY_LISTEN_FAILED'));server.once('error',fail);server.listen(0,'127.0.0.1',()=>{server.off('error',fail);resolve();});});
 return Object.freeze({port:server.address().port,close:()=>new Promise(resolve=>{for(const s of sockets)s.destroy();server.close(()=>resolve());})});
}
