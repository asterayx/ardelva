import { AppError, LightApps, check } from "./index";
import { appRequest } from "./request";
import { exportCopy } from "./sharing";
import type { ChatMessage } from "../protocol";
import type { TablesService } from "../tables";
import type { Sources } from "./types";
import type { DeviceApps } from "./deviceBridge";

// The browser commits the entire SQLite image only on success. Never put the
// device database, table bindings or local run history into a server replica.
export async function deviceApps(req:Request,sql:SqlStorage,tables:TablesService,bridge:DeviceApps) {
  const url=new URL(req.url);
  try {
    sql.exec("CREATE TABLE IF NOT EXISTS light_app_imports(receipt TEXT PRIMARY KEY,app TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS light_app_runs(run TEXT PRIMARY KEY,app TEXT NOT NULL,version INTEGER NOT NULL,request TEXT NOT NULL,conv TEXT,data TEXT NOT NULL)");
    const chats=new Map<string,ChatMessage[]>();
    if(url.pathname==="/light-apps/generate"){
      const {sources}=await req.clone().json<{sources:Sources}>();
      check(Array.isArray(sources?.questions) && sources.questions.length<=20);
      for(const {conv} of sources.questions){
        check(typeof conv==="string" && /^[a-f0-9-]{36}$/i.test(conv));
        if(!chats.has(conv))chats.set(conv,await bridge.messages(conv));
      }
    }
    const apps=new LightApps({sql,tables:()=>tables,messages:id=>chats.get(id)??[],
      complete:(_,data)=>bridge.complete("generate",data)});
    if(url.pathname==="/light-apps/export"){
      const app=apps.latest(url.searchParams.get("id")??"");
      check(app,"找不到应用",404);
      return Response.json(exportCopy(app));
    }
    return await appRequest(req,apps,{
      language:bridge.language,sql,tables,atomic:work=>work(),search:bridge.search,
      execute:(data,validate)=>{validate();return bridge.complete("execute",data);},
    },async body=>{
      check(body.reviewed===true && typeof body.key==="string");
      const view=await bridge.read(body.key,body.ticket);
      const copy=view.content.app;
      check(view.mode==="fixed" && copy && view.version===body.version && copy.version===body.appVersion,"请重新预览共享应用",409);
      const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(body.key));
      return {receipt:btoa(String.fromCharCode(...new Uint8Array(digest))),copy};
    });
  } catch(error) {
    if(error instanceof AppError)return Response.json({error:error.message},{status:error.status});
    throw error;
  }
}
