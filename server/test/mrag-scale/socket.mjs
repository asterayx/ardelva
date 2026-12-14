// Only the isolated measurement data plane uses this client. The HTTP
// transport still provisions, verifies, revokes and clears every store.
import WebSocket from "ws";

const endpoint="wss://demo.ardelva.com/api/mrag-scale";
const maxRequest=512,maxPayload=4096;
const code=n=>Number.isInteger(n) && n>=100 && n<=599?n:0;

export function socketClient(ticket,report,open=(url,opts)=>new WebSocket(url,opts)){
  // Avoid exceptions containing the credential, headers or upstream text.
  if(typeof ticket!=="string" || !/^[a-zA-Z0-9_-]{43}$/.test(ticket))throw Error("invalid ticket");
  const sessions=new Map(),slots=new Set(),regions=new Map();
  let opened=0,closed=false;
  function error(op,status=0){
    report({op,protocol:"wss",status:code(status)});
    return Object.assign(Error("measurement socket failed"),{status:code(status)});
  }

  function connect(user){
    const ws=open(endpoint,{
      headers:{"x-scale-ticket":ticket,"x-scale-user":String(user),"User-Agent":"Ardelva-Demo-Verification/1"},
      perMessageDeflate:false,followRedirects:false,maxPayload,
    });
    opened++;
    slots.add(user);
    let pending,id=0,stopped=false;
    // Requests never migrate across sessions. An old close, aborted frame or
    // late send callback cannot affect the replacement session for this user.
    function stop(status){
      if(stopped)return;
      stopped=true;
      sessions.delete(user);
      if(pending){
        const request=pending;
        pending=undefined;
        request.detach();
        request.reject(error(request.op,status));
      }
      if(ws.readyState!==WebSocket.CLOSED)ws.terminate();
    }
    function write(){
      const request=pending;
      if(stopped || !request)return;
      try{
        ws.send(request.body,err=>{
          if(request!==pending)return;
          if(err){stop();return;}
          request.finishMs=performance.now()-request.start;
          complete();
        });
      }catch{stop();}
    }
    function complete(){
      const r=pending;
      if(!r || !r.frame || r.finishMs===undefined)return;
      pending=undefined;
      r.detach();
      const {data,routerMs}=r.frame;
      r.resolve(r.op==="query"?{...data,routerMs,frameMs:r.frameMs,finishMs:r.finishMs}:data);
    }
    ws.once("upgrade",res=>{
      const region=/^[a-f0-9]{16,32}-([A-Z]{3})$/.exec(res.headers["cf-ray"]??"")?.[1];
      if(!stopped && region)regions.set(region,(regions.get(region)??0)+1);
    });
    ws.once("unexpected-response",(_req,res)=>{
      stop(res.statusCode);
      res.destroy();
    });
    ws.on("error",()=>stop());
    ws.once("close",()=>stop());
    ws.once("open",write);
    ws.on("message",(raw,binary)=>{
      const received=performance.now();
      if(stopped)return;
      if(!pending || pending.frame || binary || Buffer.byteLength(raw)>maxPayload){stop();return;}
      let frame;
      try{frame=JSON.parse(raw.toString());}catch{stop();return;}
      if(frame?.id!==pending.id){stop();return;}
      if(frame.status!==200){stop(frame.status);return;}
      const {data,routerMs}=frame;
      if(!data || typeof data!=="object" || Array.isArray(data) ||
         (pending.op==="query" && (!Number.isFinite(routerMs) || routerMs<0 || Object.hasOwn(data,"headersMs")))){
        stop();return;
      }
      pending.frame=frame;
      pending.frameMs=received-pending.start;
      complete();
    });
    return {
      stop,
      get nextId(){return id+1;},
      request(op,body,signal,start){
        if(stopped || pending)throw error(op);
        return new Promise((resolve,reject)=>{
          const abort=()=>stop();
          pending={op,id:++id,start,body,resolve,reject,
            detach:()=>signal.removeEventListener("abort",abort)};
          signal.addEventListener("abort",abort,{once:true});
          if(signal.aborted)abort();
          else if(ws.readyState===WebSocket.OPEN)write();
          else if(ws.readyState!==WebSocket.CONNECTING)stop();
        });
      },
    };
  }

  return {
    async send(input,signal){
      const start=performance.now();
      const {op,user}=input;
      if(op!=="query" && op!=="path")throw Error("invalid socket operation");
      if(closed || signal.aborted || !Number.isInteger(user) || user<0 || user>=50)throw error(op);
      let body;
      try{body=JSON.stringify({id:sessions.get(user)?.nextId??1,input});}
      catch{throw error(op);}
      if(Buffer.byteLength(body)>maxRequest)throw error(op);
      if(!sessions.has(user)){
        try{sessions.set(user,connect(user));}
        catch{throw error(op);}
      }
      return sessions.get(user).request(op,body,signal,start);
    },
    close(){
      if(closed)return;
      closed=true;
      for(const session of sessions.values())session.stop();
      report({op:"close",protocol:"wss",slots:slots.size,opened,regions:Object.fromEntries(regions)});
    },
  };
}
