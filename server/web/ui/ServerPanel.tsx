import { useEffect, useRef, useState } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { categories } from "../lib/presets";
import { roles } from "../../src/defaultRoles";
import { serviceCategory } from "../../src/protocol";
import { DefaultEditor, TestDefault, useConfigState } from "./ConfigEditors";
import { Toggle, errorText, toast, useConfirm } from "./common";

type Provider = {issuer:string;client:string;provider:string;label:string;domains:string;register:boolean};
type State = {
  version:string; enabled:boolean; tokensEnabled:boolean; callback:string; hasKey:boolean;
  provider:Provider; users:{id:string;admin:boolean;name?:string;email?:string;source:string;blocked:boolean;revoked:boolean}[];
  status:{node:string;seconds:number;active:number};
  google:{source:string;client:string;callback:string};
  apns:{source:string;keyId:string;teamId:string;topic:string;voipTopic:string};
};
type Command=(action:string,body?:object)=>Promise<void>;
const methods=["Logto","Google","Microsoft Entra ID","Authentik","Keycloak","OIDC"];
const examples:Record<string,string>={
  Logto:"https://auth.example.com/oidc",Google:"https://accounts.google.com",
  "Microsoft Entra ID":"https://login.microsoftonline.com/{tenant-id}/v2.0",
  Authentik:"https://auth.example.com/application/o/ardelva/",Keycloak:"https://auth.example.com/realms/main",
  OIDC:"https://…",
};

function Defaults() {
  const {state,error}=useConfigState();
  if (!state) return <p>{error||"…"}</p>;
  return <>
    <p className="hint">{t("测试只使用当前草稿。保存后所有使用此默认项的账号立即生效。")}</p>
    <div className="list">{roles.map(role=>{
      const item=state.deployment?.summary ? state.deployment.summary[role] :
        role==="chat" ? state.config.providers.find(p=>p.serverDefault) :
          state.config.services.find(s=>s.serverDefault && serviceCategory[s.kind]===role);
      const free=role==="search"&&state.deployment?.freeSearch;
      const device=item && "kind" in item && item.kind==="appleTTS";
      return <div className="row" key={role}>
        <div className="row-main">
          <div className="row-title">{role==="chat"?t("对话模型"):categories.find(c=>c.id===role)?.title}</div>
          <div className="row-meta">{free?"Parallel + Exa":item?.name||t("未设置")}
            {state.deployment?.locked.includes(role)&&<span className="chip">{t("仅限服务器默认项")}</span>}</div>
          {device?<div className="hint">{t("需在 Apple 设备上使用，网页端不支持")}</div>:
            (item||free)&&<TestDefault role={role}/>}
        </div>
        <DefaultEditor role={role}/>
      </div>;
    })}</div>
  </>;
}

