import { parallelResults } from "./parallel";
// fetch_webpage：本机提取 / Jina Reader / Firecrawl v2 / Tavily Extract（对应 iOS WebExtractClient）
import { Schema, ToolError, argString, type AgentToolDef, type ToolContext } from "../tool";
import { preparePages, readDocument, pageRangeParams, searchParams } from "./document";
import type { DocumentData } from "../attach/document";
import { pageParams } from "./pagination";
import { extOf, pdfText, processAttachment, type AttachmentDeps } from "../attach";
import type { Attachment } from "../protocol";
import { withApiLabel } from "../apilog";
import type { ServiceConfig, UserConfig } from "../types";
import { baseURL, htmlToMarkdown } from "./htmlmd";
import { MAX_ATTACHMENT_BYTES } from "../notes/paths";
import { fetchXPost, xStatusId } from "./xpost";
import { applyHeaderLines, baseOf, doFetch, readCapped, fetchSignal, getSecret, htmlToText, pickService, sendJSON, servicesOf } from "./util";

/// 抓取的网页或 PDF 的上限，和上传的附件同一个（50 MiB）
const MAX_PAGE_BYTES = MAX_ATTACHMENT_BYTES;

export interface Page { photos?: string[]; title?: string; content: string; source: string; document?: DocumentData; pdfBytes?: Uint8Array;
  /// 网址本身是一张图片
  image?: { data: Uint8Array; mime: string } }

type DocDeps = Pick<AttachmentDeps, "sandbox" | "recordSandbox" | "newId">;

export async function extractPage(url: URL, cfg: ServiceConfig | undefined, key: string, signal?: AbortSignal, docs?: DocDeps): Promise<Page> {
  // 网上的 PDF 一律在服务器上解析（和附件同一套：文字层 + 扫描页 OCR），不交给第三方服务
  if (url.pathname.toLowerCase().endsWith(".pdf")) return localExtract(url, signal, docs);
  // 图片也在服务器上下载，原样给模型看；地址像图片、其实是网页的（例如百科的图片说明页）照常交给提取服务
  if (cfg && cfg.kind !== "localExtract" && looksImage(url)) {
    const page = await localExtract(url, signal, docs).catch(() => null);
    if (page?.image) return page;
  }
  switch (cfg?.kind) {
    case "parallelExtract": {
      const [page] = await parallelResults(cfg, key, "web_fetch", { urls: [url.href], full_content: true }, signal);
      if (typeof page?.full_content !== "string" || !page.full_content.trim()) throw new ToolError("Parallel.ai 未返回网页全文");
      return { source: cfg.name, content: page.full_content, title: typeof page.title === "string" ? page.title : undefined };
    }
    case "jinaReader": return jina(url, cfg, key, signal);
    case "firecrawl": return firecrawl(url, cfg, key, signal);
    case "tavilyExtract": return tavily(url, cfg, key, signal);
    default: return localExtract(url, signal, docs);
  }
}

/// latin1 手工解码（运行环境的 TextDecoder 不一定支持 latin1）
function latin1(data: Uint8Array): string {
  let s = "";
  for (let i = 0; i < data.length; i += 8192) s += String.fromCharCode(...data.subarray(i, i + 8192));
  return s;
}

/// 按 utf-8 → Content-Type/meta 里的 charset → latin1 的顺序解码
function decodeBody(data: Uint8Array, ctype: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
  } catch { /* 不是 utf-8 */ }
  const head = latin1(data.subarray(0, 4096));
  const cs = /charset=["']?([\w-]+)/i.exec(ctype)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  if (cs) {
    try { return new TextDecoder(cs.toLowerCase()).decode(data); } catch { /* 运行环境不支持这个编码 */ }
  }
  // 含 NUL 字节基本是二进制
  if (data.subarray(0, 4096).includes(0)) return null;
  return latin1(data);
}

