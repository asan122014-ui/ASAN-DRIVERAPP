import http from 'node:http';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {restoreIntoVolatilePostgres} from './restore-memory.mjs';

const [file,expectedSha256]=process.argv.slice(2);
if(!path.isAbsolute(file??'')||!/^[a-f0-9]{64}$/i.test(expectedSha256??''))throw Error('Use the exact approved backup file and its verified hash.');
const nonce='/restore-'+randomBytes(24).toString('base64url');
let used=false;
const header={'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'same-origin','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"};
const send=(res,code,content)=>{res.writeHead(code,header);res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>ASAN private restore check</title><main>'+content+'</main>');};
const form='<h1>Verify your ASAN backup restore</h1><p>Enter the existing recovery passphrase. The test opens the archive in a separate local memory-only database. It cannot connect to MongoDB Atlas or Neon. Do not send the passphrase in chat.</p><form method="post" autocomplete="off"><label>Backup recovery passphrase <input type="password" name="passphrase" autocomplete="off" required></label><button type="submit">Run the private restore</button></form>';
const server=http.createServer(async(req,res)=>{
 const host='127.0.0.1:'+server.address().port;
 if(req.headers.host!==host||req.url!==nonce||used)return send(res,404,'<h1>Not available</h1>');
 if(req.method==='GET')return send(res,200,form);
 if(req.method!=='POST'||(req.headers.origin!=='http://'+host&&req.headers['sec-fetch-site']!=='same-origin')||!String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded'))
   return send(res,403,'<h1>Not available</h1>');
 try{
  let raw='';
  for await(const chunk of req){raw+=chunk;if(raw.length>1500)return send(res,413,'<h1>Form too large</h1>');}
  const fields=new URLSearchParams(raw);raw='';
  const pass=Buffer.from(fields.get('passphrase')??'');fields.delete('passphrase');
  if(pass.length<20||pass.length>256){pass.fill(0);return send(res,400,'<p>Enter the long recovery passphrase used for this backup.</p>'+form);}
  used=true;clearTimeout(deadline);
  try{
   const info=await restoreIntoVolatilePostgres({file,pass,expectedSha256});
   console.log(JSON.stringify(info));
   send(res,200,'<h1>Private restore passed</h1><p>All records matched. The temporary database is now closed. You can return control to Chilli.</p>');
  }catch(e){
   console.error('Private restore did not complete. Failure category:',e?.code??e?.name??'Error');
   send(res,400,'<h1>Private restore did not complete</h1><p>No live database was affected. Return control to Chilli for the next step.</p>');
   process.exitCode=1;
  }finally{pass.fill(0);server.close();}
 }catch{send(res,400,'<h1>The private form could not be completed</h1>');}
});
server.requestTimeout=15000;
server.headersTimeout=8000;
server.listen(0,'127.0.0.1',()=>console.log('Private recovery form: http://127.0.0.1:'+server.address().port+nonce));
const deadline=setTimeout(()=>{if(!used){console.error('Unused recovery form expired.');server.close();process.exitCode=1;}},20*60*1000);