function Identity({data,commit,busy}:{data:State;commit:Command;busy:boolean}) {
  const [form,set]=useState(data.provider);
  const [secret,setSecret]=useState("");
  const [pending,setPending]=useState<{id:string;url:string}>();
  const [verified,verify]=useState(false);
  const [feedback,show]=useState("");
  const [error,fail]=useState("");
  const [checking,check]=useState(false);
  const {ask,node}=useConfirm();
  const keep=data.hasKey&&form.client===data.provider.client&&form.provider===data.provider.provider&&form.issuer===data.provider.issuer;
  const update=(patch:Partial<Provider>)=>{ set({...form,...patch}); setPending(undefined); verify(false);show("");fail(""); };
  const test=async(action:"discover"|"test")=>{
    check(true);show("");fail("");verify(false);setPending(undefined);
    const popup=action==="test"?window.open("about:blank","_blank"):null;
    if(popup)popup.opener=null;
    try {
      const version=data.version;
      if(action==="discover"){
        await api("POST","/server/discover",{issuer:form.issuer,version});
        show(t("已验证身份提供方的发现文档"));
      } else {
        const draft=await api<{id:string;url:string}>("POST","/server/test",{...form,secret,version});
        setPending(draft);
        if(popup)popup.location.replace(draft.url);
      }
    } catch(e){popup?.close();fail(errorText(e));}
    finally{check(false);}
  };
  useEffect(()=>{
    if(!pending||verified)return;
    let stopped=false, timer:number;
    const poll=async()=>{
      try{
        const r=await api<{status:string}>("POST","/server/progress",{version:data.version,id:pending.id});
        if(stopped)return;
        if(r.status==="verified"){verify(true);show(t("测试登录成功，可以启用。"));return;}
        if(["failed","expired"].includes(r.status)){fail(t("测试登录失败或已过期，请检查回调地址、密钥和邮箱域名。"));setPending(undefined);return;}
        timer=window.setTimeout(poll,1600);
      }catch(e){if(!stopped){fail(errorText(e));setPending(undefined);}}
    };
    void poll();
    return ()=>{stopped=true;clearTimeout(timer);};
  },[pending,verified,data.version]);
  const enable=async()=>{
    if(!pending||!verified)return;
    if(data.hasKey && form.issuer!==data.provider.issuer && !await ask(t("切换身份提供方？"),
      {body:t("不同签发者的账号相互独立。原账号数据保留，不会按邮箱自动合并。")}))return;
    await commit("enable",{id:pending.id});
  };
  return <>
    <div className="row">
      <div className="row-main"><div className="row-title">SSO · {data.enabled?data.provider.label:t("未启用")}</div>
        <div className="row-meta">{t("安装管理员始终可以使用令牌登录。")}</div></div>
      {data.enabled&&<button className="btn sm" disabled={busy} onClick={async()=>{if(await ask(t("停止新的 SSO 登录？")))await commit("disable");}}>{t("停用 SSO")}</button>}
    </div>
    <fieldset disabled={busy||checking} style={{border:0,padding:0,margin:0,minWidth:0}}>
      <label className="field"><span>{t("身份提供方")}</span>
        <select className="select" value={form.provider} onChange={e=>{
          const provider=e.target.value;
          update({provider,issuer:provider==="Google"?examples.Google:"",label:provider,client:""});setSecret("");
        }}>{methods.map(m=><option key={m} value={m}>{m==="OIDC"?t("自定义 OIDC"):m}</option>)}</select>
      </label>
      <label className="field"><span>{t("登录按钮名称")}</span><input className="input" maxLength={60} value={form.label} onChange={e=>update({label:e.target.value})}/></label>
      <label className="field"><span>Issuer URL</span><input className="input mono" placeholder={examples[form.provider]} value={form.issuer} onChange={e=>{update({issuer:e.target.value.trim()});setSecret("");}}/></label>
      <div className="row">
        <div className="row-main"><div className="row-title">{t("回调地址")}</div>
          <div className="hint mono" style={{overflowWrap:"anywhere"}}>{data.callback}</div></div>
        <button className="btn sm" onClick={()=>void navigator.clipboard.writeText(data.callback).then(()=>toast(t("已复制")),e=>fail(errorText(e)))}><Copy size={14}/>{t("复制")}</button>
      </div>
      <label className="field"><span>Client ID</span><input className="input" autoComplete="off" value={form.client} onChange={e=>{update({client:e.target.value.trim()});setSecret("");}}/></label>
      <label className="field"><span>Client Secret</span><input className="input" autoComplete="new-password" type="password" value={secret} placeholder={keep?t("已保存，留空则不修改"):""} onChange={e=>{update({});setSecret(e.target.value);}}/></label>
      <label className="field"><span>{t("允许的邮箱域名")}</span><input className="input" placeholder="example.com, example.org" value={form.domains} onChange={e=>update({domains:e.target.value})}/>
        <span className="hint">{t("多个域名用逗号分隔。留空允许所有域名，填写后要求已验证邮箱。")}</span></label>
      <label className="cal-check"><input type="checkbox" checked={form.register} onChange={e=>update({register:e.target.checked})}/>{t("允许首次通过 SSO 登录时创建账号")}</label>
      <p className="hint">{t("测试登录不会创建账号或切换当前会话。验证通过后再保存。")}</p>
      <div className="row-meta" style={{flexWrap:"wrap"}}>
        <button className="btn sm" disabled={!form.issuer} onClick={()=>void test("discover")}>{t("测试连接")}</button>
        <button className="btn sm" disabled={!form.client||!form.label||!form.issuer||(!secret&&!keep)} onClick={()=>void test("test")}>{t("测试登录")}</button>
        <button className="btn primary sm" disabled={!verified} onClick={()=>void enable()}><Check size={14}/>{t("保存并启用 SSO")}</button>
      </div>
    </fieldset>
    {checking&&<p role="status">{t("正在检查…")}</p>}
    {pending&&!verified&&<p><a href={pending.url} target="_blank" rel="noreferrer">{t("在新窗口完成测试登录")}</a></p>}
    {feedback&&<p role="status">{feedback}</p>}
    {error&&<p role="alert" className="error-text">{error}</p>}
    {node}
  </>;
}