/// 下载网页去标签
export async function localExtract(url: URL, signal?: AbortSignal, docs?: DocDeps): Promise<Page> {
  const resp = await doFetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    redirect: "follow",
    signal: fetchSignal(signal, 30_000),
  });
  if (resp.status < 200 || resp.status >= 400) {
    await resp.body?.cancel().catch(() => undefined);
    throw new ToolError(`网页返回 HTTP ${resp.status}`);
  }
  const ctype = resp.headers.get("Content-Type") ?? "";
  const data = await readCapped(resp, MAX_PAGE_BYTES);
  if (isPDF(data)) return pdfPage(url, data, docs);
  const mime = imageMime(data, ctype);
  if (mime) return { content: "", source: "本机", image: { data, mime } };
  const html = decodeBody(data, ctype);
  if (html === null) throw new ToolError(`不是文本网页（${ctype}）`);
  // SVG 按源码返回：图里的文字、坐标都在里面
  if (ctype.includes("svg") || !(ctype === "" || ctype.includes("html") || ctype.includes("xml"))) {
    return { content: html, source: "本机" };
  }
  // 转成 Markdown：标题层级、列表、代码块、表格、图片（补成完整地址）都留着，翻译、总结时排版和插图才不会丢
  let page = url;
  try { if (resp.url) page = new URL(resp.url); } catch { /* 用请求的地址 */ }
  return { title: htmlTitle(html), content: htmlToMarkdown(mainHTML(html), baseURL(html, page)), source: "本机" };
}

const isPDF = (d: Uint8Array) => d.length > 4 && d[0] === 0x25 && d[1] === 0x50 && d[2] === 0x44 && d[3] === 0x46; // %PDF

/// 按文件头认图片，认不出来的（HEIC、AVIF 等）看 Content-Type；SVG 是文字，不算
function imageMime(d: Uint8Array, ctype: string): string | null {
  const at = (i: number, s: string) => [...s].every((c, j) => d[i + j] === c.charCodeAt(0));
  if (d[0] === 0x89 && at(1, "PNG")) return "image/png";
  if (d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff) return "image/jpeg";
  if (at(0, "GIF8")) return "image/gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  const t = ctype.split(";")[0].trim().toLowerCase();
  return t.startsWith("image/") && !t.includes("svg") ? t : null;
}

const IMAGE_FORMAT = /^(png|jpe?g|gif|webp|heic|heif|avif|bmp|tiff?)$/i;
/// 网址看起来是图片：扩展名，或 X 图片地址那样的 ?format=jpg
const looksImage = (url: URL) => IMAGE_FORMAT.test(extOf(url.pathname)) || IMAGE_FORMAT.test(url.searchParams.get("format") ?? "");

/// 图片存成这个对话的附件，随工具结果一起给模型看；过大或模型不认的格式先在沙盒里转成 JPEG
async function imageAttachment(url: URL, image: NonNullable<Page["image"]>, docs?: Partial<AttachmentDeps>): Promise<Attachment> {
  if (!docs?.put || !docs.sandbox || !docs.newId) throw new ToolError(`不是文本网页（${image.mime}）`);
  let name = url.pathname.split("/").pop() || "image";
  try { name = decodeURIComponent(name); } catch { /* 用原样的名字 */ }
  const ext = image.mime.slice(6).replace("jpeg", "jpg").replace(/[^a-z0-9]/g, "");
  if (!IMAGE_FORMAT.test(extOf(name))) name = `${name.slice(0, 100)}.${ext}`;
  try { return await processAttachment(image.data, name, image.mime, docs as AttachmentDeps); }
  catch (e) { throw new ToolError((e as Error).message); }
}

