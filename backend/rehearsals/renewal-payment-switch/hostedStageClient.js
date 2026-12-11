import assert from 'node:assert/strict';
const origin='https://asan-parent-split-web.onrender.com';
const email='parent.one@example.test';

export async function hostedQaStore({runId,accessKey,send=fetch}){
  assert.match(runId,/^qa-[a-f0-9-]{36}$/);
  assert.match(accessKey,/^[0-9a-f]{64}$/i);
  const session={gate:null,refresh:null,token:null};
  async function request(path,{json,form,withSession=true}={}){
    const response=await send(origin+path,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(75_000),
      headers:{origin,accept:'application/json','content-type':form?'application/x-www-form-urlencoded':'application/json',
        ...(path==='/api/parent-web-session'?{'x-asan-parent-web':'1'}:{}),
        ...(withSession&&session.gate?{cookie:[session.gate,session.refresh].filter(Boolean).join('; ')}:{}),
        ...(withSession&&session.token?{authorization:'Bearer '+session.token}:{})},
      body:form?form.toString():JSON.stringify(json??{})});
    if(response.status>=300&&response.status<400&&path!=='/__stage-access')throw Error('Unexpected redirect from QA');
    return response;
  }
  async function login(key){
    const gate=await request('/__stage-access',{form:new URLSearchParams({key}),withSession:false});
    const header=gate.headers.getSetCookie().find(v=>v.startsWith('__Host-asanStageAccess='))?.split(';')[0];
    if(gate.status!==303 || !/^__Host-asanStageAccess=[0-9a-f]{64}$/.test(header??''))throw Error('Invalid Render staging access');
    session.gate=header;
    const otp=await request('/api/fixture/parent-auth/send-login-otp',{json:{email}});
    if(!otp.ok || (await otp.json()).success!==true)throw Error('Could not request the fictional staging login');
    const auth=await request('/api/parent-web-session',{json:{action:'verify-login-otp',email,otp:'123456'}});
    const result=await auth.json();
    if(!auth.ok || !result.success || typeof result.accessToken!=='string')throw Error('Fictional staging login did not complete');
    session.refresh=auth.headers.getSetCookie().map(v=>v.split(';')[0]).find(v=>/^__Host-[A-Za-z0-9_-]+=[A-Za-z0-9._-]+$/.test(v));
    session.token=result.accessToken;
  }
  const call=async(action,other={})=>{
    const res=await request('/api/fixture/neon-renewal-storage',{json:{runId,action,...other}});
    if(!res.ok)throw Error('The hosted Neon test route returned HTTP '+res.status);
    const result=await res.json();
    assert.equal(result.success,true);
    return result.data;
  };
  await login(accessKey);
  accessKey=null;
  try{
    assert.deepEqual(await call('counts'),{bookings:0,payments:0,receipts:0});
  }catch(error){
    try{await request('/api/parent-web-session',{json:{action:'logout'}});}catch{}
    throw error;
  }
  return {
    load:()=>call('load'),
    save:(previous,row)=>call('save',{previous,row}),
    rowCounts:()=>call('counts'),
    async close(){
      try{
        await call('cleanup');
        assert.deepEqual(await call('counts'),{bookings:0,payments:0,receipts:0});
      }finally{
        try{await request('/api/parent-web-session',{json:{action:'logout'}});}
        finally{session.gate=null;session.refresh=null;session.token=null;}
      }
    }
  };
}
