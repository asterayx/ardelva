import { KnowledgeCredentials, type Credential } from "./KnowledgeCredentials";
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, RefreshCw } from "lucide-react";
import catalog from "../../src/org/knowledgeCatalog.json";
import { api } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { askConfirm, errorText, formatTime, formatSize } from "./common";
import { OfficialKnowledge, officialLabel, type OfficialAction, type OfficialSource } from "./OfficialKnowledge";

const actions = ["install", "verify", "update", "rollback", "uninstall"] as const;
type Action = typeof actions[number];
type Pack = {
  pack: string;
  revision: string;
  items: { id: string; current: string | null; latest: string; prior?: string; ready: boolean; assets: number }[];
  allowed: Action[];
};
type Preview = {proof:string; size:number; versions:{
  source:string; version:string; size:number; reason:"current"|"newer"|"protected"|"rollback"|"remove"
}[]};
type Status = {
  credential?: Credential;
  packs: Pack[];
  official?: OfficialSource[];
  job?: { action: Action | OfficialAction | "history" | "cleanup"; source?: string; packs: string[]; state: "running" | "done" | "failed"; reason?: string; started: number };
};
function label(action: Action | OfficialAction | "history" | "cleanup") {
  if (action === "prepare" || action === "publish" || action === "disable" || action === "discard")
    return officialLabel(action);
  if(action==="history" || action==="cleanup")return t("历史版本清理");
  return { install: t("安装"), verify: t("校验"), update: t("更新知识包"), rollback: t("回滚"), uninstall: t("卸载") }[action];
}
function title(id: string) {
  const category = catalog.categories.find(c => c.id === id);
  return lang === "zh" ? category?.zh : category?.name;
}
function failure(reason?: string) {
  switch (reason) {
    case "official-download": return t("官网获取失败，请检查网络、来源地址和图文格式。");
    case "conversion": return t("图文转换或完整性检查失败，请核对官网版本及转换工具。");
    case "download": return t("下载失败，请检查私有仓库、只读凭据和网络连接。");
    case "missing-release": return t("缺少当前版本的知识包。请配置下载凭据或在服务器的 knowledge 目录放入新版独立包或完整包。");
    case "storage": return t("知识包存储空间或配额不足。请检查数据卷的剩余容量和可用文件数。");
    case "unpack": return t("无法读写知识包缓存。请检查数据卷的目录权限和文件类型。");
    case "archive": return t("归档损坏或摘要不符，请重新获取安装包。");
    case "integrity": return t("文件校验未通过，请检查来源目录及审核清单。");
    case "conflict": return t("已安装版本发生变化，请刷新后重试。");
    default: return t("操作中断，请检查会话、磁盘空间和来源状态。已完成的来源会保留。");
  }
}

type Usage = {
  sources:{source:string;assets:number;documents:number;vectors:number;tables:number}[];
  at:number; cache?:number;
};

function bytes(n:number) {
  const unit=n>=2**30?3:n>=2**20?2:n>=1024?1:0;
  return (n/1024**unit).toLocaleString(undefined,{maximumFractionDigits:2})+" "+["B","KiB","MiB","GiB"][unit];
}

export function KnowledgeUsage({org}:{org:string}) {
  const [data,show]=useState<Usage>();
  const [error,warn]=useState("");
  const [revision,reload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    warn("");
    api<Usage>("GET","/o/"+encodeURIComponent(org)+"/knowledge/usage",undefined,{signal,cache:"no-store"})
      .then(report=>{if(!signal.aborted)show(report);},e=>{if(!signal.aborted)warn(errorText(e));});
    return ()=>controller.abort();
  },[org,revision]);
  const packs=new Map<string,{assets:number;documents:number;vectors:number;tables:number}>();
  let total=0;
  for (const s of data?.sources??[]) {
    const id=catalog.sources.find(x=>x.id===s.source)?.category??s.source;
    const row=packs.get(id)??{assets:0,documents:0,vectors:0,tables:0};
    row.assets+=s.assets;
    row.documents+=s.documents;
    row.vectors+=s.vectors;
    row.tables+=s.tables;
    packs.set(id,row);
    total+=s.documents+s.vectors+s.tables;
  }
  return <section className="ent-index" aria-label={t("知识包空间占用")}>
    <div className="ent-index-head">
      <h3>{t("知识包空间占用")}</h3>
      {data&&<strong>{bytes(total)}</strong>}
      <button className="btn sm ghost" aria-label={t("刷新空间占用")} onClick={()=>reload(n=>n+1)}><RefreshCw size={15}/></button>
    </div>
    {error&&<p role="alert">{error}</p>}
    {!data&&!error&&<span role="status">{t("加载中…")}</span>}
    {data&&<>
      {packs.size===0 && <p className="hint">{t("尚未安装知识包")}</p>}
      {[...packs].sort(([a],[b])=>a.localeCompare(b)).map(([id,row])=>
        <div className="row" key={id}>
          <div className="row-main">
            <div className="row-title">{title(id) ? `${id} · ${title(id)}` : id}</div>
            <div className="ent-index-counts">
              <span>{t("正文")} {bytes(row.documents)}</span>
              <span>{t("分析表")} {bytes(row.tables)}</span>
              <span>{t("向量")} {bytes(row.vectors)}</span>
            </div>
          </div>
          <strong>{bytes(row.documents+row.tables+row.vectors)}</strong>
        </div>)}
      {data.cache!==undefined&&<div className="ent-index-counts">{t("服务器共享安装缓存（另计）")} <b>{bytes(data.cache)}</b></div>}
      <small>{t("按已安装版本统计正文、分析表和向量，不含附件、历史版本和数据库开销。数据缓存一分钟。")}</small>
      <small>{t("最近更新")} {new Date(data.at).toLocaleString()}</small>
    </>}
  </section>;
}