async function pdfPage(url: URL, data: Uint8Array, docs?: DocDeps): Promise<Page> {
  if (data.byteLength > MAX_PAGE_BYTES) throw new ToolError(`PDF 太大（${Math.round(data.byteLength / 1e6)} MB），超过 ${MAX_PAGE_BYTES / 1024 / 1024} MiB 上限`);
  const noBox: DocDeps = { sandbox: () => null, newId: () => crypto.randomUUID() };
  try {
    const doc = await pdfText(data, docs ?? noBox);
    const name = decodeURIComponent(url.pathname.split("/").pop() || "") || undefined;
    return { title: name, document: doc.document, pdfBytes: doc.document.pending.length && docs ? data : undefined, content: doc.text || "[PDF 里没有文字]", source: `本机解析 PDF · ${doc.pages} 页${doc.ocrPages ? ` · ${doc.ocrPages} 页 OCR` : ""}` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new ToolError(/password/i.test(msg) ? "PDF 有密码保护，无法读取" : `无法解析 PDF：${msg}`);
  }
}

/// 有 <article> 或 <main> 时只取这一部分，去掉导航栏、页脚
function mainHTML(html: string): string {
  for (const tag of ["article", "main"]) {
    const m = new RegExp(`<${tag}[\\s>][\\s\\S]*</${tag}>`, "i").exec(html);
    if (m && htmlToText(m[0]).length > 200) return m[0];
  }
  return html;
}

function htmlTitle(html: string): string | undefined {
  const m = /<title[^>]*>[\s\S]*?<\/title>/i.exec(html);
  if (!m) return undefined;
  const t = htmlToText(m[0]);
  return t || undefined;
}

function authHeaders(cfg: ServiceConfig, key: string, h: Headers) {
  if (key) h.set("Authorization", `Bearer ${key}`);
  applyHeaderLines(h, cfg.extraHeaders);
}

/// https://r.jina.ai/{url}
async function jina(url: URL, cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Page> {
  let u: URL;
  try {
    u = new URL(baseOf(cfg, "https://r.jina.ai") + "/" + url.toString());
  } catch {
    throw new ToolError("Jina 地址无效");
  }
  const h = new Headers({ Accept: "application/json", "X-Return-Format": "markdown" });
  authHeaders(cfg, key, h);
  const obj = await sendJSON(u, { headers: h, signal: fetchSignal(signal, 60_000) });
  const d = obj.data ?? {};
  if (typeof d.content !== "string") throw new ToolError(`无法解析响应：${JSON.stringify(obj).slice(0, 300)}`);
  return { title: typeof d.title === "string" ? d.title : undefined, content: d.content, source: cfg.name };
}

/// POST {base}/scrape  {url, formats:["markdown"], onlyMainContent:true}
async function firecrawl(url: URL, cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Page> {
  let u: URL;
  try {
    u = new URL(baseOf(cfg, "https://api.firecrawl.dev/v2") + "/scrape");
  } catch {
    throw new ToolError("Firecrawl 地址无效");
  }
  const h = new Headers({ "Content-Type": "application/json" });
  authHeaders(cfg, key, h);
  const obj = await sendJSON(u, {
    method: "POST", headers: h, signal: fetchSignal(signal, 90_000),
    body: JSON.stringify({ url: url.toString(), formats: ["markdown"], onlyMainContent: true }),
  });
  const d = obj.data ?? {};
  if (typeof d.markdown !== "string") throw new ToolError(`无法解析响应：${JSON.stringify(obj).slice(0, 300)}`);
  const title = d.metadata?.title;
  return { title: typeof title === "string" ? title : undefined, content: d.markdown, source: cfg.name };
}

/// POST https://api.tavily.com/extract  {urls:[url], format:"markdown"}
async function tavily(url: URL, cfg: ServiceConfig, key: string, signal?: AbortSignal): Promise<Page> {
  const h = new Headers({ "Content-Type": "application/json" });
  authHeaders(cfg, key, h);
  const obj = await sendJSON(baseOf(cfg, "https://api.tavily.com") + "/extract", {
    method: "POST", headers: h, signal: fetchSignal(signal, 60_000),
    body: JSON.stringify({ urls: [url.toString()], extract_depth: "basic", format: "markdown" }),
  });
  const r = Array.isArray(obj.results) ? obj.results[0] : undefined;
  if (r && typeof r.raw_content === "string") return { content: r.raw_content, source: cfg.name };
  const failed = Array.isArray(obj.failed_results) ? obj.failed_results[0]?.error : undefined;
  throw new ToolError(`Tavily 提取失败：${typeof failed === "string" ? failed : JSON.stringify(obj)}`);
}

/// 读过的网页 / PDF 在内存里留一会儿，往后翻页时不用重新下载和解析（按用户隔离；Durable Object 重启后清空）
const CACHE_TTL = 30 * 60_000;
const CACHE_MAX = 12;
const pageCache = new Map<string, { page: Page; at: number }>();

async function cachedPage(key: string, load: () => Promise<Page>): Promise<Page> {
  const now = Date.now();
  for (const [k, v] of pageCache) if (now - v.at > CACHE_TTL) pageCache.delete(k);
  const hit = pageCache.get(key);
  if (hit) return hit.page;
  const page = await load();
  pageCache.set(key, { page, at: now });
  // 有待识别页的 PDF 还会留原文件。按大小和数量同时淘汰，避免多个大文件占满 Worker。
  const size = (p: Page) => p.content.length * (p.document ? 4 : 2) + (p.pdfBytes?.byteLength ?? 0) + (p.image?.data.byteLength ?? 0);
  let bytes = 0;
  for (const v of pageCache.values()) bytes += size(v.page);
  for (const [k, v] of pageCache) {
    if (pageCache.size <= CACHE_MAX && bytes <= 32 * 1024 * 1024) break;
    bytes -= size(v.page);
    pageCache.delete(k);
  }
  return page;
}

export function webTool(config: UserConfig): AgentToolDef {
  const names = servicesOf(config, "extract").map((s) => s.name);
  const props: Record<string, unknown> = {
    url: Schema.string("完整的 http(s) 地址"),
    ...pageParams,
    ...pageRangeParams,
    ...searchParams,
  };
  if (names.length > 1) props.engine = Schema.enumString(names, "使用哪个提取服务，默认用当前选中的；某个服务失败时可以换一个再试");
  return {
    name: "fetch_webpage",
    timeoutMs: 120_000,
    description: "X/Twitter 图集请先仅调用一次本工具读取用户给的帖子原链接，要求所有页面时会自动附图，无需逐页搜索。读取网页或网上 PDF 的正文，返回 Markdown/纯文本（PDF 按页标出页码，扫描页自动 OCR）。网址是图片时直接把图片给你看（网页里的图片用 ![](…) 里的地址，几张图可以在同一步里一起读）；读过的图片会出现在代码沙箱的 input/ 里。可用 query 搜索关键词，用 pages 指定 PDF 页码。内容长时保持查询条件不变，按结果末尾给出的 offset 接着读，不要只凭开头下结论。",
    schema: Schema.object(props, ["url"]),
    where: "server",
    untrusted: true,
    async run(args, ctx: ToolContext) {
      const s = argString(args, "url");
      let url: URL;
      try {
        url = new URL(s ?? "");
        if (!/^https?:$/.test(url.protocol)) throw new Error();
      } catch {
        throw new ToolError("需要有效的 http(s) url");
      }
      const engine = argString(args, "engine");
      const page = await loadWebPage(url, config, ctx, engine);
      if (page.document && page.pdfBytes) {
        await preparePages(page.document, args, async () => page.pdfBytes!, ctx.docDeps?.());
        if (page.document.kind === "pdf" && !page.document.pending.length) page.pdfBytes = undefined;
      }
      if (page.image) {
        const a = await imageAttachment(url, page.image, ctx.docDeps?.());
        return { text: `来源：${url.toString()}\n图片「${a.filename}」（${a.mimeType}）已附在这条结果里，直接看图即可。`, attachments: [a] };
      }
      let out = `来源：${url.toString()}（${page.source}）\n`;
      if (page.title) out += `标题：${page.title}\n`;
      const text = readDocument(out, page.document ?? page.content, args);
      if (page.photos && ctx.docDeps && requestedGallery(url, ctx.userText ?? "")) return gallery(page.photos, ctx, text, url);
      return { text };
    },
  };
}

export function requestedGallery(url: URL, text: string): boolean {
  const id = xStatusId(url);
  if (!id || !/(?:所有|每[一]?|全部|逐|整套|全[部套]?)\s*(?:的)?(?:页面?|图[片集]?|张)|\b(?:all|every)\s+(?:the\s+)?(?:pages?|images?|photos?|slides?)\b/i.test(text)) return false;
  const candidates = text.match(/(?<![A-Za-z0-9._@/-])(?:https?:\/\/)?(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/[A-Za-z0-9_\/]+/gi) ?? [];
  return candidates.some(raw => {
    try { return xStatusId(new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)) === id; } catch { return false; }
  });
}

// Only the platform's photo identifiers are used. Never forward query data or follow redirects.
export function photoSource(raw: string): URL | null {
  const match = /^https:\/\/pbs\.twimg\.com\/media\/([a-zA-Z0-9_-]{1,64}\.(?:jpg|jpeg|png|webp))(?:\?[^#]*)?$/.exec(raw);
  return match ? new URL("https://pbs.twimg.com/media/" + match[1] + "?name=orig") : null;
}

async function gallery(photos: string[], ctx: ToolContext, text: string, post: URL) {
  const docs = ctx.docDeps?.();
  const attachments: Attachment[] = [];
  const missing: number[] = [];
  for (const [i, raw] of photos.entries()) {
    ctx.signal.throwIfAborted();
    ctx.reportStatus?.(`正在读取原图（${i + 1}/${photos.length}）…`);
    try {
      const url = photoSource(raw);
      if (!url) throw new Error();
      const res = await doFetch(url, { redirect: "manual", signal: fetchSignal(ctx.signal, 15_000) });
      if (!res.ok) throw new Error();
      const data = await readCapped(res, 8 * 1024 * 1024);
      const mime = imageMime(data, res.headers.get("Content-Type") ?? "");
      if (!mime || !/^image\/(jpeg|png|webp)$/.test(mime)) throw new Error();
      attachments.push(await imageAttachment(url, { data, mime }, docs));
    } catch {
      ctx.signal.throwIfAborted();
      missing.push(i + 1);
    }
  }
  if (!missing.length) {
    const id = xStatusId(post);
    const summary = `帖子 ${id} 的接口已返回全部 ${photos.length} 张照片，已按顺序附上。图内标注的总页数可能与实际附件数不同；处理本帖时请以附件为准，无需重复查询帖子或补写缺页。`;
    const account = (post.pathname.split("/")[1] || "i").toLowerCase();
    ctx.draft?.set(`gallery:${id}:${account}`, summary);
    return { attachments, text: text + "\n" + summary };
  }
  return { attachments, text: text + `\n已按原帖顺序附上 ${attachments.length}/${photos.length} 张图片。直接使用附件，无需再次获取。`
    + (missing.length ? `未能获取第 ${missing.join("、")} 张，请仅补充缺页。` : "") };
}

/// env 只用来读 X_POST_API；不传时 X 的帖子和别的网页一样抓
type PageContext = Pick<ToolContext, "userId" | "signal" | "secret" | "docDeps"> & {beforeSend?:()=>Promise<void>; env?: {X_POST_API?: string}};

// 网页导入和团队写作接口只返回文本，分页缓存和 PDF 原件留在服务端。
export async function readWebPage(url: URL, config: UserConfig, ctx: PageContext, engine?: string) {
  const { title, content, source, image } = await loadWebPage(url, config, ctx, engine);
  if (image) throw new ToolError(`不是文本网页（${image.mime}）`);
  return { title, content, source };
}

/// 默认未配置 Key 的 Jina Reader 触发 401/429 后冷却 10 分钟，期间自动降级到本机提取
const JINA_COOLDOWN_MS = 10 * 60_000;
let jinaCooldownUntil = 0;

export function resetJinaCooldown() {
  jinaCooldownUntil = 0;
}

export function clearPageCache() {
  pageCache.clear();
}

async function loadWebPage(url: URL, config: UserConfig, ctx: PageContext, engine?: string): Promise<Page> {
  const cfg = pickService(config, "extract", engine);
  return cachedPage(`${ctx.userId}|${cfg?.id ?? "local"}|${url}`, async () => {
    const readLocal = async () => {
      await ctx.beforeSend?.();
      return withApiLabel({ kind: "extract", service: "本机提取" }, () => localExtract(url, ctx.signal, ctx.docDeps?.()));
    };
    const read = async (s: ServiceConfig | undefined) => {
      const key = s ? await getSecret(ctx, `service.${s.id}`) : "";
      if (!engine && s?.kind === "jinaReader" && !key) {
        if (Date.now() < jinaCooldownUntil) return readLocal();
        await ctx.beforeSend?.();
        try {
          return await withApiLabel({ kind: "extract", service: s.name }, () => extractPage(url, s, key, ctx.signal, ctx.docDeps?.()));
        } catch (e) {
          if (!ctx.signal.aborted && /\bHTTP (?:401|429)\b/.test((e as Error)?.message ?? String(e))) {
            jinaCooldownUntil = Date.now() + JINA_COOLDOWN_MS;
            return readLocal();
          }
          throw e;
        }
      }
      await ctx.beforeSend?.();
      return withApiLabel({ kind: "extract", service: s?.name ?? "本机提取" }, () => extractPage(url, s, key, ctx.signal, ctx.docDeps?.()));
    };
    // X 的帖子和长文：部署配置了接口时先从接口取，取不到再照常抓网页
    const api = ctx.env?.X_POST_API;
    if (api && xStatusId(url)) {
      await ctx.beforeSend?.();
      const post = await withApiLabel({ kind: "extract", service: "X 帖子接口" }, () => fetchXPost(url, api, ctx.signal)).catch(() => null);
      if (post) return { ...post, source: api.replace(/^https?:\/\//i, "").replace(/\/.*$/, "") };
    }
    return read(cfg);
  });
}
