// Linked into a tagged Demo release only. The private Worker receives the
// fixed release marker and a bounded synthetic payload. No request headers
// from the client or credentials are forwarded to the service.
export async function scaleRoute(req,env) {
  const entered=performance.now();
  const url=new URL(req.url);
  if(url.pathname!=="/api/mrag-scale")return null;
  const refuse=()=>new Response(null,{status:404});
  const release=env.SCALE_RELEASE;
  const match=/^([a-f0-9]{40})\.(\d{13})\.([a-f0-9]{64})$/.exec(env.SCALE_VERIFIER??"");
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(release??"") ||
     !match || !env.SYNTHETIC || env.DEMO_SSO!=="on" || env.DEMO_REVISION!==match[1] ||
     url.origin!=="https://demo.ardelva.com" || url.search ||
     req.headers.has("authorization") || req.headers.has("cookie") || req.headers.has("origin"))return refuse();
  const issued=Number(match[2]);
  const current=()=>Date.now()>=issued && Date.now()<issued+900000 &&
    env.DEMO_SSO==="on" && env.DEMO_REVISION===match[1] &&
    env.SCALE_VERIFIER===match[0] && env.SCALE_RELEASE===release;
  if(!current())return refuse();
  const upgrade=req.headers.has("upgrade");
  if(!upgrade && req.method==="HEAD" && req.headers.get("x-scale-release")===release &&
     !req.headers.has("x-scale-ticket")){
    return new Response(null,{status:204,headers:{"cache-control":"no-store"}});
  }
  const key=req.headers.get("x-scale-ticket")??"";
  const slot=req.headers.get("x-scale-user")??"";
  if(upgrade ? (req.method!=="GET" || req.headers.get("upgrade")?.toLowerCase()!=="websocket" ||
       !/^(?:[0-9]|[1-4][0-9])$/.test(slot)) : req.method!=="POST")return refuse();
  if(!/^[A-Za-z0-9_-]{43}$/.test(key))return refuse();
  const encoder=new TextEncoder();
  const authorized=async()=>{
    const digest=await crypto.subtle.digest("SHA-256",encoder.encode(key));
    return current() && [...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,"0")).join("")===match[3];
  };
  const deliver=body=>env.SYNTHETIC.fetch("https://synthetic/run",{
    method:"POST",body,headers:{"x-scale-release":release},
  });
  if(!await authorized())return refuse();
  if(upgrade){
    const pair=new WebSocketPair(),server=pair[1];
    let busy=false,closed=false,last=0;
    function close(){
      if(closed)return;
      closed=true;
      clearTimeout(expiry);
      try{server.close(1008,"rejected");}catch{}
    }
    server.accept();
    const expiry=setTimeout(close,Math.max(1,issued+900000-Date.now()));
    server.addEventListener("error",close);
    server.addEventListener("close",()=>{closed=true;clearTimeout(expiry);});
    server.addEventListener("message",async event=>{
      const start=performance.now();
      if(closed || busy || !current() || typeof event.data!=="string" ||
         event.data.length>512 || encoder.encode(event.data).byteLength>512)return close();
      busy=true;
      try{
        const {id,input}=JSON.parse(event.data);
        if(!Number.isSafeInteger(id)||id!==last+1 || input?.user!==Number(slot) ||
           (input.op!=="query" && input.op!=="path") || !await authorized() || closed)return close();
        last=id;
        const res=await deliver(JSON.stringify(input));
        if(!res.ok){await res.body?.cancel();return close();}
        const data=await res.json();
        const reply=JSON.stringify({id,status:200,data,routerMs:performance.now()-start});
        if(closed || !current() || encoder.encode(reply).byteLength>4096)return close();
        server.send(reply);
      }catch{close();}
      finally{busy=false;}
    });
    return new Response(null,{status:101,webSocket:pair[0]});
  }
  const data=await req.text();
  if(encoder.encode(data).byteLength>512 || !current())return refuse();
  let res;
  try{res=await deliver(data);}
  catch{return new Response(null,{status:503});}
  if(!res.ok || !current()){
    await res.body?.cancel();
    return new Response(null,{status:502});
  }
  return new Response(res.body,{headers:{"content-type":"application/json","cache-control":"no-store",
    "x-scale-router-ms":String(performance.now()-entered)}});
}
