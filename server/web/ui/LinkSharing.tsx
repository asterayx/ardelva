import { useEffect, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, Globe2, Link2, RefreshCw, ShieldCheck, Users } from "lucide-react";
import type { ShareContent, ShareKind, ShareMeta, ShareMode, ShareOptions, ShareView } from "../../src/shareContent";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { Modal, errorText, formatTime } from "./common";
import { useCopyFeedback } from "../lib/useCopyFeedback";

type Source = { kind: ShareKind; source: string };
type Preview = { content: ShareContent; revision: string };
const label = (mode: ShareMode) => ({ live: t("实时只读"), fixed: t("固定快照"), publish: t("可更新快照") })[mode];

// 分享内容不能调用已登录账号的解析器、图表、HTML 预览、笔记跳转或外部图片加载器。
function Document({ content }: { content: ShareContent }) {
  return <article className="link-document">
    <h1>{content.title}</h1>
    {content.blocks.map(({ role, text }, index) => <section key={index} className={"link-block " + role}>
      {role !== "note" && <strong>{role === "user" ? t("提问") : t("助理")}</strong>}
      <div className="md">
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
          a: ({ children }) => <span>{children}</span>,
          img: ({ alt }) => <span className="muted">〔{alt || t("图片")}〕</span>,
          table: ({ children }) => <div className="md-table"><table>{children}</table></div>,
          code: ({ children }) => <code className="md-inline-code">{children}</code>,
        }}>{text}</ReactMarkdown>
      </div>
    </section>)}
  </article>;
}

export function ShareDialog({ target, close }: { target?: Source; close: () => void }) {
  return <Modal title={target ? t("链接分享") : t("我的分享")} onClose={close}>
    <SharePanel target={target} />
  </Modal>;
}

