import {readArchive} from './archive.mjs';
const [file]=process.argv.slice(2);
if(!file||process.stdin.isTTY)throw Error('Use the documented secure PowerShell prompt, not a passphrase argument.');
let data='';
for await(const c of process.stdin){data+=c;if(data.length>260)throw Error('Passphrase input too long.');}
const p=Buffer.from(data.replace(/\r?\n$/,''));data='';
try{
 const v=await readArchive(file,p);
 console.log(JSON.stringify({startedUtc:v.startedUtc,endedUtc:v.endedUtc,mode:v.mode,records:v.rows,collections:v.collections.length,fullyVerified:true}));
}finally{p.fill(0);}
