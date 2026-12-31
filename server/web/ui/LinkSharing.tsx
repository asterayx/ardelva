import { CopyPreview, ReceiveApp } from "./AppSharing";
import { QRCodeSVG } from "qrcode.react";
import { withoutTitle } from "../lib/sharedDocument";
import { post } from "../embed/bridge";
import { canShellShare, shellShare } from "../lib/shell";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import { remarkCjkAutolink } from "../markdown/cjkAutolink";
import { Check, Copy, Globe2, Link2, RefreshCw, Share2, ShieldCheck, Users } from "lucide-react";
import type {
  ShareContent,
  ShareCover,
  ShareKind,
  ShareMeta,
  ShareMode,
  ShareOptions,
  ShareView,
} from "../../src/shareContent";
import { validRecipient } from "../../src/apps/recipient";
import { auth, api, apiResponse, APIError, saveBlob } from "../lib/api";
import { t } from "../lib/i18n";
import { useConfirm, Modal, errorText, formatTime } from "./common";
import { useCopyFeedback } from "../lib/useCopyFeedback";
import { renderOgCardPng, type RenderedOgCard } from "../lib/ogCard";
import { Link } from "wouter";
import { openTeamNote } from "../lib/teamEmbed";
import { peekMermaidImageUrl, renderMermaidImageUrl } from "../markdown/mermaid";

type Source = { kind: ShareKind; source: string; appVersion?:number };
type Preview = {
  files: { id: string; name: string }[];
  content: ShareContent;
  revision: string;
  excerpt?: string;
  coverOptions?: { id: string; name: string }[];
  defaultCover?: ShareCover;
};
const label = (mode: ShareMode) => ({ live: t("实时只读"), fixed: t("固定快照"), publish: t("可更新快照") })[mode];

const SharedMermaid = memo(function SharedMermaid({ code }: { code: string }) {
  const [src, setSrc] = useState<string | null>(() => peekMermaidImageUrl(code));
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const cached = peekMermaidImageUrl(code);
    if (cached) {
      setSrc(cached);
      setFailed(false);
      return;
    }
    let live = true;
    setSrc(null);
    setFailed(false);
    void renderMermaidImageUrl(code)
      .then((url) => { if (live) setSrc(url); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [code]);
  if (failed) return <pre><code className="md-inline-code">{code}</code></pre>;
  if (!src) return <div className="link-mermaid muted">{t("正在绘制图表…")}</div>;
  return <div className="link-mermaid"><img src={src} alt={t("Mermaid 图")} /></div>;
});

// ReactMarkdown 的 remarkPlugins 与 components 必须保持稳定引用：
// 若内联创建 components，每次父组件重渲染都会让 pre 换新函数身份，导致 SharedMermaid 反复卸载重挂、高度塌陷抖动。
const SHARED_REMARK_PLUGINS = [remarkGfm, remarkCjkAutolink, remarkCjkFriendly];
const SHARED_MD_COMPONENTS: Components = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => <span className="muted">〔{alt || t("图片")}〕</span>,
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  ),
  pre: ({ children }) => {
    const el = (Array.isArray(children) ? children[0] : children) as { props?: { className?: string; children?: unknown } };
    const lang = /language-([\w+#.-]+)/.exec(el?.props?.className ?? "")?.[1]?.toLowerCase() ?? "";
    const code = String(el?.props?.children ?? "").replace(/\n$/, "");
    if (lang === "mermaid" && code.trim()) return <SharedMermaid code={code} />;
    return <pre>{children}</pre>;
  },
  code: ({ children }) => <code className="md-inline-code">{children}</code>,
};

// 分享内容不能调用已登录账号的解析器、HTML 预览、笔记跳转或外部图片加载器；
// Mermaid 仅在 strict 模式下渲染为独立 SVG Data URL 放进 <img>（浏览器隔离沙盒，零脚本/零外网请求）。
export const Document = memo(function Document({ content }: { content: ShareContent }) {
  return (
    <article className="link-document">
      {content.title && <h1>{content.title}</h1>}
      <div className="link-byline">
        <span aria-hidden="true">{Array.from(content.author || t("匿名作者"))[0]}</span>
        <span>{t("作者")} · <b>{content.author || t("匿名作者")}</b></span>
      </div>
      {content.app && <CopyPreview copy={content.app}/> }
      {content.table && <SharedTable table={content.table} />}
      {content.blocks.map(({ role, text }, index) => (
        <section key={index} className={"link-block " + role}>
          {role !== "note" && <strong>{role === "user" ? t("提问") : t("助理")}</strong>}
          <div className="md">
            <ReactMarkdown
              remarkPlugins={SHARED_REMARK_PLUGINS}
              skipHtml
              components={SHARED_MD_COMPONENTS}
            >
              {index === 0 && role === "note" ? withoutTitle(text, content.title) : text}
            </ReactMarkdown>
          </div>
        </section>
      ))}
    </article>
  );
});

function SharedTable({ table }: { table: NonNullable<ShareContent["table"]> }) {
  const [limit, setLimit] = useState(100);
  return <>
    <p className="hint">{table.view} · {t("共 {n} 行", { n: table.rows.length })}</p>
    <div className="link-grid" tabIndex={0} role="region" aria-label={table.view}>
      <table>
        <thead><tr>{table.columns.map((name, i) => <th key={i} scope="col">{name}</th>)}</tr></thead>
        <tbody>{table.rows.slice(0, limit).map((row, i) => (
          <tr key={i}>{row.map((value, j) => <td key={j}>{value}</td>)}</tr>
        ))}</tbody>
      </table>
    </div>
    {limit < table.rows.length && <button className="btn sm" onClick={() => setLimit(limit + 100)}>{t("加载更多行")}</button>}
  </>;
}

export function ShareDialog({ target, close }: { target?: Source; close: () => void }) {
  return (
    <Modal title={target ? t("链接分享") : t("我的分享")} onClose={close}>
      <SharePanel target={target} />
    </Modal>
  );
}

type ExpiryPreset = "0" | "1" | "7" | "30" | "custom";
const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
const MINUTES = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0"));

function splitLocalExpiry(ts: number) {
  const d = new Date(ts || Date.now() + 86400000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    hour: pad(d.getHours()),
    minute: pad(d.getMinutes()),
  };
}

function parseLocalExpiry(dateStr: string, hourStr: string, minStr: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return 0;
  const y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
  const d = new Date(y, mo - 1, da, Number(hourStr), Number(minStr), 0, 0);
  if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da) return 0;
  return d.getTime();
}