function Users({data,commit,busy}:{data:State;commit:Command;busy:boolean}){
  const [name,setName]=useState("");
  const {ask,node}=useConfirm();
  return <>
    <div className="row">
      <div className="row-main">{t("允许普通用户使用令牌登录")}<div className="hint">{t("安装管理员始终可以使用令牌登录。")}</div></div>
      <Toggle label={t("允许普通用户使用令牌登录")} disabled={busy} checked={data.tokensEnabled} onChange={enabled=>void commit("tokens",{enabled})}/>
    </div>
    <label className="field"><span>{t("新令牌账号名称")}</span>
      <input className="input" maxLength={80} value={name} onChange={e=>setName(e.target.value)}/></label>
    <button className="btn sm" disabled={busy||!name.trim()||!data.tokensEnabled} onClick={()=>void commit("issue",{name})}>{t("创建账号并生成令牌")}</button>
    <p className="hint">{t("新令牌创建独立普通账号。安装管理员名单由服务器维护。")}</p>
    <div className="list">{data.users.map(u=><div className="row" key={u.id}>
      <div className="row-main"><div className="row-title">{u.name||u.email||u.id}</div>
        <div className="row-meta">{u.admin?t("管理员"):u.source==="sso"?"SSO":t("访问令牌")}{u.blocked&&<span className="chip">{t("已停用")}</span>}</div>
        <div className="hint mono" style={{overflowWrap:"anywhere"}}>{u.id}</div></div>
      {!u.admin&&<button className="btn sm" disabled={busy} onClick={async()=>{
        if(u.blocked || await ask(t("暂停该账号访问？")))await commit("block",{id:u.id,blocked:!u.blocked});
      }}>{u.blocked?t("恢复访问"):t("暂停访问")}</button>}
      {u.revoked && <button className="btn sm" disabled={busy||!data.tokensEnabled} onClick={()=>void commit("renew",{id:u.id})}>{t("重新生成令牌")}</button>}
      {u.source==="token" && !u.revoked && <button className="btn sm" disabled={busy} onClick={async()=>{
        if(await ask(t("吊销该账号的令牌？"),{danger:true}))await commit("revoke",{id:u.id});
      }}>{t("吊销令牌")}</button>}
    </div>)}</div>{node}
  </>;
}

function Source({source}:{source:string}){
  return <div className="row-meta">{source==="web"?t("已在此页面保存"):source==="file"?t("来自服务器环境文件"):t("未配置")}</div>;
}

