import { useEffect,useState } from "react";
import { ArrowUpRight, ArrowRight, BookOpen, BriefcaseBusiness, Building2, Code2, Coins, Headphones, Layers3, Sparkles, Truck } from "lucide-react";
import { portfolio, teams, visitorQuestions,visitorRoles } from "../../src/org/showcase";
import symbol from "../symbol.svg";
import "./demo.css";

const icons=[Building2,Layers3,Code2,Truck,BriefcaseBusiness,Coins,Headphones];
type Visit={token:string;role:number;expires:number};
async function request<T>(data:object):Promise<T>{
  const r=await fetch("/api/demo",{method:"POST",credentials:"omit",redirect:"error",
    headers:{"Content-Type":"application/json","x-ardelva":"1"},body:JSON.stringify(data)});
  const value=await r.json().catch(()=>null);
  if(!r.ok)throw Error(value?.error||"连接失败，请稍后再试");
  return value;
}
export default function PublicDemo(){
  const [visit,start]=useState<Visit>(),[error,warn]=useState(""),[waiting,wait]=useState(false);
  useEffect(()=>{
    if(!visit)return;
    const t=setTimeout(()=>start(undefined),Math.max(0,visit.expires-Date.now()));
    return ()=>clearTimeout(t);
  },[visit]);
  async function enter(role:number){
    warn("");wait(true);
    try{const r=await request<Visit>({action:"start",role});start({...r,role});}
    catch(e){warn((e as Error).message)}finally{wait(false)}
  }
  return <div className="demo-shell"><div className="demo-wrap">
    <header><b><img src={symbol} alt=""/>Ardelva</b><span>企业体验</span>
      {visit?<button onClick={()=>start(undefined)}>切换角色</button>:<a href="/?login">管理员登录 <ArrowUpRight size={14}/></a>}</header>
    {visit?<Workshop visit={visit}/>:<>
      <div className="demo-intro"><small>云杉科技　 /　 模拟企业</small>
        <h1>从一个角色，<br/>走进团队的知识库。</h1>
        <p>跟进一场交付、查阅会议决策，或让 AI 帮你整理交接摘要。</p>
        <div className="demo-art" aria-hidden><BookOpen size={62} strokeWidth={1.1}/></div>
      </div>
      <div className="demo-heading"><h2>选择体验身份</h2><small>无需注册　·　30 分钟体验</small></div>
      {error&&<p role="alert">{error}</p>}
      <div className="demo-roles">{visitorRoles.map((role,i)=>{
        const Icon=icons[i];
        return <button disabled={waiting} key={role} onClick={()=>enter(i)}>
          <Icon/><strong>{role}</strong><span>{i?teams[i-1][2]:"组织全景与部门进展"}</span><ArrowRight size={17}/>
        </button>})}</div>
      <p className="demo-note">仅含模拟资料。勾选与笔记只在当前页面生效，刷新即恢复。请勿输入真实企业数据。</p>
    </>}
  </div></div>
}

function Workshop({visit}:{visit:Visit}){
  const [dept,set]=useState(Math.max(0,visit.role-1)),[selected,pick]=useState(11);
  const [tasks,update]=useState<Record<string,boolean>>({}),[notes,write]=useState<Record<string,string>>({});
  const [answer,show]=useState(""),[busy,wait]=useState(false),[remaining,count]=useState(5);
  const records=portfolio(dept),record=records[selected];
  async function ask(question:number){
    wait(true);show("");
    try{const r=await request<{answer:string;remaining:number}>({action:"ask",token:visit.token,question,team:dept});count(r.remaining);show(r.answer)}
    catch(e){show((e as Error).message)}finally{wait(false)}
  }
  return <><div className="demo-heading"><h2>云杉科技　/　{visitorRoles[visit.role]}</h2><small>模拟数据</small></div>
    {visit.role===0&&<>
      <div className="demo-metrics">{[["组织成员",30],["部门",6],["文档",168],["会议纪要",36],["项目任务",144],["团队记忆",72]].map(([k,n])=><div key={k}><small>{k}</small><strong>{n}</strong></div>)}</div>
      <div className="demo-tabs">{teams.map(([name],i)=><button key={name} disabled={busy} aria-pressed={dept===i} onClick={()=>{set(i);show("")}}>{name}</button>)}</div>
    </>}
    <div className="demo-work">
      <aside><h3>{teams[dept][0]}工作区</h3>{records.slice().reverse().map((r,i)=>
        <button key={r.ref} aria-pressed={selected===11-i} onClick={()=>pick(11-i)}>{r.title}<small>{r.days?r.days+" 天前":"今天"}</small></button>)}</aside>
      <article key={record.ref}><small>{record.ref}　/　{record.owner}</small>
        <h2>{record.title}</h2>
        {record.docs.map(d=><section key={d.name}><b>{d.name}</b><p>{d.text}</p></section>)}
        {record.meeting&&<section><b>会议纪要</b><p>{record.meeting}</p></section>}
        <h3>本阶段工时表</h3>
        <table><thead><tr><th>项目</th><th>负责人</th><th>工时</th></tr></thead><tbody>
          {records.filter(x=>x.phase===record.phase).map(x=><tr key={x.ref}><td>{x.project}</td><td>{x.owner}</td><td>{x.hours} h</td></tr>)}
        </tbody></table>
        <h3>项目任务</h3>{record.tasks.map((task,i)=>{
          const k=record.ref+i;
          return <label key={k}><input type="checkbox" checked={tasks[k]??record.days>14} onChange={e=>update({...tasks,[k]:e.target.checked})}/> {task}</label>
        })}
        <details><summary>审阅记录 · 3</summary>{record.reviews.map(x=><p key={x}>{x}</p>)}</details>
        <textarea placeholder="写下你的审阅意见，仅本次体验可见" value={notes[record.ref]??""} onChange={e=>write({...notes,[record.ref]:e.target.value})} maxLength={2000}/>
      </article>
      <section className="demo-ai"><Sparkles/><h3>向团队知识提问</h3><p>使用最近三份项目复盘资料，调用真实模型。</p>
        {visitorQuestions.map((q,i)=><button key={q} disabled={busy||remaining===0} onClick={()=>ask(i)}>{q}</button>)}
        <p aria-live="polite">{busy?"正在查阅资料…":answer}</p><small>本次剩余 {remaining} 次</small>
        <h3>团队记忆</h3><p>{record.memory}</p>
      </section>
    </div></>;
}