function Policy({
  nativeCopy,
  expires,
  password,
  setExpires,
  setPassword,
  locked = false,
}: {
  nativeCopy?: (text: string) => void;
  expires: number;
  password?: string;
  setExpires: (n: number) => void;
  setPassword: (s: string | undefined) => void;
  locked?: boolean;
}) {
  const { copy, result } = useCopyFeedback();
  const [preset, setPreset] = useState<ExpiryPreset>(() => (expires ? "custom" : "0"));
  const initialParts = splitLocalExpiry(expires);
  const [dateStr, setDateStr] = useState(initialParts.date);
  const [hourStr, setHourStr] = useState(initialParts.hour);
  const [minStr, setMinStr] = useState(initialParts.minute);
  const pickPreset = (next: ExpiryPreset) => {
    setPreset(next);
    if (next === "0") {
      setExpires(0);
    } else if (next === "custom") {
      const parts = splitLocalExpiry(expires || Date.now() + 86400000);
      setDateStr(parts.date);
      setHourStr(parts.hour);
      setMinStr(parts.minute);
      setExpires(parseLocalExpiry(parts.date, parts.hour, parts.minute));
    } else {
      const days = Number(next);
      setExpires(Date.now() + days * 86400000);
    }
  };
  const updateCustom = (d: string, h: string, m: string) => {
    setDateStr(d);
    setHourStr(h);
    setMinStr(m);
    setExpires(parseLocalExpiry(d, h, m));
  };
  const customInvalid = preset === "custom" && !parseLocalExpiry(dateStr, hourStr, minStr);
  return (
    <div className="link-policy">
      <div className="field">
        <span>{t("有效期")}</span>
        <div className="link-actions" role="group" aria-label={t("有效期")}>
          {(["0", "1", "7", "30", "custom"] as const).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={preset === k}
              className={`btn sm${preset === k ? " primary" : ""}`}
              onClick={() => pickPreset(k)}
            >
              {k === "0" ? t("永久") : k === "custom" ? t("自定义") : t("{n} 天", { n: Number(k) })}
            </button>
          ))}
        </div>
        {preset !== "0" && preset !== "custom" && expires > 0 && (
          <small>{t("到期时间")} {formatTime(expires)}</small>
        )}
        {preset === "custom" && (
          <>
            <div className="link-expiry-custom">
              <input
                type="text"
                inputMode="numeric"
                className="input mono"
                aria-label={t("到期日期")}
                aria-invalid={customInvalid || undefined}
                placeholder="YYYY-MM-DD"
                maxLength={10}
                value={dateStr}
                onChange={(e) => updateCustom(e.target.value, hourStr, minStr)}
              />
              <select
                className="select"
                aria-label={t("小时")}
                value={hourStr}
                onChange={(e) => updateCustom(dateStr, e.target.value, minStr)}
              >
                {HOURS.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
              <span aria-hidden="true">:</span>
              <select
                className="select"
                aria-label={t("分钟")}
                value={minStr}
                onChange={(e) => updateCustom(dateStr, hourStr, e.target.value)}
              >
                {MINUTES.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
            {customInvalid && <small className="error-text" role="alert">{t("请按 YYYY-MM-DD 格式填写日期")}</small>}
          </>
        )}
      </div>
      <label>
        {t("访问密码")}
        <input
          type="text"
          autoComplete="off"
          className="input"
          value={password ?? ""}
          placeholder={locked && password === undefined ? t("留空保留原密码") : t("可选，8 至 128 位")}
          maxLength={128}
          onChange={(e) => setPassword(e.target.value || undefined)}
        />
      </label>
      <div className="link-actions">
        <button
          className="btn sm"
          onClick={() =>
            setPassword(
              Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, "0")).join(
                "",
              ),
            )
          }
        >
          {t("生成密码")}
        </button>
        {password && (
          <button className="btn sm" onClick={() => void copy(password, nativeCopy)}>
            {result === "copied" ? t("已复制") : t("复制密码")}
          </button>
        )}
        {(locked || password) && (
          <button className="btn sm" onClick={() => setPassword("")}>
            {t("取消密码")}
          </button>
        )}
        {password === "" && <small>{t("保存后无需密码")}</small>}
      </div>
    </div>
  );
}

