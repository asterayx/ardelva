import { limitedBody } from "../requestLimit";
import { AppRuns } from "./runs";
import type { LightApps } from "./index";
import type { AppCopy, Binding } from "./types";
import { installCopy } from "./sharing";

type ImportRequest={key:string;ticket?:string;appVersion:number;version:number;reviewed:boolean;bindings:Binding[]};

// Both storage modes use the same selection, version and confirmation checks.
export async function appRequest(req:Request,apps:LightApps,host:ConstructorParameters<typeof AppRuns>[0],
  resolve:(body:ImportRequest)=>Promise<Response|{receipt:string;copy:AppCopy}>) {
  const {sql,tables,language}=host;
  const url=new URL(req.url), path=url.pathname.replace(/^\/api/,""),m=req.method;
  const json=(data:unknown)=>Response.json(data);
  const fail=(error:string,status:number)=>Response.json({error},{status});
  if (path === "/light-apps/import" && m === "POST") {
    const bytes=await limitedBody(req,64*1024);
    const body=bytes && await new Response(bytes).json<ImportRequest>().catch(()=>null);
    if(!body)return fail("无效请求",400);
    const result=await resolve(body);
    if(result instanceof Response)return result;
    const {receipt,copy}=result;
    return json(host.atomic(()=>{
      const prior=sql.exec<{app:string}>("SELECT app FROM light_app_imports WHERE receipt=?",receipt).toArray()[0];
      if(prior)return {id:prior.app,existing:true};
      const saved=installCopy(apps,tables,copy,body.bindings);
      sql.exec("INSERT INTO light_app_imports VALUES(?,?)",receipt,saved.id);
      return {id:saved.id,existing:false};
    }));
  }
  if (path === "/light-apps/sources" && m === "GET") {
    return json({seq:tables.seq(),tables:tables.list().map(({id,name,views,columns})=>({
      id,name,views:views.map(({id,name,hidden})=>({id,name,hidden})),
      columns:columns.filter(c=>c.type==="text" || c.type==="number").map(({id,name,type})=>({id,name,type})),
    }))});
  }
  if (path === "/light-apps/runs" || path === "/light-apps/review") {
    const runs=new AppRuns(host);
    if(path==="/light-apps/runs" && m==="GET" && url.searchParams.has("run"))
      return json({item:runs.result(url.searchParams.get("run")!)??null});
    if(path==="/light-apps/runs" && m==="GET" && url.searchParams.has("products"))
      return json({products:runs.products(url.searchParams.get("id")??"",Number(url.searchParams.get("version")))});
    if(path==="/light-apps/runs" && m==="GET")
      return json({item:runs.latest(url.searchParams.get("id")??"",Number(url.searchParams.get("version")))});
    if(m!=="POST") return fail("Method not allowed",405);
    if(path==="/light-apps/review") return json(runs.review(await req.json()));
    return json(await runs.start(await req.json()));
  }
  if (m === "DELETE" && path === "/light-apps") {
    const id=url.searchParams.get("id")??"";
    const version=url.searchParams.get("version");
    host.atomic(()=>apps.remove(id,version===null?undefined:Number(version)));
    return json({ok:true});
  }
  if (m === "GET" && path === "/light-apps") return json({ items: apps.list() });
  if (m !== "POST") return fail("Method not allowed", 405);
  if (path === "/light-apps/generate") {
    const input=await req.json<Parameters<typeof apps.generate>[0]>();
    return json(await apps.generate({...input,language:input?.language??language}));
  }
  if(path!=="/light-apps") return fail("Not found",404);
  return json(apps.save(await req.json()));
}