function Connections({data,commit,busy}:{data:State;commit:Command;busy:boolean}){
  const [client,setClient]=useState(data.google.client);
  const [secret,setSecret]=useState("");
  const [push,setPush]=useState(data.apns);
  const [key,setKey]=useState("");
  const [error,fail]=useState("");
  const {ask,node}=useConfirm();
  const keepSecret=data.google.source==="web"&&client===data.google.client;
  const keepKey=data.apns.source==="web";
  const id=/^[A-Z0-9]{10}$/;
  return <>
    <fieldset disabled={busy} style={{border:0,padding:0,margin:0,minWidth:0}}>
      <div className="row">
        <div className="row-main"><div className="row-title">{t("Gmail 和 Google 日历")}</div><Source source={data.google.source}/></div>
        {data.google.source==="web"&&<button className="btn sm" onClick={async()=>{
          if(await ask(t("移除此页面保存的 Google 应用？"),{body:t("服务器环境文件中有配置时会恢复使用。")}))await commit("google",{remove:true});
        }}>{t("移除")}</button>}
      </div>
      <p className="hint">{t("在 Google Cloud 创建「Web 应用」类型的 OAuth 客户端，启用 Gmail API 和 Google Calendar API，并登记下方回调地址。")}</p>
      <div className="row">
        <div className="row-main"><div className="row-title">{t("回调地址")}</div>
          <div className="hint mono" style={{overflowWrap:"anywhere"}}>{data.google.callback}</div></div>
        <button className="btn sm" onClick={()=>void navigator.clipboard.writeText(data.google.callback).then(()=>toast(t("已复制")),e=>fail(errorText(e)))}><Copy size={14}/>{t("复制")}</button>
      </div>
      <label className="field"><span>Client ID</span><input className="input" autoComplete="off" value={client} onChange={e=>setClient(e.target.value.trim())}/></label>
      <label className="field"><span>Client Secret</span><input className="input" autoComplete="new-password" type="password" value={secret} placeholder={keepSecret?t("已保存，留空则不修改"):""} onChange={e=>setSecret(e.target.value)}/>
        <span className="hint">{t("更换 Google 应用后，已连接的账号需要重新连接。")}</span></label>
      <button className="btn primary sm" disabled={!client||(!secret&&!keepSecret)} onClick={()=>void commit("google",{client,secret})}><Check size={14}/>{t("保存")}</button>

      <div className="row" style={{marginTop:24}}>
        <div className="row-main"><div className="row-title">{t("iPhone 推送通知（APNs）")}</div><Source source={data.apns.source}/></div>
        {data.apns.source==="web"&&<button className="btn sm" onClick={async()=>{
          if(await ask(t("移除此页面保存的 APNs 配置？"),{body:t("服务器环境文件中有配置时会恢复使用。")}))await commit("apns",{remove:true});
        }}>{t("移除")}</button>}
      </div>
      <p className="hint">{t("密钥必须来自给 App 签名的 Apple 开发者团队，Bundle ID 与 App 一致。")}</p>
      <label className="field"><span>Key ID</span><input className="input mono" autoComplete="off" maxLength={10} value={push.keyId} onChange={e=>setPush({...push,keyId:e.target.value.trim().toUpperCase()})}/></label>
      <label className="field"><span>Team ID</span><input className="input mono" autoComplete="off" maxLength={10} value={push.teamId} onChange={e=>setPush({...push,teamId:e.target.value.trim().toUpperCase()})}/></label>
      <label className="field"><span>Bundle ID</span><input className="input mono" autoComplete="off" placeholder="com.example.app" value={push.topic} onChange={e=>setPush({...push,topic:e.target.value.trim()})}/></label>
      <label className="field"><span>{t("来电推送 Topic（可选）")}</span><input className="input mono" autoComplete="off" placeholder={(push.topic||"com.example.app")+".voip"} value={push.voipTopic} onChange={e=>setPush({...push,voipTopic:e.target.value.trim()})}/></label>
      <label className="field"><span>{t("APNs 密钥（.p8 文件内容）")}</span>
        <textarea className="textarea mono" rows={5} autoComplete="off" spellCheck={false} value={key} placeholder={keepKey?t("已保存，留空则不修改"):"-----BEGIN PRIVATE KEY-----"} onChange={e=>setKey(e.target.value)}/></label>
      <button className="btn primary sm" disabled={!id.test(push.keyId)||!id.test(push.teamId)||!push.topic||(!key.trim()&&!keepKey)}
        onClick={()=>void commit("apns",{keyId:push.keyId,teamId:push.teamId,topic:push.topic,voipTopic:push.voipTopic,key})}><Check size={14}/>{t("保存")}</button>
    </fieldset>
    {error&&<p role="alert" className="error-text">{error}</p>}
    {node}
  </>;
}