export function SharePanel({ target, nativeCopy }: { target?: Source; nativeCopy?: (text: string) => void }) {
  const app=target?.kind==="app";
  const direct=app && auth.demoReader;
  const [recipient,setRecipient]=useState("");
  const localCopy=(source:string)=>direct && auth.localLibrary
    ?api("GET","/light-apps/export?id="+encodeURIComponent(source)):undefined;
  const [reviewed,setReviewed]=useState(false);
  const [data, setData] = useState<ShareOptions>();
  const [org, setOrg] = useState("");
  const [external, setExternal] = useState(false);
  const [mode, setMode] = useState<ShareMode>("fixed");
  const [preview, setPreview] = useState<Preview & { ref: Source; existing?: ShareMeta }>();
  const [files, setFiles] = useState<string[]>([]);
  const [cover, setCover] = useState<ShareCover>({ kind: "auto" });
  const [coverUrl, setCoverUrl] = useState("");
  const [ogCard, setOgCard] = useState<RenderedOgCard | null>(null);
  const [policy, setPolicy] = useState<ShareMeta>();
  const [password, setPassword] = useState<string>();
  const [expires, setExpires] = useState(0);
  const [filter, setFilter] = useState("");
  const [qr, setQr] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { ask, node } = useConfirm();
  const [selected, choose] = useState<string[]>([]);
  const [revoke, setRevoke] = useState("");
  const { result, copy } = useCopyFeedback();
  const [reload, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    api<ShareOptions>("GET", "/links")
      .then((options) => {
        if (!active) return;
        setData(options);
        setOrg(options.orgs[0]?.id ?? "");
        setExternal(!app && !options.orgs.length);
        setMode(app || target?.kind === "chat" ? "fixed" : options.orgs.length ? "live" : "publish");
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [reload, target?.kind, target?.source]);

  useEffect(() => {
    if (!preview || preview.content.app) {
      setOgCard(null);
      return;
    }
    let alive = true;
    const badge = preview.content.table ? t("表格分享") : preview.ref.kind === "chat" ? t("对话分享") : t("文章分享");
    void renderOgCardPng({
      title: preview.content.title,
      excerpt: preview.excerpt,
      author: preview.content.author,
      host: location.host,
      badge,
    }).then((rendered) => {
      if (alive) setOgCard(rendered);
    }).catch(() => {
      if (alive) setOgCard(null);
    });
    return () => { alive = false; };
  }, [preview]);

  const act = async (job: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await job();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const review = (ref: Source, existing?: ShareMeta) =>
    act(async () => {
      const body = { kind: ref.kind, source: ref.source, appVersion:ref.appVersion };
      setReviewed(false);
      const p = await api<Preview>("POST", "/links/preview", {...body,localCopy:await localCopy(ref.source)});
      setFiles([]);
      const initialCover = p.defaultCover ?? { kind: "auto" };
      setCover(initialCover);
      setCoverUrl(initialCover.kind === "url" ? initialCover.url : "");
      setQr(false);
      setUrl("");
      setRevoke("");
      setPreview({ ...p, ref: body, existing });
    });
  const publish = () =>
    act(async () => {
      if (!preview || !data) return;
      const { existing, revision, ref } = preview;
      const path = existing ? "/links/" + existing.id + "/publish" : "/links";
      const chosenCover: ShareCover = cover.kind === "url" ? { kind: "url", url: coverUrl.trim() } : cover;
      const r = await api<{ link: ShareMeta; url?: string }>("POST", path, {
        ...ref,
        mode,
        org,
        files,
        cover: app ? undefined : chosenCover,
        ogCardPng: !app && chosenCover.kind === "auto" ? ogCard?.base64 : undefined,
        password,
        expires,
        public: external,
        reviewed:app?reviewed:undefined,
        recipient:direct?recipient:undefined,localCopy:await localCopy(ref.source),
        version: existing?.version,
        revision,
      });
      setPreview(undefined);
      setPassword(undefined);
      setExpires(0);
      setData({ ...data, links: [r.link, ...data.links.filter((x) => x.id !== r.link.id)] });
      setUrl(r.url ?? "");
      if (existing) setMessage(t("已更新，原链接不变"));
    });
  const [message, setMessage] = useState("");
  const links =
    data?.links.filter((x) =>
      !target
        ? x.title.toLowerCase().includes(filter.toLowerCase())
        : x.kind === target.kind && x.source === target.source,
    ) ?? [];
  const audience = (pub: boolean, id?: string | null) =>
    pub ? t("任何持有链接的人") : (data?.orgs.find((x) => x.id === id)?.name ?? t("仅组织成员"));
  const activeMode = preview?.existing?.mode ?? mode;
  const isPublic = preview?.existing?.public ?? external;
  return (
    <div className="link-panel">
      {node}
      {error && (
        <p className="error-text" role="alert">
          {error}{" "}
          <button
            className="btn sm"
            onClick={() => {
              setPreview(undefined);
              setPolicy(undefined);
              setError("");
              setData(undefined);
              refresh((n) => n + 1);
            }}
          >
            {t("刷新")}
          </button>
        </p>
      )}
      {!data && !error && <p role="status">{t("正在加载…")}</p>}
      {message && !preview && <p role="status">{message}</p>}
      {policy ? (
        <>
          <strong>{policy.title}</strong>
          <Policy {...{ nativeCopy, expires, setExpires, password, setPassword }} locked={!!policy.locked} />
          <div className="link-actions">
            <button
              className="btn"
              onClick={() => {
                setPolicy(undefined);
                setPassword(undefined);
                setExpires(0);
              }}
            >
              {t("取消")}
            </button>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  const { link } = await api<{ link: ShareMeta }>("POST", "/links/" + policy.id + "/policy", {
                    password,
                    expires,
                    policyRev: policy.policyRev,
                  });
                  setData((d) => d && { ...d, links: d.links.map((l) => (l.id === link.id ? link : l)) });
                  setPassword(undefined);
                  setExpires(0);
                  setPolicy(undefined);
                  setMessage(t("已更新，原链接不变"));
                })
              }
            >
              {t("保存")}
            </button>
          </div>
        </>
      ) : preview ? (
        <>
          <div className="link-summary">
            {isPublic ? <Globe2 size={17} /> : <ShieldCheck size={17} />}
            {label(activeMode)} · {direct?t("仅指定接收者")+" · "+recipient:audience(isPublic, preview.existing?.org ?? org)}
          </div>
          <p className="hint">{preview.content.app ? t("不包含原表、默认值、原对话、手帐或运行记录。请检查下方文字中是否仍有客户资料或凭证。") : preview.content.table
            ? t("仅分享已保存视图的可见列和筛选结果。临时搜索和勾选不限制分享范围。")
            : t("以下是已同步的正文。仅分享勾选的附件，工具记录和查询结果不随链接分享。")}</p>
          {activeMode === "live" && <p className="hint">{t("今后保存的修改也会对读者可见。")}</p>}
          <div className="link-preview">
            <Document content={preview.content} />
            {!preview.content.app && !preview.content.table && <details>
              <summary>{t("查看将分享的 Markdown 原文")}</summary>
              {preview.content.blocks.map((block, i) => (
                <pre key={i}>{block.text}</pre>
              ))}
            </details>}
          </div>
          {isPublic && !preview.content.app && (
            <fieldset className="link-policy link-og-panel">
              <legend>{t("社媒分享卡片")}</legend>
              <label>
                {t("封面图片")}
                <select
                  className="select"
                  aria-label={t("封面图片")}
                  value={cover.kind === "file" ? `file:${cover.fileId}` : cover.kind}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === "auto") setCover({ kind: "auto" });
                    else if (v === "url") setCover({ kind: "url", url: coverUrl });
                    else if (v.startsWith("file:")) {
                      const fileId = v.slice(5);
                      const found = preview.coverOptions?.find((x) => x.id === fileId);
                      setCover({ kind: "file", fileId, name: found?.name });
                    }
                  }}
                >
                  <option value="auto">{t("自动生成标题卡片（PNG）")}</option>
                  {(preview.coverOptions ?? []).map((img) => (
                    <option key={img.id} value={`file:${img.id}`}>
                      {t("Markdown 图片：{name}", { name: img.name })}
                    </option>
                  ))}
                  <option value="url">{t("手动填写封面链接（HTTPS）")}</option>
                </select>
              </label>
              {cover.kind === "url" && (
                <input
                  type="url"
                  className="input"
                  aria-label={t("封面图片链接")}
                  placeholder="https://example.com/cover.png"
                  value={coverUrl}
                  onChange={(e) => setCoverUrl(e.target.value)}
                />
              )}
              {cover.kind === "auto" && ogCard && (
                <img className="link-og-preview" src={ogCard.dataUrl} alt={t("社媒卡片预览")} />
              )}
              <small>
                {t("分享到 X、LinkedIn、Telegram、微信等平台时展示标题、摘要与封面图；也可在 Markdown 开头属性写 cover: 图片.png 或 ![[图片.png|cover]] 指定。")}
              </small>
            </fieldset>
          )}
          {!!preview.files.length && (
            <fieldset className="link-policy">
              <legend>{t("授权下载附件")}</legend>
              <small>{t("最多 12 个，共 12 MB。每次发布需重新勾选。")}</small>
              {preview.files.map((f) => (
                <label key={f.id}>
                  <input
                    type="checkbox"
                    checked={files.includes(f.id)}
                    onChange={(e) =>
                      setFiles(e.target.checked ? [...files, f.id] : files.filter((id) => id !== f.id))
                    }
                  />{" "}
                  {f.name}
                </label>
              ))}
            </fieldset>
          )}
          {preview.content.app && <small>{t("请检查名称、参数名和说明中是否仍含表名、默认值或私人资料。")}</small>}
          {preview.content.app && <label><input type="checkbox" checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/> {direct?t("我已核对副本内容和接收码"):t("我已核对副本内容，可以分享给所选组织的成员")}</label>}
          {!preview.existing && <Policy {...{ nativeCopy, expires, setExpires, password, setPassword }} />}
          <div className="link-actions">
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                setPreview(undefined);
                setError("");
              }}
            >
              {t("返回")}
            </button>
            <button className="btn primary" disabled={busy || (app && !reviewed)} onClick={publish}>
              {preview.existing ? t("发布新版本") : t("创建链接")}
            </button>
          </div>
        </>
      ) : (
        <>
          {url && (
            <div className="link-output">
              <input
                className="input"
                aria-label={t("分享地址")}
                readOnly
                value={url}
                onFocus={(e) => e.target.select()}
              />
              <button className="btn primary" onClick={() => void copy(url, nativeCopy)}>
                {result === "copied" ? <Check size={15} /> : <Copy size={15} />}
                {result === "copied" ? t("已复制") : t("复制链接")}
              </button>
              <button className="btn" onClick={() => setQr(!qr)}>
                {t("二维码")}
              </button>
              {(!!nativeCopy || canShellShare() || typeof navigator.share === "function") && (
                <button
                  className="btn"
                  onClick={() =>
                    nativeCopy
                      ? post("shareURL", { url })
                      : canShellShare()
                        ? void shellShare({ url }).catch(() => {})
                        : void navigator.share({ url }).catch(() => {})
                  }
                >
                  {t("系统分享")}
                </button>
              )}
              {qr && (
                <div className="link-qr">
                  <QRCodeSVG value={url} size={180} marginSize={4} />
                </div>
              )}
              {result === "failed" && <span role="alert">{t("复制失败，请手动复制")}</span>}
            </div>
          )}
          {data &&
            target &&
            !url &&
            (direct || data.orgs.length || (!app && data.publicAllowed) ? (
              <>
                <div className="link-summary">
                  {external ? <Globe2 size={17} /> : <Users size={17} />}
                  {t("谁可以查看")}
                </div>
                {direct?<label className="field">{t("同事的轻应用接收码")}
                  <input className="input" value={recipient} onChange={e=>setRecipient(e.target.value.trim().toLowerCase())}/>
                  <small>{t("请同事从「我的应用」复制接收码。只有该账号登录后才能打开链接。")}</small>
                </label>:<select
                  className="select"
                  aria-label={t("谁可以查看")}
                  value={external ? "public" : org}
                  onChange={(e) => {
                    const pub = e.target.value === "public";
                    setExternal(pub);
                    if (!pub) setOrg(e.target.value);
                    setMode(app || target.kind === "chat" ? "fixed" : pub ? "publish" : "live");
                  }}
                >
                  {data.orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} · {t("仅组织成员")}
                    </option>
                  ))}
                  {!app && data.publicAllowed && <option value="public">{t("任何持有链接的人")}</option>}
                </select>}
                {external && data.orgs.length > 0 && (
                  <label>
                    {t("所属组织")}
                    <select className="select" value={org} onChange={(e) => setOrg(e.target.value)}>
                      {data.orgs.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="link-modes">
                  {(["live", "fixed", "publish"] as const).map((m) =>
                    (app && m!=="fixed") || (m === "live" && target.kind === "chat") ? null : (
                      <button key={m} aria-pressed={mode === m} onClick={() => setMode(m)}>
                        <strong>{label(m)}</strong>
                        {mode === m && <Check size={16} />}
                        <small>
                          {m === "live"
                            ? target.kind === "table" ? t("视图的行、筛选和可见列会随修改更新。删除视图或表格后链接失效。") : t("每次打开时读取最新笔记，删除原文后失效。")
                            : m === "fixed"
                              ? t("锁定当前版本，后续修改不会公开。")
                              : t("手动发布后读者才看到新版本，地址不变。")}
                        </small>
                      </button>
                    ),
                  )}
                </div>
                {mode !== "live" && <p className="hint">{t("删除原文不会删除快照。要停止分享，请撤销链接。")}</p>}
                <button className="btn primary" disabled={busy || (direct && !validRecipient(recipient))} onClick={() => review(target)}>
                  {t("预览分享内容")}
                </button>
              </>
            ) : (
              <p className="hint">{app?t("轻应用仅限组织内分享，请先加入组织。"):t("当前部署未开放公开链接，请先加入组织。")}</p>
            ))}
          {data && (
            <div className="link-rows">
              {target && links.length > 0 && <h3>{t("已有链接")}</h3>}
              {!target && data.links.length > 0 && (
                <input
                  className="input"
                  type="search"
                  placeholder={t("搜索分享标题")}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              )}
              {!target && !!selected.length && (
                <button
                  className="btn danger"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      const rows = data.links.filter((l) => selected.includes(l.id));
                      if (
                        !(await ask(t("撤销所选链接"), {
                          danger: true,
                          body: rows.map((x) => x.title).join("、"),
                        }))
                      )
                        return;
                      setUrl("");
                      for (const row of rows) {
                        await api("DELETE", "/links/" + row.id);
                        setData((d) => d && { ...d, links: d.links.filter((l) => l.id !== row.id) });
                        choose((c) => c.filter((id) => id !== row.id));
                      }
                      setMessage(t("链接已撤销"));
                    })
                  }
                >
                  {t("撤销所选链接")} ({selected.length})
                </button>
              )}
              {!target && !data.links.length && <p>{t("还没有分享链接。打开笔记、对话或表格，在「更多」菜单中选择「链接分享」。")}</p>}
              {links.map((x) => (
                <div key={x.id} className="link-row">
                  <strong>
                    {!target && (
                      <input
                        type="checkbox"
                        aria-label={x.title}
                        disabled={busy}
                        checked={selected.includes(x.id)}
                        onChange={(e) =>
                          choose(e.target.checked ? [...selected, x.id] : selected.filter((id) => id !== x.id))
                        }
                      />
                    )}{" "}
                    {x.title}
                  </strong>
                  <small>
                    {label(x.mode)} · {x.recipient?t("仅指定接收者")+" · "+x.recipient:x.participants?t("仅参会人"):audience(x.public, x.org)} {x.mode === "publish" && "· v" + x.version} ·{" "}
                    {formatTime(x.updated)}
                  </small>
                  <small>
                    {x.locked ? "🔒 " : ""}
                    {x.expires
                      ? x.expires <= Date.now()
                        ? t("链接已过期")
                        : t("到期时间") + " " + formatTime(x.expires)
                      : t("永久")}{" "}
                    · {t("{n} 人阅读", { n: x.readers ?? 0 })} · {t("读取 {n} 次", { n: x.visits })}{" "}
                    {x.lastVisit > 0 && " · " + t("最近访问") + " " + formatTime(x.lastVisit)}
                  </small>
                  {x.inactive && <small>{t("链接已停用")}</small>}
                  {revoke === x.id ? (
                    <div className="link-actions">
                      <button className="btn sm" onClick={() => setRevoke("")}>
                        {t("取消")}
                      </button>
                      <button
                        className="btn sm danger"
                        disabled={busy}
                        onClick={() =>
                          act(async () => {
                            await api("DELETE", "/links/" + x.id);
                            choose((c) => c.filter((id) => id !== x.id));
                            setUrl("");
                            setRevoke("");
                            setMessage(t("链接已撤销"));
                            setData({ ...data, links: data.links.filter((l) => l.id !== x.id) });
                          })
                        }
                      >
                        {t("确认撤销")}
                      </button>
                    </div>
                  ) : (
                    <div className="link-actions">
                      {!x.inactive && (
                        <button
                          className="btn sm"
                          disabled={busy}
                          onClick={() =>
                            act(async () => {
                              const r = await api<{ url: string }>("POST", "/links/" + x.id + "/copy", {});
                              setUrl(r.url);
                              setMessage("");
                              await copy(r.url, nativeCopy);
                            })
                          }
                        >
                          <Link2 size={14} />
                          {t("复制链接")}
                        </button>
                      )}
                      {!x.inactive && !target && (
                        <button
                          className="btn sm"
                          disabled={busy}
                          onClick={() =>
                            act(async () => {
                              if (
                                !(await ask(t("更换地址"), {
                                  danger: true,
                                  body: t("旧地址将立即失效，访问设置和内容保持不变。"),
                                }))
                              )
                                return;
                              const r = await api<{ url: string; link: ShareMeta }>(
                                "POST",
                                "/links/" + x.id + "/rotate",
                                { policyRev: x.policyRev },
                              );
                              setData({ ...data, links: data.links.map((l) => (l.id === x.id ? r.link : l)) });
                              setUrl(r.url);
                            })
                          }
                        >
                          {t("更换地址")}
                        </button>
                      )}
                      {!x.inactive && x.mode === "publish" && (
                        <button className="btn sm" disabled={busy} onClick={() => review(x, x)}>
                          <RefreshCw size={14} />
                          {t("更新快照")}
                        </button>
                      )}
                      {!x.inactive && (
                        <button
                          className="btn sm"
                          onClick={() => {
                            setPolicy(x);
                            setPassword(undefined);
                            setExpires(x.expires);
                          }}
                        >
                          {t("访问设置")}
                        </button>
                      )}
                      <button className="btn sm danger" disabled={busy} onClick={() => setRevoke(x.id)}>
                        {t("撤销链接")}
                      </button>
                    </div>
                  )}
                </div>
              ))}
              {target && url && (
                <button className="btn" onClick={() => setUrl("")}>
                  {t("再建一个链接")}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** 在应用里打开分享（团队会话里的通话纪要）：不离开这一页，通话不断 */
export function SharedDialog({ token, onClose }: { token: string; onClose: () => void }) {
  return (
    <Modal title={t("通话纪要")} onClose={onClose} closeButton>
      <ReadLink token={token} signedIn login={null} onClose={onClose} />
    </Modal>
  );
}

function readLocationShareKey(): string {
  const path = location.pathname;
  if (path.startsWith("/l/") && path.length > 3) {
    try { return decodeURIComponent(path.slice(3)); } catch { return path.slice(3); }
  }
  return location.hash.slice(1);
}

function getAnonymousVisitorId(): string | undefined {
  try {
    const key = "ardelva.linkVisitor";
    let id = localStorage.getItem(key);
    if (!id) {
      id = typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
      localStorage.setItem(key, id);
    }
    return id;
  } catch {
    return undefined;
  }
}

export function SharedReader({ signedIn, login }: { signedIn: boolean; login: ReactNode }) {
  const [key, change] = useState(readLocationShareKey);
  useEffect(() => {
    const update = () => change(readLocationShareKey());
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) location.reload();
    };
    window.addEventListener("hashchange", update);
    window.addEventListener("popstate", update);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("hashchange", update);
      window.removeEventListener("popstate", update);
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  return <ReadLink key={key} token={key} signedIn={signedIn} login={login} />;
}

/// onClose：在弹窗里打开，刷新时只重新读取，不重新载入整页
function ReadLink({ token, signedIn, login, onClose }: { token: string; signedIn: boolean; login: ReactNode; onClose?: () => void }) {
  const [denied, setDenied] = useState(false);
  const [view, setView] = useState<ShareView>();
  const [fileError, setFileError] = useState("");
  const [status, setStatus] = useState(0);
  const [password, setPassword] = useState("");
  const [attempt, submit] = useState({ password: "" });
  const [busy, setBusy] = useState(false);
  const progressRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(17);
  const [outline, setOutline] = useState<string[]>([]);
  const [picture, setPicture] = useState("");
  const [wechatQr, setWechatQr] = useState(false);
  const { result: shareCopyResult, copy: copyShare } = useCopyFeedback();
  useEffect(
    () => () => {
      if (picture) URL.revokeObjectURL(picture);
    },
    [picture],
  );
  const request = async (options: object, signal?: AbortSignal) => {
    const visitor = getAnonymousVisitorId();
    const body = { key: token, ...(visitor ? { visitor } : {}), ...options };
    const r = await fetch("/api/link/read", {
      method: "POST",
      credentials: "omit",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.status === 401 && signedIn) return apiResponse("POST", "/links/read", body, { signal });
    if (!r.ok) throw new APIError("", r.status, undefined, (await r.json().catch(() => ({})) as { code?: string }).code);
    return r;
  };
  useEffect(() => {
    const controller = new AbortController();
    setView(undefined);
    setStatus(0);
    if (progressRef.current) progressRef.current.style.transform = "scaleX(0)";
    void request(attempt, controller.signal)
      .then((r) => r.json())
      .then((data) => {
        if (controller.signal.aborted) return;
        setView(data);
        setStatus(200);
        setPassword("");
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setDenied(e.code === "participants");
        setStatus(e.status || 500);
      });
    return () => controller.abort();
  }, [token, signedIn, attempt]);
  useEffect(() => {
    if (!view) return;
    const heads = document.querySelectorAll(".link-block :is(h1,h2,h3)");
    setOutline(Array.from(heads, (h) => h.textContent ?? ""));
  }, [view]);
  useEffect(() => {
    if (onClose || !view) return;
    const prev = document.title;
    document.title = view.content.title ? `${view.content.title} — Ardelva` : "Ardelva";
    return () => { document.title = prev; };
  }, [onClose, view]);
  const act = async (fn: () => Promise<void>, file = false) => {
    setBusy(true);
    setFileError("");
    try {
      await fn();
    } catch (e) {
      if (file && (!(e instanceof APIError) || ![401,403,404,410].includes(e.status))) {
        setFileError(errorText(e));
        return;
      }
      setStatus(e instanceof APIError ? e.status : 500);
      setView(undefined);
    } finally {
      setBusy(false);
    }
  };
  if (status === 401 && !signedIn) return login;
  const locked = [403, 423, 429].includes(status);
  const reload = () => (onClose ? submit({ password: "" }) : location.reload());
  const Root = onClose ? "div" : "main";
  const canonicalShareUrl = token ? `${location.origin}/l/${token}` : location.href;
  const shareTitle = view?.content.title || "Ardelva";
  return (
    <Root
      className={onClose ? "link-reader in-dialog" : "link-reader"}
      onScroll={(e) => {
        const el = e.currentTarget;
        const p = el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight);
        if (progressRef.current) progressRef.current.style.transform = `scaleX(${p})`;
      }}
    >
      <div>
        <div ref={progressRef} className="link-progress" style={{ transform: "scaleX(0)" }} />
        {!onClose && <header>
          <strong>Ardelva</strong>
          {view && (
            <span>
              {label(view.mode)} {view.mode === "publish" && "· v" + view.version}
            </span>
          )}
        </header>}
        {locked ? (
          <form
            className="link-gate"
            onSubmit={(e) => {
              e.preventDefault();
              submit({ password });
            }}
          >
            <ShieldCheck size={32} />
            <h2>{t("访问密码")}</h2>
            <input
              type="password"
              autoFocus
              required
              maxLength={128}
              aria-label={t("访问密码")}
              className="input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {status !== 423 && (
              <p role="alert">{status === 429 ? t("尝试次数过多，请稍后再试") : t("请输入正确的访问密码")}</p>
            )}
            <button className="btn primary">{t("查看内容")}</button>
          </form>
        ) : !status ? (
          <p role="status">{t("正在加载…")}</p>
        ) : !view ? (
          <section className="link-gate" role="alert">
            <Link2 />
            <h2>{denied ? t("只有参会人能查看这份纪要") : status === 410 ? t("链接已过期") : t("无法查看。链接可能已撤销，或你没有访问权限。")}</h2>
            {!denied && <button className="btn" onClick={reload}>
              {t("刷新")}
            </button>}
          </section>
        ) : (
          <>
            <nav className="link-tools">
              <small>
                {t("发布时间")} · {formatTime(view.updated)}
              </small>
              {!!outline.length && (
                <select
                  className="select"
                  value=""
                  aria-label={t("目录")}
                  onChange={(e) => {
                    document
                      .querySelectorAll(".link-block :is(h1,h2,h3)")
                      [Number(e.target.value)]?.scrollIntoView({ block: "start" });
                  }}
                >
                  <option value="" disabled>
                    {t("目录")}
                  </option>
                  {outline.map((h, i) => (
                    <option key={i} value={i}>
                      {h}
                    </option>
                  ))}
                </select>
              )}
              <button
                className="btn sm"
                aria-label={t("缩小字号")}
                onClick={() => setSize(Math.max(14, size - 1))}
              >
                A−
              </button>
              <button
                className="btn sm"
                aria-label={t("放大字号")}
                onClick={() => setSize(Math.min(24, size + 1))}
              >
                A+
              </button>
            </nav>
            <div style={{ fontSize: size }}>
              <Document content={view.content} />
            </div>
            {signedIn && view.content.app && <ReceiveApp copy={view.content.app} token={token} ticket={view.ticket} version={view.version}/>}
            {!!view.files?.length && (
              <section className="link-files">
                <h3>{t("附件")}</h3>
                {fileError && <p role="alert" className="error-text">{fileError}</p>}
                {view.files.map((f) => {
                  const type = /\.(png|jpeg|jpg|gif|webp)$/i.exec(f.name)?.[1]?.toLowerCase();
                  const load = (preview: boolean) =>
                    act(async () => {
                      const r = await request({ ticket: view.ticket, file: f.id, version: view.version });
                      const blob = await r.blob();
                      if (preview && type)
                        setPicture(
                          URL.createObjectURL(
                            blob.slice(0, blob.size, "image/" + (type === "jpg" ? "jpeg" : type)),
                          ),
                        );
                      else saveBlob(blob, f.name);
                    }, true);
                  return (
                    <div key={f.id} className="link-actions">
                      <span>{f.name}</span>
                      {type && (
                        <button className="btn sm" disabled={busy} onClick={() => load(true)}>
                          {t("预览")}
                        </button>
                      )}
                      <button className="btn sm" disabled={busy} onClick={() => load(false)}>
                        {t("下载")}
                      </button>
                    </div>
                  );
                })}
              </section>
            )}
            {picture && (
              <Modal title={t("图片")} onClose={() => setPicture("")}>
                <img style={{ width: "100%" }} src={picture} alt="" />
              </Modal>
            )}
            {wechatQr && (
              <Modal title={t("分享到微信朋友圈")} onClose={() => setWechatQr(false)} closeButton>
                <div className="link-wechat-qr">
                  <QRCodeSVG value={canonicalShareUrl} size={200} marginSize={4} />
                  <p className="hint">{t("打开微信「扫一扫」进入文章，再点击右上角「…」分享到朋友圈。")}</p>
                  <button type="button" className="btn primary" onClick={() => void copyShare(canonicalShareUrl)}>
                    {shareCopyResult === "copied" ? <Check size={15} /> : <Copy size={15} />}
                    {shareCopyResult === "copied" ? t("已复制") : t("复制链接")}
                  </button>
                </div>
              </Modal>
            )}
            <footer className="link-footer">
              <div className="link-actions">
                {view.mode !== "fixed" && <button className="btn" onClick={reload}>
                  <RefreshCw size={15} />
                  {t("刷新")}
                </button>}
                {view.own && (
                  <Link className="btn primary" href={"/notes/" + view.own}
                    onClick={(e) => { if (openTeamNote("/notes/" + view.own)) e.preventDefault(); onClose?.(); }}>
                    {t("打开原笔记")}
                  </Link>
                )}
                {signedIn && !view.content.app && !view.content.table && view.content.blocks[0]?.role !== "note" && (
                  <button
                    className="btn primary"
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        const r = await api<{ id: string }>("POST", "/links/continue", {
                          key: token,
                          ticket: view.ticket,
                          version: view.version,
                        });
                        location.assign("/c/" + r.id);
                      })
                    }
                  >
                    {t("复制到我的对话并继续")}
                  </button>
                )}
              </div>
              {!onClose && view.public && (
                <nav className="link-reshare" aria-label={t("转发到社媒")}>
                  <span className="link-reshare-label">
                    <Share2 size={14} aria-hidden="true" />
                    {t("转发到")}
                  </span>
                  <a
                    className="btn sm"
                    href={`https://x.com/intent/tweet?url=${encodeURIComponent(canonicalShareUrl)}&text=${encodeURIComponent(shareTitle)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    X
                  </a>
                  <a
                    className="btn sm"
                    href={`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(canonicalShareUrl)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    LinkedIn
                  </a>
                  <a
                    className="btn sm"
                    href={`https://t.me/share/url?url=${encodeURIComponent(canonicalShareUrl)}&text=${encodeURIComponent(shareTitle)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Telegram
                  </a>
                  <button type="button" className="btn sm" onClick={() => setWechatQr(true)}>
                    {t("微信朋友圈")}
                  </button>
                  <button type="button" className="btn sm" onClick={() => void copyShare(canonicalShareUrl)}>
                    {shareCopyResult === "copied" ? <Check size={14} /> : <Copy size={14} />}
                    {shareCopyResult === "copied" ? t("已复制") : t("复制链接")}
                  </button>
                  {typeof navigator.share === "function" && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => void navigator.share({ title: shareTitle, url: canonicalShareUrl }).catch(() => {})}
                    >
                      {t("系统分享")}
                    </button>
                  )}
                </nav>
              )}
              {typeof view.visits === "number" && (
                <div className="link-stats" aria-label={t("阅读统计")}>
                  <span>{t("{n} 人阅读", { n: view.readers ?? 0 })}</span>
                  <span aria-hidden="true">·</span>
                  <span>{t("{n} 次访问", { n: view.visits })}</span>
                </div>
              )}
            </footer>
          </>
        )}
      </div>
    </Root>
  );
}
