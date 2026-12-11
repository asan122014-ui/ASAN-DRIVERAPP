import http from 'node:http';
import path from 'node:path';
import {mkdir,realpath,lstat} from 'node:fs/promises';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {MongoClient} from 'mongodb';
import {createBackup} from './archive.mjs';

const [host,user,approvedWindowsFolder]=process.argv.slice(2);
if(!/^cluster0\.[a-z0-9]+\.mongodb\.net$/i.test(host??'')||!/^asan_backup_[a-z0-9_]+$/.test(user??'')||!path.isAbsolute(approvedWindowsFolder??'')){
  throw Error('Supply the explicitly approved ASAN Atlas host, temporary backup login, and local private folder.');
}
const owner='/owner-'+randomBytes(24).toString('base64url');
const source='/source-'+randomBytes(24).toString('base64url');
let pass,started=false;
const expiry=setTimeout(()=>{if(!started){pass?.fill(0);pass=undefined;console.error('The unused local passphrase form expired.');server.close();process.exitCode=1;}},20*60*1000);
const html=(res,code,body)=>{
 res.writeHead(code,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'same-origin','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"});
 res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>ASAN Rides private backup</title><main>'+body+'</main>');
};
const ownerForm='<h1>Set your ASAN backup recovery passphrase</h1><p>Use a long, unique passphrase (at least 20 characters). Save it in your password manager before continuing. Without it the encrypted backup can’t be restored. Do not put it in chat.</p><form method="post" autocomplete="off"><p><label>Recovery passphrase <input type="password" name="passphrase" minlength="20" maxlength="128" required autocomplete="new-password"></label></p><p><label>Confirm recovery passphrase <input type="password" name="confirmation" minlength="20" maxlength="128" required autocomplete="new-password"></label></p><button type="submit">Set passphrase privately</button></form>';
const ownerDone='<h1>Passphrase received privately</h1><p>You can return control to Chilli. Keep the passphrase in your password manager, separate from the backup. There is nothing to paste into chat.</p>';
const sourceForm='<h1>ASAN temporary read-only connection</h1><form method="post" autocomplete="off"><label>Temporary Atlas credential <input type="password" name="source" required autocomplete="off" maxlength="128"></label><button>Run the approved backup</button></form>';
function scoped(req){
 const expected='127.0.0.1:'+server.address().port;
 const origin='http://'+expected;
 return req.headers.host===expected&&(req.method==='GET'||req.headers.origin===origin);
}
async function privateDirectory(){
 await mkdir(approvedWindowsFolder,{recursive:true,mode:0o700});
 const p=await realpath(approvedWindowsFolder);
 const entry=await lstat(approvedWindowsFolder);
 if(!entry.isDirectory()||entry.isSymbolicLink()||path.resolve(p).toLowerCase()!==path.resolve(approvedWindowsFolder).toLowerCase()||p.startsWith('\\\\'))throw Error('Approved backup storage is not the expected real local directory.');
 return p;
}
async function start(password){
 let mongo;
 try{
   const folder=await privateDirectory();
   const label=new Date().toISOString().slice(0,19).replace(/[-:]/g,'').replace('T','-');
   const f=path.join(folder,'ASAN-Mongo-'+label+'Z-'+randomBytes(3).toString('hex')+'.asanbk');
   const uri='mongodb+srv://'+encodeURIComponent(user)+':'+encodeURIComponent(password)+'@'+host+'/?authSource=admin&retryWrites=false&readPreference=primary';
   mongo=new MongoClient(uri,{tls:true,tlsAllowInvalidCertificates:false,tlsAllowInvalidHostnames:false,serverSelectionTimeoutMS:20000,maxPoolSize:3,appName:'ASAN-approved-read-only-backup'});
   password='';
   const result=await createBackup({mongo,file:f,pass});
   console.log(JSON.stringify({backup:fileName(f),startedUtc:result.report.startedUtc,finishedUtc:result.report.endedUtc,mode:result.report.mode,databases:2,
      records:result.report.rows,collections:result.report.collections.length,encryptedBytes:result.bytes,fullyVerified:true}));
 }catch(e){
   // The underlying driver error may include connection metadata. Log only a code and category.
   console.error('Backup stopped without publishing an unverified file. Type='+String(e.name)+' Code='+String(e.code??'none'));
   process.exitCode=1;
 }finally{
   pass?.fill(0);pass=undefined;
   await mongo?.close().catch(()=>{});
 }
}
const fileName=p=>path.basename(p);
const server=http.createServer(async(req,res)=>{
 if(!scoped(req)||![owner,source].includes(req.url))return html(res,404,'<h1>Not available</h1>');
 if(req.method==='GET'){
   return req.url===owner?html(res,200,pass?ownerDone:ownerForm)
     :html(res,200,pass&&!started?sourceForm:'<h1>Waiting for the owner’s recovery passphrase</h1>');
 }
 if(req.method!=='POST'||!String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded'))return html(res,403,'<h1>Not available</h1>');
 try{
   let raw='';
   for await(const chunk of req){raw+=chunk;if(raw.length>2048)return html(res,413,'<h1>Form too large</h1>');}
   const form=new URLSearchParams(raw);raw='';
   if(req.url===owner){
     if(pass||started)return html(res,409,ownerDone);
     const a=Buffer.from(form.get('passphrase')??''),b=Buffer.from(form.get('confirmation')??'');
     form.delete('passphrase');form.delete('confirmation');
     const okay=a.length>=20&&a.length<=256&&a.length===b.length&&timingSafeEqual(a,b);
     b.fill(0);
     if(!okay){a.fill(0);return html(res,400,'<p>The two entries must match and be at least 20 characters.</p>'+ownerForm);}
     pass=a;
     console.log('Owner set the recovery passphrase privately.');
     res.writeHead(303,{Location:owner,'Cache-Control':'no-store'});res.end();return;
   }
   if(!pass||started)return html(res,409,'<h1>The owner has not unlocked this backup run</h1>');
   const credential=form.get('source');form.delete('source');
   if(!/^[\x21-\x7e]{16,128}$/.test(credential??''))return html(res,400,sourceForm);
   started=true;
   clearTimeout(expiry);
   html(res,200,'<h1>Read-only encrypted backup started</h1>');
   server.close();
   await start(credential);
 }catch{html(res,400,'<h1>The private form could not be completed</h1>');}
});
server.requestTimeout=12000;
server.headersTimeout=8000;
server.listen(0,'127.0.0.1',()=>{
 const root='http://127.0.0.1:'+server.address().port;
 console.log('Owner passphrase form: '+root+owner);
 console.log('Temporary source form: '+root+source);
});