export function SharePanel({ target, nativeCopy }: { target?: Source; nativeCopy?: (text: string) => void }) {
  const [data, setData] = useState<ShareOptions>();
  const [org, setOrg] = useState("");
  const [external, setExternal] = useState(false);
  const [mode, setMode] = useState<ShareMode>("fixed");
  const [preview, setPreview] = useState<Preview & { ref: Source; existing?: ShareMeta }>();
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revoke, setRevoke] = useState("");
  const { result, copy } = useCopyFeedback();
  const [reload, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    api<ShareOptions>("GET", "/links").then(options => {
      if (!active) return;
      setData(options);
      setOrg(options.orgs[0]?.id ?? "");
      setExternal(!options.orgs.length);
      setMode(target?.kind === "chat" ? "fixed" : options.orgs.length ? "live" : "publish");
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [reload, target?.kind, target?.source]);

  const act = async (job: () => Promise<void>) => {
    setBusy(true); setError(""); setMessage("");
    try { await job(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const review = (ref: Source, existing?: ShareMeta) => act(async () => {
    const body = { kind: ref.kind, source: ref.source };
    const p = await api<Preview>("POST", "/links/preview", body);
    setUrl(""); setRevoke(""); setPreview({ ...p, ref: body, existing });
  });
  const publish = () => act(async () => {
    if (!preview || !data) return;
    const { existing, revision, ref } = preview;
    const path = existing ? "/links/" + existing.id + "/publish" : "/links";
    const r = await api<{ link: ShareMeta; url?: string }>("POST", path, {
      ...ref, mode, org, public: external, version: existing?.version, revision,
    });
    setPreview(undefined);
    setData({ ...data, links: [r.link, ...data.links.filter(x => x.id !== r.link.id)] });
    setUrl(r.url ?? "");
    if (existing) setMessage(t("已更新，原链接不变"));
  });
  const [message, setMessage] = useState("");
  const links = data?.links.filter(x => !target || (x.kind === target.kind && x.source === target.source)) ?? [];
  const audience = (pub: boolean, id?: string | null) => pub ? t("任何持有链接的人") : data?.orgs.find(x => x.id === id)?.name ?? t("仅组织成员");
  const activeMode = preview?.existing?.mode ?? mode;
  const isPublic = preview?.existing?.public ?? external;
  return <div className="link-panel">
    {error && <p className="error-text" role="alert">{error} <button className="btn sm" onClick={() => {
      setPreview(undefined); setError(""); setData(undefined); refresh(n => n + 1);
    }}>{t("刷新")}</button></p>}
    {!data && !error && <p role="status">{t("正在加载…")}</p>}
    {message && !preview && <p role="status">{message}</p>}
    {preview ? <>
      <div className="link-summary">{isPublic ? <Globe2 size={17}/> : <ShieldCheck size={17}/>}
        {label(activeMode)} · {audience(isPublic, preview.existing?.org ?? org)}</div>
      <p className="hint">{t("以下是已同步的正文。附件、图片、工具记录和动态查询结果不随链接分享。")}</p>
      {activeMode === "live" && <p className="hint">{t("今后保存的修改也会对读者可见。")}</p>}
      <div className="link-preview">
        <Document content={preview.content} />
        <details>
          <summary>{t("查看将分享的 Markdown 原文")}</summary>
          {preview.content.blocks.map((block, i) => <pre key={i}>{block.text}</pre>)}
        </details>
      </div>
      <div className="link-actions">
        <button className="btn" disabled={busy} onClick={() => { setPreview(undefined); setError(""); }}>{t("返回")}</button>
        <button className="btn primary" disabled={busy} onClick={publish}>{preview.existing ? t("发布新版本") : t("创建链接")}</button>
      </div>
    </> : <>
      {url && <div className="link-output">
        <input className="input" aria-label={t("分享地址")} readOnly value={url} onFocus={e => e.target.select()} />
        <button className="btn primary" onClick={() => void copy(url, nativeCopy)}>
          {result === "copied" ? <Check size={15}/> : <Copy size={15}/>}{result === "copied" ? t("已复制") : t("复制链接")}</button>
        {result === "failed" && <span role="alert">{t("复制失败，请手动复制")}</span>}
      </div>}
      {data && target && !url && (data.orgs.length || data.publicAllowed ? <>
        <div className="link-summary">{external ? <Globe2 size={17}/> : <Users size={17}/>}{t("谁可以查看")}</div>
        <select className="select" aria-label={t("谁可以查看")} value={external ? "public" : org} onChange={e => {
          const pub = e.target.value === "public";
          setExternal(pub);
          if (!pub) setOrg(e.target.value);
          setMode(target.kind === "chat" ? "fixed" : pub ? "publish" : "live");
        }}>
          {data.orgs.map(o => <option key={o.id} value={o.id}>{o.name} · {t("仅组织成员")}</option>)}
          {data.publicAllowed && <option value="public">{t("任何持有链接的人")}</option>}
        </select>
        {external && data.orgs.length > 0 && <label>{t("所属组织")}
          <select className="select" value={org} onChange={e => setOrg(e.target.value)}>
            {data.orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select></label>}
        <div className="link-modes">{(["live", "fixed", "publish"] as const).map(m => m === "live" && target.kind === "chat" ? null :
          <button key={m} aria-pressed={mode === m} onClick={() => setMode(m)}>
            <strong>{label(m)}</strong>{mode === m && <Check size={16}/>}
            <small>{m === "live" ? t("每次打开时读取最新笔记，删除原文后失效。") : m === "fixed"
              ? t("锁定当前版本，后续修改不会公开。") : t("手动发布后读者才看到新版本，地址不变。")}</small>
          </button>)}</div>
        {mode !== "live" && <p className="hint">{t("删除原文不会删除快照。要停止分享，请撤销链接。")}</p>}
        <button className="btn primary" disabled={busy} onClick={() => review(target)}>{t("预览分享内容")}</button>
      </> : <p className="hint">{t("当前部署未开放公开链接，请先加入组织。")}</p>)}
      {data && <div className="link-rows">
        {target && links.length > 0 && <h3>{t("已有链接")}</h3>}
        {!target && !links.length && <p>{t("还没有分享链接")}</p>}
        {links.map(x => <div key={x.id} className="link-row">
          <strong>{x.title}</strong>
          <small>{label(x.mode)} · {audience(x.public, x.org)} {x.mode === "publish" && "· v" + x.version} · {formatTime(x.updated)}</small>
          {x.inactive && <small>{t("链接已停用")}</small>}
          {revoke === x.id ? <div className="link-actions">
            <button className="btn sm" onClick={() => setRevoke("")}>{t("取消")}</button>
            <button className="btn sm danger" disabled={busy} onClick={() => act(async () => {
              await api("DELETE", "/links/" + x.id);
              setUrl(""); setRevoke(""); setMessage(t("链接已撤销"));
              setData({ ...data, links: data.links.filter(l => l.id !== x.id) });
            })}>{t("确认撤销")}</button>
          </div> : <div className="link-actions">
            {!x.inactive && <button className="btn sm" disabled={busy} onClick={() => act(async () => {
              const r = await api<{ url: string }>("POST", "/links/" + x.id + "/copy", {});
              setUrl(r.url); setMessage(""); await copy(r.url, nativeCopy);
            })}><Link2 size={14}/>{t("复制链接")}</button>}
            {!x.inactive && x.mode === "publish" && <button className="btn sm" disabled={busy} onClick={() => review(x, x)}><RefreshCw size={14}/>{t("更新快照")}</button>}
            <button className="btn sm danger" disabled={busy} onClick={() => setRevoke(x.id)}>{t("撤销链接")}</button>
          </div>}
        </div>)}
        {target && url && <button className="btn" onClick={() => setUrl("")}>{t("再建一个链接")}</button>}
      </div>}
    </>}
  </div>;
}

export function SharedReader({ signedIn, login }: { signedIn: boolean; login: ReactNode }) {
  const [view, setView] = useState<ShareView>();
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState("");
  const [key, setKey] = useState(location.hash.slice(1));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const change = () => { setView(undefined); setError(""); setDenied(false); setKey(location.hash.slice(1)); };
    const restore = (e: PageTransitionEvent) => { if (e.persisted) location.reload(); };
    window.addEventListener("hashchange", change);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("hashchange", change);
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    async function read() {
      const r = await fetch("/api/link/read", { method: "POST", credentials: "omit", signal: abort.signal,
        headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) });
      if (abort.signal.aborted) return;
      if (r.status === 401 && !signedIn) { setDenied(true); return; }
      if (!r.ok && r.status !== 401) throw new Error();
      const data = r.status === 401 ? await api<ShareView>("POST", "/links/read", { key }, { signal: abort.signal }) : await r.json() as ShareView;
      if (!abort.signal.aborted) { setView(data); setDenied(false); }
    }
    void read().catch(() => { if (!abort.signal.aborted) setError(t("无法查看。链接可能已撤销，或你没有访问权限。")); });
    return () => abort.abort();
  }, [key, signedIn]);
  if (denied && !signedIn) return login;
  return <main className="link-reader"><div>
    <header><strong>Ardelva</strong>{view && <span>{label(view.mode)} {view.mode === "publish" && "· v" + view.version}</span>}</header>
    {error ? <p role="alert">{error} <button className="btn sm" onClick={() => location.reload()}>{t("刷新")}</button></p> : !view ? <p role="status">{t("正在加载…")}</p> : <>
      <Document content={view.content}/>
      <footer><button className="btn" onClick={() => location.reload()}><RefreshCw size={15}/>{t("刷新")}</button>
        {signedIn && view.content.blocks[0]?.role !== "note" && <button className="btn primary" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            const r = await api<{ id: string }>("POST", "/links/continue", { key, version: view.version });
            location.assign("/c/" + r.id);
          } catch (e) { setError(errorText(e)); setBusy(false); }
        }}>{t("复制到我的对话并继续")}</button>}
      </footer>
    </>}
  </div></main>;
}