export function KnowledgeManager({ org }: { org: string }) {
  const path = "/o/" + encodeURIComponent(org) + "/knowledge/manager";
  const [data, setData] = useState<Status>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ids, setIds] = useState<string[]>([]);
  const [keep,setKeep] = useState(1);
  const [history,preview] = useState<Preview>();
  function select(ids:string[]){ setIds(ids); preview(undefined); }
  const job = data?.job;
  const running = job?.state === "running";
  const locked = busy || running;
  const handledInstall = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (job?.action !== "install" || running || handledInstall.current === job.started) return;
    handledInstall.current = job.started;
    // Clear completed rows once. A later manual selection is for maintenance.
    setIds(prev => prev.filter(id => !job.packs.includes(id) ||
      (job.state !== "done" && !data?.packs.find(p => p.pack === id)?.items.every(s => s.current))));
  }, [job, running, data?.packs]);
  const load = useCallback(async (signal?: AbortSignal) => {
    preview(undefined);
    try {
      const status = await api<Status>("GET", path, undefined, { signal, cache: "no-store" });
      if (!signal?.aborted) { setData(status); setError(""); }
    } catch (e) { if (!signal?.aborted) setError(errorText(e)); }
  }, [path]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  useEffect(() => {
    if (!running) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await load(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    };
    timer = setTimeout(poll, 2000);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [load, running]);

  const packs = data?.packs ?? [];
  const selected = packs.filter(p => ids.includes(p.pack));
  const installable = packs.filter(p => p.allowed.includes("install"));
  const toInstall = installable.filter(p => ids.includes(p.pack));
  async function inspect(plan?:Preview) {
    const selection = selected.map(({pack, revision}) => ({pack, revision}));
    if(plan && !await askConfirm(t("清理旧版本")+" · "+formatSize(plan.size), {
      body:t("将永久删除标记为待清理的版本，无法撤销。"),danger:true,confirm:t("清理旧版本")
    }))return;
    setBusy(true);
    preview(undefined);
    setError("");
    try {
      const result=await api<{history:Preview}>("POST",path,{
        action:plan?"cleanup":"history",selection,keep,proof:plan?.proof
      });
      if(plan) {
        await load();
        await inspect();
      } else preview(result.history);
    } catch(e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  const run = async (action: Action) => {
    preview(undefined);
    const targets = action === "install" ? toInstall : selected;
    const selection = targets.map(({pack, revision}) => ({pack, revision}));
    const names = targets.map(p => title(p.pack)).join(" · ");
    if (action !== "verify" && !await askConfirm(label(action) + " · " + names, {
      body: action === "uninstall" ? t("将停用所选离线来源并移入回收站，保留个人记录和历史快照。") :
        action === "rollback" ? t("有旧版的来源将回到下方列出的已审核版本，其他来源保持不变。") :
          t("将校验文件并逐个发布来源，组织成员可读取已发布的内容。"),
      danger: action === "uninstall" || action === "rollback", confirm: label(action),
    })) return;
    setBusy(true);
    setError("");
    try {
      const started = await api<Status>("POST", path, { action, selection });
      if (action === "install") select(targets.map(p => p.pack));
      setData(prev => ({ ...prev, ...started }));
    } catch (e) {
      await load();
      setError(errorText(e));
    } finally { setBusy(false); }
  };

  const runOfficial = async (action: OfficialAction, body: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      await api("POST", path, { action, ...body });
      await load();
    } catch (e) {
      await load();
      setError(errorText(e));
    } finally { setBusy(false); }
  };
  return <section className="km" aria-label={t("知识包管理")}>
    <div className="km-head">
      <strong>{t("知识包管理")}</strong>
      <button className="btn ghost sm" disabled={busy} onClick={() => void load()}><RefreshCw size={14}/>{t("刷新")}</button>
    </div>
    {!data && !error && <p role="status">{t("正在载入…")}</p>}
      {job && <p role="status" className={job.state === "failed" ? "error-text" : "hint"}>
        {formatTime(job.started)} · {label(job.action)} {job.source || job.packs.join(", ")} · {running ? t("处理中…") :
          job.state === "done" ? t("已完成") : failure(job.reason)}
      </p>}
    {error && <p role="alert" className="error-text">{error}</p>}
    {!!data?.official?.length && <>
      <h3>{t("官网图文扩展")} · 07 {title("07")}</h3>
      <p className="hint">{t("独立于离线包。下载后仅管理员可审阅，确认安装后成员才能访问。")}</p>
      {data.official.map(item => <OfficialKnowledge key={org + item.revision} item={item} path={path} locked={locked} run={runOfficial}/>)}
    </>}
    <h3>{t("离线知识包")}</h3>
    <p className="hint">{t("校验检查已装版本的离线文件，未安装时检查可用版本。NASA 与 Azure 单独授权和维护。")}</p>
    {data?.credential && <KnowledgeCredentials value={data.credential} path={path} locked={locked}
      setBusy={setBusy} reload={load}/>}
    {data && <>
      {packs.some(p => p.items.some(s => !s.ready)) &&
        <p className="notice">{t("部分来源缺少安装包。请配置下载凭据或在服务器的 knowledge 目录放入已审核的归档。")}</p>}
      <div className="km-actions">
        <label><input type="checkbox" disabled={locked} checked={ids.length === packs.length}
          onChange={e => select(e.target.checked ? packs.map(p => p.pack) : [])}/>{t("全选")} · {ids.length}/{packs.length}</label>
        {installable.length > 0 && installable.length < packs.length &&
          <button className="btn ghost sm" disabled={locked} onClick={() => select(installable.map(p => p.pack))}>
            {t("全选待安装")} · {installable.length}</button>}
        {actions.map(a => <button key={a} className={a === "install" ? "btn sm primary" : "btn sm"}
          disabled={locked || (a === "install" ? !toInstall.length : !selected.length || !selected.every(p => p.allowed.includes(a)))}
          onClick={() => void run(a)}>{label(a)}{a === "install" && toInstall.length > 0 && toInstall.length !== selected.length ? " · " + toInstall.length : ""}</button>)}
      </div>
      <details>
        <summary>{t("历史版本清理")}</summary>
        <p className="hint">{t("只清理所选来源已校验的旧版解压目录。保留当前版、更新版、归档、数据快照和个人记录。")}</p>
        <div className="km-actions">
          <label>{t("每个来源保留的回滚版本数")} <select disabled={locked} value={keep}
            onChange={e => { setKeep(Number(e.target.value)); preview(undefined); }}>
            {[1,2,3,5,10].map(n => <option key={n} value={n}>{n}</option>)}
          </select></label>
          <button className="btn sm" disabled={locked || !selected.some(p=>p.items.some(s=>s.current))}
            onClick={()=>void inspect()}>{t("预览空间")}</button>
          {history && <button className="btn sm" disabled={locked || !history.size}
            onClick={()=>void inspect(history)}>{t("清理旧版本")} · {formatSize(history.size)}</button>}
        </div>
        {busy && <p role="status">{t("处理中…")}</p>}
        {history && <>
          {!history.size && <p role="status">{t("没有可清理的旧版本。")}</p>}
          {history.versions.map(v=><div key={v.source+v.version}>
            {v.source} · <code title={v.version}>{v.version.slice(0,12)}</code> · {
              {current:t("当前版本"),rollback:t("保留回滚"),newer:t("保留新版"),protected:t("未通过校验，已保留"),remove:t("待清理")}[v.reason]
            } · {v.reason==="protected"?"—":formatSize(v.size)}
          </div>)}
        </>}
      </details>
    </>}
    {packs.map(({ pack, items, allowed }) => {
      const installed = items.filter(s => s.current).length;
      const checked = ids.includes(pack);
      return <div key={pack}>
        {(pack === "01" || pack === "08") && <h3>{pack === "01" ? t("专业工作智能") : t("个人生活智能")}</h3>}
        <div className="km-row" data-selected={checked} data-installed={installed === items.length}>
          <label>
            <input type="checkbox" checked={checked} disabled={locked}
              onChange={e => select(e.target.checked ? [...ids, pack] : ids.filter(id => id !== pack))}/>
            <span>{pack} · {title(pack)}</span>
          </label>
          <span className="km-state">
            {installed === items.length && <CheckCircle2 size={15}/>}
            {allowed.includes("update") ? t("可更新") : installed === items.length ? t("已安装") :
              installed ? t("部分安装") : allowed.includes("install") ? t("待安装") : t("缺少安装包")}
          </span>
          <details>
            <summary>{t("{n} 个来源 · {m} 项已安装资产", { n: items.length, m: items.reduce((n,s) => n+s.assets, 0) })}</summary>
            {items.map(s => <p key={s.id}>{s.id} · {catalog.sources.find(c => c.id === s.id)?.name}
              <br/>{t("当前版本")} <code title={s.current ?? ""}>{s.current?.slice(0, 12) ?? "—"}</code>
              {s.ready && <> · {t("可用版本")} <code title={s.latest}>{s.latest.slice(0, 12)}</code></>}
              {s.prior && <> · {t("可回滚至")} <code title={s.prior}>{s.prior.slice(0, 12)}</code></>}
            </p>)}
          </details>
        </div>
      </div>;
    })}
  </section>;
}