export function ServerPanel({telemetry,defaultsOnly}:{telemetry?:boolean;defaultsOnly?:boolean}){
  if(defaultsOnly) return <section className="section">
    <div className="section-head"><h2>{t("默认模型与服务")}</h2></div>
    <Defaults/>
  </section>;
  return <Management telemetry={telemetry}/>;
}

function Management({telemetry}:{telemetry?:boolean}){
  const [data,setData]=useState<State>();
  const [error,fail]=useState("");
  const [busy,setBusy]=useState(false);
  const [token,setToken]=useState("");
  const [index,select]=useState(0);
  const pending=useRef<AbortController | null>(null);
  const refresh=()=>{
    pending.current?.abort();
    const controller=pending.current=new AbortController();
    fail("");
    api<State>("GET","/server",undefined,{signal:controller.signal}).then(
      value=>{if(!controller.signal.aborted)setData(value);},
      e=>{if(!controller.signal.aborted)fail(errorText(e));});
  };
  useEffect(()=>{refresh();return ()=>pending.current?.abort();},[]);
  const commit:Command=async(action,body)=>{
    if(!data||busy)return;
    pending.current?.abort();
    setBusy(true);fail("");
    try {
      const {token,...next}=await api<State&{token?:string}>("POST","/server/"+action,{...body,version:data.version});
      setData(next);setToken(token||"");toast(t("服务器配置已生效"));
    }catch(e){fail(errorText(e));}finally{setBusy(false);}
  };
  return <section className="section">
    <div className="section-head"><h2>{t("服务器管理")}</h2>
      {telemetry && <a href="/telemetry/" target="_blank" rel="noopener noreferrer">{t("实时监控")}</a>}
      <button className="icon-btn" title={t("刷新")} aria-label={t("刷新")} disabled={busy} onClick={refresh}><RefreshCw size={16}/></button></div>
    <div className="tabs" style={{flexWrap:"wrap"}}>{[t("默认模型与服务"),t("身份认证"),t("用户与权限"),t("系统状态"),t("连接与推送")].map((label,i)=>
      <button key={label} className={index===i?"on":""} aria-pressed={index===i} onClick={()=>{if(i!==index){select(i);setToken("");}}}>{label}</button>)}</div>
    {error&&<p role="alert" className="error-text">{error}</p>}
    {data && <>
      {index===0&&<Defaults/>}
      <div hidden={index!==1}><Identity key={data.version} data={data} commit={commit} busy={busy}/></div>
      {index===2&&<>
        {token&&<div className="field"><span>{t("令牌只显示一次，请立即保存在安全位置。")}</span>
          <input className="input mono" readOnly value={token} onFocus={e=>e.target.select()}/>
          <button className="btn sm" onClick={()=>setToken("")}>{t("关闭")}</button></div>}
        <Users key={data.version} data={data} commit={commit} busy={busy}/>
      </>}
      {index===4&&<Connections key={data.version} data={data} commit={commit} busy={busy}/>}
      {index===3&&<div className="list">
        {[[t("运行环境"),"Node.js "+data.status.node+" · SQLite"],[t("运行时间"),t("{n} 秒",{n:data.status.seconds})],
          [t("账号数量"),data.users.length],["SSO",data.enabled?data.provider.label:t("未启用")],
          [t("身份提供方"), data.enabled?data.provider.issuer:"—"]].map(([k,v])=><div className="row" key={k}>
          <div className="row-main">{k}</div><div className="hint" style={{overflowWrap:"anywhere"}}>{v}</div></div>)}
      </div>}
    </>}
  </section>;
}
