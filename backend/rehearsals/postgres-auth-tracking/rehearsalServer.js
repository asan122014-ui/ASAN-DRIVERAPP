import {createServer} from 'node:http';
import {once} from 'node:events';
import {Server} from 'socket.io';

async function json(req){
  let text='';
  for await(const chunk of req){
    text+=chunk.toString('utf8');
    if(text.length>8192) throw Object.assign(new Error(),{status:413,code:'BODY_TOO_LARGE'});
  }
  try{const result=JSON.parse(text||'{}');if(result&&typeof result==='object'&&!Array.isArray(result))return result;}catch {}
  throw Object.assign(new Error(),{status:400,code:'BODY_INVALID'});
}

export async function openRehearsal(store,deliver){
  const http=createServer(async(req,res)=>{
    const reply=(status,body)=>{
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(body));
    };
    const token=String(req.headers.authorization||'').replace(/^Bearer /,'');
    try {
      if(req.method==='POST'&&req.url==='/fixture/otp'){
        return reply(202,await store.sendCode((await json(req)).email,deliver));
      }
      if(req.method==='POST'&&req.url==='/fixture/sign-in'){
        const {email,code}=await json(req);
        return reply(200,await store.verifyCode(email,code));
      }
      if(req.method==='POST'&&req.url==='/fixture/refresh'){
        const {refreshToken,rotationId}=await json(req);
        return reply(200,await store.refresh(refreshToken,rotationId));
      }
      if(req.method==='POST'&&req.url==='/fixture/logout'){
        const user=await store.access(token,'parent');
        await store.revoke(user);
        io.in('auth-session:'+user.sid).disconnectSockets(true);
        return reply(200,{success:true});
      }
      if(req.method==='GET'&&req.url==='/fixture/account'){
        const {id}=await store.access(token,'parent');
        return reply(200,{id});
      }
      return reply(404,{code:'NOT_FOUND'});
    }catch(error){
      reply(error.status||503,{code:error.status?error.code:'TEST_STORE_UNAVAILABLE'});
    }
  });
  const io=new Server(http,{serveClient:false,transports:['websocket'],maxHttpBufferSize:8192,allowRequest:(req,done)=>done(null,!req.headers.origin)});
  io.use(async(socket,next)=>{
    try{
      const token=socket.handshake.auth?.token;
      const user=await store.access(token);
      socket.data={token,user};
      socket.join('auth-session:'+user.sid);
      next();
    }catch{next(new Error('Session unavailable'));}
  });
  io.on('connection',socket=>{
    // A different login may still be valid after this socket's own session ends.
    const timer=setInterval(async()=>{
      try{await store.access(socket.data.token);}catch{socket.disconnect(true);}
    },500);
    timer.unref();
    socket.once('disconnect',()=>clearInterval(timer));
    socket.on('join_driver_room',async(data,ack)=>{
      const driverId=data?.driverId;
      const done=typeof ack==='function'?ack:()=>{};
      try{
        const parent=await store.access(socket.data.token,'parent');
        if(parent.kind==='parent' && await store.canTrack(parent,driverId)){
          await socket.join('tracking:'+driverId);
          return done({joined:true});
        }
      }catch{}
      return done({joined:false});
    });
    socket.on('send_location',async(data,ack)=>{
      const done=typeof ack==='function'?ack:()=>{};
      try {
        const driver=await store.access(socket.data.token,'driver');
        const fix=await store.saveLocation(driver,data);
        if(!fix) return done({accepted:false});
        const room='tracking:'+driver.driverId;
        const sockets=await io.in(room).fetchSockets();
        await Promise.all(sockets.map(async viewer=>{
          try {
            const parent=await store.access(viewer.data.token,'parent');
            if(await store.canTrack(parent,driver.driverId)) {
              viewer.emit('live_location',fix);
              return;
            }
          }catch{}
          await viewer.leave(room);
        }));
        return done({accepted:true});
      }catch {return done({accepted:false});}
    });
  });
  http.listen(0,'127.0.0.1');
  await once(http,'listening');
  return {
    url:'http://127.0.0.1:'+http.address().port,
    close:async()=>{await io.close();}
  };
}
