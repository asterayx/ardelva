// This module is only linked into a tagged Demo release. The private Worker
// receives no Demo bindings, cookies, bearer tokens or other request headers.
export async function scaleRoute(req,env) {
  const entered=performance.now();
  const url=new URL(req.url);
  if(url.pathname!=="/api/mrag-scale")return null;
  const refuse=()=>new Response(null,{status:404});
  const match=/^([a-f0-9]{40})\.(\d{13})\.([a-f0-9]{64})$/.exec(env.SCALE_VERIFIER??"");
  if(!match || !env.SYNTHETIC || env.DEMO_SSO!=="on" || env.DEMO_REVISION!==match[1] ||
     url.origin!=="https://demo.ardelva.com" || url.search || req.method!=="POST" ||
     req.headers.has("authorization") || req.headers.has("cookie") || req.headers.has("origin") || req.headers.has("upgrade"))return refuse();
  const age=Date.now()-Number(match[2]);
  const key=req.headers.get("x-scale-ticket")??"";
  if(age<0 || age>=15*60000 || !/^[A-Za-z0-9_-]{43}$/.test(key))return refuse();
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key));
  if([...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,"0")).join("")!==match[3])return refuse();
  const data=await req.text();
  if(data.length>512)return refuse();
  let res;
  try {
    res=await env.SYNTHETIC.fetch("https://synthetic/run",{method:"POST",body:data});
  } catch {return new Response(null,{status:503});}
  if(!res.ok)return new Response(null,{status:502});
  return new Response(res.body,{headers:{"content-type":"application/json","cache-control":"no-store",
    "x-scale-router-ms":String(performance.now()-entered)}});
}
