import { memo, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import { QRCodeSVG } from "qrcode.react";
import { ArrowLeft, Check, Copy, ExternalLink, Globe2, RefreshCw, Share2, Upload } from "lucide-react";
import type { ShareContent, ShareCover } from "../../src/shareContent";
import {
  isSiteInternalHref,
  SITE_DEFS,
  type SiteDashboard,
  type SiteKind,
  type SitePageAdmin,
  type SitePublishItem,
  type SitePublicResponse,
  type SiteVisibility,
} from "../../src/siteContent";
import { api, APIError } from "../lib/api";
import { t } from "../lib/i18n";
import { renderOgCardPng } from "../lib/ogCard";
import { withoutTitle } from "../lib/sharedDocument";
import { useCopyFeedback } from "../lib/useCopyFeedback";
import { peekMermaidImageUrl, renderMermaidImageUrl } from "../markdown/mermaid";
import { errorText, formatTime, Modal, Toggle, useConfirm } from "./common";

const REMARK_PLUGINS = [remarkGfm, remarkCjkFriendly];

function getSiteVisitorId(): string | undefined {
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

const SiteMermaid = memo(function SiteMermaid({ code }: { code: string }) {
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

function useSiteMarkdownComponents(routePrefix: string, onNavigate: (href: string) => void): Components {
  return useMemo<Components>(() => ({
    a: ({ href, children }) => {
      if (isSiteInternalHref(href, routePrefix)) {
        return (
          <a
            href={href}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              onNavigate(href!);
            }}
          >
            {children}
          </a>
        );
      }
      return <span>{children}</span>;
    },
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
      if (lang === "mermaid" && code.trim()) return <SiteMermaid code={code} />;
      return <pre>{children}</pre>;
    },
    code: ({ children }) => <code className="md-inline-code">{children}</code>,
  }), [routePrefix, onNavigate]);
}

const SiteArticleBody = memo(function SiteArticleBody({
  content,
  routePrefix,
  onNavigate,
  showHeader = true,
}: {
  content: ShareContent;
  routePrefix: string;
  onNavigate: (href: string) => void;
  showHeader?: boolean;
}) {
  const components = useSiteMarkdownComponents(routePrefix, onNavigate);
  return (
    <article className="link-document">
      {showHeader && content.title && <h1>{content.title}</h1>}
      {showHeader && (
        <div className="link-byline">
          <span aria-hidden="true">{Array.from(content.author || t("匿名作者"))[0]}</span>
          <span>{t("作者")} · <b>{content.author || t("匿名作者")}</b></span>
        </div>
      )}
      {content.blocks.map(({ role, text }, index) => (
        <section key={index} className={"link-block " + role}>
          <div className="md">
            <ReactMarkdown remarkPlugins={REMARK_PLUGINS} skipHtml components={components}>
              {index === 0 && role === "note" ? withoutTitle(text, showHeader ? content.title : undefined) : text}
            </ReactMarkdown>
          </div>
        </section>
      ))}
    </article>
  );
});

function SocialReshareFooter({
  url,
  title,
  readers,
  visits,
}: {
  url: string;
  title: string;
  readers: number;
  visits: number;
}) {
  const [wechatQr, setWechatQr] = useState(false);
  const { result: copyState, copy } = useCopyFeedback();
  return (
    <>
      {wechatQr && (
        <Modal title={t("分享到微信朋友圈")} onClose={() => setWechatQr(false)} closeButton>
          <div className="link-wechat-qr">
            <QRCodeSVG value={url} size={200} marginSize={4} />
            <p className="hint">{t("打开微信「扫一扫」进入文章，再点击右上角「…」分享到朋友圈。")}</p>
            <button type="button" className="btn primary" onClick={() => void copy(url)}>
              {copyState === "copied" ? <Check size={15} /> : <Copy size={15} />}
              {copyState === "copied" ? t("已复制") : t("复制链接")}
            </button>
          </div>
        </Modal>
      )}
      <footer className="link-footer">
        <nav className="link-reshare" aria-label={t("转发到社媒")}>
          <span className="link-reshare-label">
            <Share2 size={14} aria-hidden="true" />
            {t("转发到")}
          </span>
          <a
            className="btn sm"
            href={`https://x.com/intent/tweet?url=${encodeURIComponent(url)}&text=${encodeURIComponent(title)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            X
          </a>
          <a
            className="btn sm"
            href={`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            LinkedIn
          </a>
          <a
            className="btn sm"
            href={`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(title)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Telegram
          </a>
          <button type="button" className="btn sm" onClick={() => setWechatQr(true)}>
            {t("微信朋友圈")}
          </button>
          <button type="button" className="btn sm" onClick={() => void copy(url)}>
            {copyState === "copied" ? <Check size={14} /> : <Copy size={14} />}
            {copyState === "copied" ? t("已复制") : t("复制链接")}
          </button>
          {typeof navigator.share === "function" && (
            <button
              type="button"
              className="btn sm"
              onClick={() => void navigator.share({ title, url }).catch(() => {})}
            >
              {t("系统分享")}
            </button>
          )}
        </nav>
        <div className="link-stats" aria-label={t("阅读统计")}>
          <span>{t("{n} 人阅读", { n: readers })}</span>
          <span aria-hidden="true">·</span>
          <span>{t("{n} 次访问", { n: visits })}</span>
        </div>
      </footer>
    </>
  );
}

function parseSiteLocation(kind: SiteKind): { handle: string; slug?: string } {
  const prefix = SITE_DEFS[kind].routePrefix;
  const rest = location.pathname.slice(prefix.length).replace(/^\/+/, "");
  const parts = rest.split("/").filter(Boolean);
  const handle = parts[0] ? decodeURIComponent(parts[0]) : "";
  const slug = parts[1] ? decodeURIComponent(parts[1]) : undefined;
  return { handle, slug };
}

/** 公开博客/文档站阅读器（无需登录）：/b/<handle> 与 /b/<handle>/<slug> */
export function SiteReader({ kind = "blog" }: { kind?: SiteKind }) {
  const def = SITE_DEFS[kind];
  const [loc, setLoc] = useState(() => parseSiteLocation(kind));
  const [data, setData] = useState<SitePublicResponse | null>(null);
  const [status, setStatus] = useState(0);
  const [size, setSize] = useState(17);
  const [outline, setOutline] = useState<string[]>([]);
  const progressRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const onPop = () => setLoc(parseSiteLocation(kind));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [kind]);

  const navigateSite = (href: string) => {
    if (href === location.pathname) return;
    history.pushState(null, "", href);
    setLoc(parseSiteLocation(kind));
    if (rootRef.current) rootRef.current.scrollTop = 0;
  };

  useEffect(() => {
    if (!loc.handle) {
      setStatus(404);
      setData(null);
      return;
    }
    const controller = new AbortController();
    setStatus(0);
    setData(null);
    if (progressRef.current) progressRef.current.style.transform = "scaleX(0)";
    const visitor = getSiteVisitorId();
    void fetch("/api/site/read", {
      method: "POST",
      credentials: "omit",
      signal: controller.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, handle: loc.handle, slug: loc.slug, ...(visitor ? { visitor } : {}) }),
    })
      .then(async (r) => {
        if (!r.ok) throw new APIError("", r.status);
        return r.json() as Promise<SitePublicResponse>;
      })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res.mode === "redirect") {
          history.replaceState(null, "", res.location);
          setLoc(parseSiteLocation(kind));
          return;
        }
        setData(res);
        setStatus(200);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        setStatus(e instanceof APIError ? e.status : 500);
      });
    return () => controller.abort();
  }, [kind, loc.handle, loc.slug]);

  useEffect(() => {
    if (!data || data.mode !== "article") {
      setOutline([]);
      return;
    }
    const heads = document.querySelectorAll(".link-block :is(h1,h2,h3)");
    setOutline(Array.from(heads, (h) => h.textContent ?? ""));
  }, [data]);

  useEffect(() => {
    if (!data || data.mode === "redirect") return;
    const prev = document.title;
    document.title = data.mode === "article"
      ? `${data.page.title} — ${data.site.title}`
      : `${data.site.title} — Ardelva`;
    return () => { document.title = prev; };
  }, [data]);

  return (
    <main
      ref={rootRef}
      className="link-reader"
      onScroll={(e) => {
        const el = e.currentTarget;
        const p = el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight);
        if (progressRef.current) progressRef.current.style.transform = `scaleX(${p})`;
      }}
    >
      <div>
        <div ref={progressRef} className="link-progress" style={{ transform: "scaleX(0)" }} />
        <header>
          {data && data.mode !== "redirect" && data.site.enabled ? (
            <a
              className="blog-brand"
              href={`${def.routePrefix}/${encodeURIComponent(data.site.handle)}`}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                navigateSite(`${def.routePrefix}/${encodeURIComponent(data.site.handle)}`);
              }}
            >
              <strong>{data.site.title}</strong>
            </a>
          ) : (
            <strong>{data && data.mode !== "redirect" ? data.site.title : "Ardelva"}</strong>
          )}
          <span>{t("个人博客")}</span>
        </header>

        {!status ? (
          <p role="status">{t("正在加载…")}</p>
        ) : !data || data.mode === "redirect" ? (
          <section className="link-gate" role="alert">
            <Globe2 size={32} />
            <h2>{t("页面不存在或未公开")}</h2>
            <button className="btn" onClick={() => location.reload()}>{t("刷新")}</button>
          </section>
        ) : data.mode === "home" ? (
          <>
            {data.site.description && <p className="blog-desc">{data.site.description}</p>}
            {data.home && (
              <section className="blog-home-intro">
                <SiteArticleBody
                  content={data.home.content}
                  routePrefix={def.routePrefix}
                  onNavigate={navigateSite}
                  showHeader={false}
                />
              </section>
            )}
            <section className="blog-post-list" aria-label={t("文章列表")}>
              <h2>{t("最新文章")}</h2>
              {!data.posts.length ? (
                <p className="hint">{t("暂时还没有公开发布的文章。")}</p>
              ) : (
                data.posts.map((post) => {
                  const href = `${def.routePrefix}/${encodeURIComponent(data.site.handle)}/${encodeURIComponent(post.slug)}`;
                  return (
                    <article key={post.slug} className="blog-post-card">
                      <h3>
                        <a
                          href={href}
                          onClick={(e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                            e.preventDefault();
                            navigateSite(href);
                          }}
                        >
                          {post.title}
                        </a>
                      </h3>
                      {post.excerpt && <p>{post.excerpt}</p>}
                      <div className="blog-post-meta">
                        <span>{post.date || formatTime(post.publishedAt || post.updated)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{t("{n} 人阅读", { n: post.readers })}</span>
                        <span aria-hidden="true">·</span>
                        <span>{t("{n} 次访问", { n: post.visits })}</span>
                      </div>
                    </article>
                  );
                })
              )}
            </section>
            <SocialReshareFooter
              url={data.site.homeUrl}
              title={data.site.title}
              readers={data.stats.readers}
              visits={data.stats.visits}
            />
          </>
        ) : (
          <>
            <nav className="link-tools">
              {data.site.enabled && (
                <a
                  className="btn sm"
                  href={`${def.routePrefix}/${encodeURIComponent(data.site.handle)}`}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    navigateSite(`${def.routePrefix}/${encodeURIComponent(data.site.handle)}`);
                  }}
                >
                  <ArrowLeft size={14} />
                  {t("全部文章")}
                </a>
              )}
              <small>
                {t("发布时间")} · {data.page.date || formatTime(data.page.publishedAt || data.page.updated)}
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
                  <option value="" disabled>{t("目录")}</option>
                  {outline.map((h, i) => <option key={i} value={i}>{h}</option>)}
                </select>
              )}
              <button className="btn sm" aria-label={t("缩小字号")} onClick={() => setSize(Math.max(14, size - 1))}>A−</button>
              <button className="btn sm" aria-label={t("放大字号")} onClick={() => setSize(Math.min(24, size + 1))}>A+</button>
            </nav>
            <div style={{ fontSize: size }}>
              <SiteArticleBody
                content={data.page.content}
                routePrefix={def.routePrefix}
                onNavigate={navigateSite}
              />
            </div>
            {(data.prev || data.next) && (
              <nav className="blog-pager" aria-label={t("文章导航")}>
                {data.prev && (
                  <a
                    className="btn sm"
                    href={data.prev.url}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                      e.preventDefault();
                      navigateSite(data.prev!.url);
                    }}
                  >
                    ← {data.prev.title}
                  </a>
                )}
                {data.next && (
                  <a
                    className="btn sm"
                    href={data.next.url}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                      e.preventDefault();
                      navigateSite(data.next!.url);
                    }}
                  >
                    {data.next.title} →
                  </a>
                )}
              </nav>
            )}
            <SocialReshareFooter
              url={data.page.url}
              title={data.page.title}
              readers={data.page.readers}
              visits={data.page.visits}
            />
          </>
        )}
      </div>
    </main>
  );
}

/** 作者管理面板：仅允许发布个人库 blog/ 目录（支持目录总开关、单篇权限覆盖、index.md 首页、手动快照发布）。 */
export function BlogPublishPanel({ kind = "blog", focusNoteId }: { kind?: SiteKind; focusNoteId?: string }) {
  const [data, setData] = useState<SiteDashboard>();
  const [handle, setHandle] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [qr, setQr] = useState(false);
  const [reload, setReload] = useState(0);
  const { copy, result } = useCopyFeedback();
  const { ask, node } = useConfirm();

  const applyDashboard = (d: SiteDashboard) => {
    setData(d);
    setHandle(d.site.handle);
    setTitle(d.site.title);
    setDescription(d.site.description);
  };

  useEffect(() => {
    let active = true;
    api<SiteDashboard>("GET", `/sites/${kind}`)
      .then((d) => { if (active) applyDashboard(d); })
      .catch((e) => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [kind, reload]);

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

  const renderCardForPage = async (page: SitePageAdmin) => {
    if (page.defaultCover.kind !== "auto") return undefined;
    const rendered = await renderOgCardPng({
      title: page.title,
      excerpt: page.excerpt,
      host: location.host,
      badge: page.isHome ? t("个人博客") : t("文章分享"),
    }).catch(() => null);
    return rendered?.base64;
  };

  const saveConfig = (overrides: { enabled?: boolean } = {}) =>
    act(async () => {
      const next = await api<SiteDashboard>("POST", `/sites/${kind}/config`, {
        enabled: overrides.enabled ?? data?.site.enabled ?? false,
        handle: handle.trim().toLowerCase(),
        title,
        description,
      });
      applyDashboard(next);
      setMessage(t("博客设置已保存"));
    });

  const publishPage = (page: SitePageAdmin) =>
    act(async () => {
      const ogCardPng = await renderCardForPage(page);
      const next = await api<SiteDashboard>("POST", `/sites/${kind}/pages/${encodeURIComponent(page.noteId)}/publish`, {
        sourceRev: page.sourceRev,
        ogCardPng,
      });
      applyDashboard(next);
      setMessage(t("已发布「{title}」", { title: page.title }));
    });

  const publishAll = () =>
    act(async () => {
      if (!data) return;
      const pending = data.pages.filter((p) => !p.missing && !p.draft && p.visibility !== "private" && p.hasChanges);
      const pages: SitePublishItem[] = [];
      for (const p of pending) {
        pages.push({ noteId: p.noteId, sourceRev: p.sourceRev, ogCardPng: await renderCardForPage(p) });
      }
      const next = await api<SiteDashboard & { publishedCount?: number }>("POST", `/sites/${kind}/publish-all`, { pages });
      applyDashboard(next);
      setMessage(next.publishedCount ? t("已发布 {n} 篇更新", { n: next.publishedCount }) : t("没有待发布的更新"));
    });

  const setVisibility = (page: SitePageAdmin, visibility: SiteVisibility) =>
    act(async () => {
      const next = await api<SiteDashboard>(
        "POST",
        `/sites/${kind}/pages/${encodeURIComponent(page.noteId)}/visibility`,
        { visibility },
      );
      applyDashboard(next);
    });

  const unpublishPage = (page: SitePageAdmin) =>
    act(async () => {
      const next = await api<SiteDashboard>("POST", `/sites/${kind}/pages/${encodeURIComponent(page.noteId)}/unpublish`, {});
      applyDashboard(next);
      setMessage(t("已下架「{title}」", { title: page.title }));
    });

  const unpublishAll = () =>
    act(async () => {
      if (!(await ask(t("全部下线"), {
        danger: true,
        body: t("将关闭博客目录并下架全部已发布文章，之后可重新发布。"),
      }))) return;
      const next = await api<SiteDashboard>("POST", `/sites/${kind}/unpublish-all`, {});
      applyDashboard(next);
      setMessage(t("博客已全部下线"));
    });

  const initFolder = () =>
    act(async () => {
      const next = await api<SiteDashboard>("POST", `/sites/${kind}/init-folder`, {});
      applyDashboard(next);
      setMessage(t("已创建 blog 目录与 index.md 首页"));
    });

  const pages = data?.pages
    ? (focusNoteId
      ? [...data.pages].sort((a, b) => (a.noteId === focusNoteId ? -1 : b.noteId === focusNoteId ? 1 : 0))
      : data.pages)
    : [];
  const pendingCount = pages.filter((p) => !p.missing && !p.draft && p.visibility !== "private" && p.hasChanges).length;

  return (
    <div className="link-panel blog-admin">
      {node}
      {error && (
        <p className="error-text" role="alert">
          {error}{" "}
          <button className="btn sm" onClick={() => { setError(""); setReload((n) => n + 1); }}>
            {t("刷新")}
          </button>
        </p>
      )}
      {!data && !error && <p role="status">{t("正在加载…")}</p>}
      {message && <p role="status">{message}</p>}
      {data && (
        <>
          <p className="hint">
            {t("仅个人库 blog/（或 博客/）目录下的 Markdown 可公开发布；blog/index.md 作为博客首页，修改需手动点击发布后才对公网生效。")}
          </p>
          {!data.site.publicAllowed && (
            <p className="error-text" role="alert">
              {t("当前部署或所属组织未开放公开分享，博客暂不可对外访问。")}
            </p>
          )}
          <div className="link-policy">
            <div className="blog-toggle-row">
              <div>
                <strong>{t("公开整个 blog 目录")}</strong>
                <small className="blog-sub">
                  {data.site.enabled
                    ? t("首页与默认文章已对外开放（设为「强制隐藏」的文章仍不可见）")
                    : t("首页已关闭（仅设为「强制公开」的单篇直链可访问）")}
                </small>
              </div>
              <Toggle
                checked={data.site.enabled}
                disabled={busy || (!data.site.enabled && !data.site.publicAllowed)}
                label={t("公开整个 blog 目录")}
                onChange={(checked) => void saveConfig({ enabled: checked })}
              />
            </div>

            <div className="blog-config-grid">
              <label>
                {t("博客短名（URL）")}
                <div className="blog-handle-field">
                  <span>{SITE_DEFS[kind].routePrefix}/</span>
                  <input
                    className="input"
                    aria-label={t("博客短名（URL）")}
                    value={handle}
                    maxLength={32}
                    onChange={(e) => setHandle(e.target.value)}
                  />
                </div>
              </label>
              <label>
                {t("博客名称")}
                <input
                  className="input"
                  aria-label={t("博客名称")}
                  value={title}
                  maxLength={80}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              <label>
                {t("博客简介")}
                <input
                  className="input"
                  aria-label={t("博客简介")}
                  value={description}
                  maxLength={240}
                  placeholder={t("展示在博客首页和社媒卡片摘要中")}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </label>
            </div>

            <div className="link-actions">
              <button className="btn primary sm" disabled={busy} onClick={() => void saveConfig()}>
                {t("保存设置")}
              </button>
              <button className="btn sm" onClick={() => void copy(data.site.siteUrl)}>
                {result === "copied" ? <Check size={14} /> : <Copy size={14} />}
                {result === "copied" ? t("已复制") : t("复制博客地址")}
              </button>
              {data.site.enabled && data.site.publicAllowed && (
                <a className="btn sm" href={data.site.siteUrl} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={14} />
                  {t("打开博客")}
                </a>
              )}
              <button className="btn sm" onClick={() => setQr((v) => !v)}>{t("二维码")}</button>
            </div>
            {qr && (
              <div className="link-qr">
                <QRCodeSVG value={data.site.siteUrl} size={180} marginSize={4} />
              </div>
            )}
          </div>

          {!data.site.hasFolder && pages.length === 0 ? (
            <div className="link-policy">
              <p>{t("个人库还没有 blog 目录。点击下方按钮自动创建 blog/index.md 作为博客首页。")}</p>
              <div className="link-actions">
                <button className="btn primary" disabled={busy} onClick={initFolder}>
                  {t("创建 blog 目录与 index.md 首页")}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="link-actions">
                <button
                  className="btn primary"
                  disabled={busy || !data.site.publicAllowed || pendingCount === 0}
                  onClick={publishAll}
                >
                  <Upload size={15} />
                  {pendingCount > 0 ? t("发布全部变更（{n}）", { n: pendingCount }) : t("全部已是最新")}
                </button>
                {!data.site.hasIndex && (
                  <button className="btn" disabled={busy} onClick={initFolder}>
                    {t("创建 index.md 首页")}
                  </button>
                )}
                {pages.some((p) => p.published) && (
                  <button className="btn danger" disabled={busy} onClick={unpublishAll}>
                    {t("全部下线")}
                  </button>
                )}
              </div>

              <div className="link-rows">
                <h3>{t("blog 目录文章")}</h3>
                {pages.map((p) => (
                  <div key={p.noteId} className={p.noteId === focusNoteId ? "link-row blog-row-focus" : "link-row"}>
                    <div className="blog-row-head">
                      <strong>{p.title}</strong>
                      {p.isHome && <span className="blog-badge">{t("目录首页")}</span>}
                      {p.draft && <span className="blog-badge">{t("草稿")}</span>}
                      {p.missing && <span className="blog-badge">{t("原笔记已移出")}</span>}
                      {p.effectivePublic && <span className="blog-badge on">{t("公开中")}</span>}
                      {p.published && p.hasChanges && !p.missing && <span className="blog-badge">{t("有未发布修改")}</span>}
                    </div>
                    <small>
                      {p.path} · {p.published ? `v${p.version}` : t("未发布")}
                      {p.published && ` · ${t("{n} 人阅读", { n: p.readers })} · ${t("{n} 次访问", { n: p.visits })}`}
                    </small>
                    <div className="link-actions">
                      <select
                        className="select blog-vis-select"
                        aria-label={t("文章权限：{title}", { title: p.title })}
                        disabled={busy}
                        value={p.visibility}
                        onChange={(e) => void setVisibility(p, e.target.value as SiteVisibility)}
                      >
                        <option value="inherit">{t("跟随目录")}</option>
                        <option value="public">{t("强制公开")}</option>
                        <option value="private">{t("强制隐藏")}</option>
                      </select>
                      {!p.missing && (
                        <button
                          className="btn sm primary"
                          disabled={busy || p.draft || !data.site.publicAllowed}
                          onClick={() => void publishPage(p)}
                        >
                          <RefreshCw size={14} />
                          {p.published ? t("发布更新") : t("发布")}
                        </button>
                      )}
                      {p.effectivePublic && (
                        <button className="btn sm" onClick={() => void copy(p.url)}>
                          <Copy size={14} />
                          {t("复制链接")}
                        </button>
                      )}
                      {p.published && (
                        <button className="btn sm danger" disabled={busy} onClick={() => void unpublishPage(p)}>
                          {t("下架")}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function BlogPublishDialog({ noteId, close }: { noteId?: string; close: () => void }) {
  return (
    <Modal title={t("个人博客发布")} onClose={close} closeButton>
      <BlogPublishPanel focusNoteId={noteId} />
    </Modal>
  );
}
