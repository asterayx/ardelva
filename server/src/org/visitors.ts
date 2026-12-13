import { sha256, randomToken } from "../oidc";
import { completeText } from "../llm";
import { defaultConfig } from "../defaults";
import { portfolio, visitorQuestions, visitorRoles, teams } from "./showcase";

// A separate DO instance holds only bounded counters. No login identity, Org
// capability, user-chosen prompt, URL, mail or tools enter this public route.
export async function visitor(db:SqlStorage, b:Record<string,unknown>) {
  const reply=(data:unknown,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
  db.exec("CREATE TABLE IF NOT EXISTS visits(id TEXT PRIMARY KEY,expires INTEGER,role INTEGER,uses INTEGER)");
  const now=Date.now(),day=86400000, until=(Math.floor(now/day)+1)*day;
  db.exec("DELETE FROM visits WHERE expires<=?",now);
  const count=(id:string)=>db.exec<{uses:number}>("SELECT uses FROM visits WHERE id=?",id).toArray()[0]?.uses??0;
  function inc(id:string,cap:number) {
    if(count(id)>=cap)return false;
    db.exec("INSERT INTO visits VALUES(?,?,-1,1) ON CONFLICT(id) DO UPDATE SET uses=uses+1",id,until);
    return true;
  }
  const limited=()=>reply({error:"今日体验额度已用完，仍可浏览示例内容。"},429);
  if(b.action==="start" && typeof b.role==="number" && Number.isInteger(b.role) && visitorRoles[b.role]){
    if(!inc("starts",3000)||!inc("start:"+b.ip,80))return limited();
    const token=randomToken(32),id=await sha256(token),expires=now+30*60000;
    db.exec("INSERT INTO visits VALUES(?,?,?,0)",id,expires,b.role);
    return reply({token,expires});
  }
  if(b.action!=="ask"||typeof b.token!=="string"||typeof b.team!=="number"||!Number.isInteger(b.team)||!teams[b.team]||
    typeof b.question!=="number"||!Number.isInteger(b.question)||!visitorQuestions[b.question])return reply({error:"无效请求"},400);
  const id=await sha256(b.token);
  const row=db.exec<{role:number;uses:number}>("SELECT role,uses FROM visits WHERE id=? AND expires>?",id,Date.now()).toArray()[0];
  if(!row||row.role<0||(row.role!==0&&row.role!==b.team+1))return reply({error:"请重新选择体验角色"},403);
  if(row.uses>=5||!inc("api:"+b.ip,20)||!inc("model",300))return limited();
  db.exec("UPDATE visits SET uses=uses+1 WHERE id=?",id);
  const provider=defaultConfig(false,{baseURL:"https://tg.ardelva.ai/v1"}).providers[0];
  try {
    const answer=await completeText({...provider,maxTokens:1200},"","根据虚构企业资料简洁回答，不超过150字，标注流程编号，不推测未知数据。",
      JSON.stringify({question:visitorQuestions[b.question],資料:portfolio(b.team).slice(-3)}),AbortSignal.timeout(45000),"low");
    return reply({answer,remaining:4-row.uses});
  } catch {return reply({error:"模型暂时不可用，可继续浏览资料。"},503)}
}
