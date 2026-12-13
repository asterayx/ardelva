import { parallelResults } from "./parallel";
// fetch_webpage：本机提取 / Jina Reader / Firecrawl v2 / Tavily Extract（对应 iOS WebExtractClient）
import { Schema, ToolError, argNumber, argString, type AgentToolDef, type ToolContext } from "../tool";
import { MAX_ATTACHMENT_BYTES, pdfText, type AttachmentDeps } from "../attach";
import { withApiLabel } from "../apilog";
import type { ServiceConfig, UserConfig } from "../types";
import { applyHeaderLines, baseOf, doFetch, readCapped, fetchSignal, getSecret, htmlToText, pickService, sendJSON, servicesOf } from "./util";

export interface Page { title?: string; content: string; source: string }

type DocDeps = Pick<AttachmentDeps, "sandbox" | "recordSandbox" | "newId">;

export async function extractPage(url: URL, cfg: ServiceConfig | undefined, key: string, signal?: AbortSignal, docs?: DocDeps): Promise<Page> {
  // 网上的 PDF 一律在服务器上解析（和附件同一套：文字层 + 扫描页 OCR），不交给第三方服务
  if (url.pathname.toLowerCase().endsWith(".pdf")) return localExtract(url, signal, docs);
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
  if (resp.status < 200 || resp.status >= 400) throw new ToolError(`网页返回 HTTP ${resp.status}`);
  const ctype = resp.headers.get("Content-Type") ?? "";
  const data = await readCapped(resp, MAX_ATTACHMENT_BYTES);
  if (isPDF(data)) return pdfPage(url, data, docs);
  const html = decodeBody(data, ctype);
  if (html === null) throw new ToolError(`不是文本网页（${ctype}）`);
  if (!(ctype === "" || ctype.includes("html") || ctype.includes("xml"))) {
    return { content: html, source: "本机" };
  }
  return { title: htmlTitle(html), content: htmlToText(mainHTML(html)), source: "本机" };
}

const isPDF = (d: Uint8Array) => d.length > 4 && d[0] === 0x25 && d[1] === 0x50 && d[2] === 0x44 && d[3] === 0x46; // %PDF

async function pdfPage(url: URL, data: Uint8Array, docs?: DocDeps): Promise<Page> {
  if (data.byteLength > MAX_ATTACHMENT_BYTES) throw new ToolError(`PDF 太大（${Math.round(data.byteLength / 1e6)} MB），超过 ${MAX_ATTACHMENT_BYTES / 1e6} MB 上限`);
  const noBox: DocDeps = { sandbox: () => null, newId: () => crypto.randomUUID() };
  try {
    const doc = await pdfText(data, docs ?? noBox);
    const name = decodeURIComponent(url.pathname.split("/").pop() || "") || undefined;
    return { title: name, content: doc.text || "[PDF 里没有文字]", source: `本机解析 PDF · ${doc.pages} 页${doc.ocrPages ? ` · ${doc.ocrPages} 页 OCR` : ""}` };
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

/// 一次最多返回多少字（运行器对工具结果的总上限是 20000 字，留出标题行的位置）
export const PAGE_CHUNK = 18_000;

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
  while (pageCache.size > CACHE_MAX) pageCache.delete(pageCache.keys().next().value!);
  return page;
}

/// 从 offset 开始取一段；尽量在换行处断开。返回正文和结尾提示
export function pageSlice(content: string, offset: number, limit: number): string {
  const total = content.length;
  const start = Math.min(Math.max(0, Math.trunc(offset)), total);
  let end = Math.min(total, start + limit);
  if (end < total) {
    const nl = content.lastIndexOf("\n", end);
    if (nl > start + limit * 0.6) end = nl + 1;
  }
  const head = start > 0 || end < total ? `（全文 ${total} 字，这一段是第 ${start}–${end} 字）\n` : "";
  const tail = end < total ? `\n…[后面还有 ${total - end} 字没读，需要时用 offset=${end} 继续读]` : start > 0 ? "\n[已读到结尾]" : "";
  return head + "\n" + content.slice(start, end) + tail;
}

export function webTool(config: UserConfig): AgentToolDef {
  const names = servicesOf(config, "extract").map((s) => s.name);
  const props: Record<string, unknown> = {
    url: Schema.string("完整的 http(s) 地址"),
    offset: Schema.number("从全文的第几个字开始读，默认 0。内容较长时结果末尾会给出下一段的 offset"),
    max_chars: Schema.number(`这一段最多返回多少字，默认也是上限 ${PAGE_CHUNK}`),
  };
  if (names.length > 1) props.engine = Schema.enumString(names, "使用哪个提取服务，默认用当前选中的；某个服务失败时可以换一个再试");
  return {
    name: "fetch_webpage",
    description: "读取网页或网上 PDF 的正文，返回 Markdown/纯文本（PDF 按页标出页码，扫描页自动 OCR）。内容长时分段返回：要读完整原文，按结果末尾给出的 offset 接着读，不要只凭开头下结论。",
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
      const page = await readWebPage(url,config,ctx,engine);
      const limit = Math.max(1000, Math.min(Math.trunc(argNumber(args, "max_chars") ?? PAGE_CHUNK), PAGE_CHUNK));
      let out = `来源：${url.toString()}（${page.source}）\n`;
      if (page.title) out += `标题：${page.title}\n`;
      return { text: out + pageSlice(page.content, argNumber(args, "offset") ?? 0, limit) };
    },
  };
}

export async function readWebPage(url:URL, config:UserConfig, ctx:Pick<ToolContext,"userId"|"signal"|"secret"|"docDeps">, engine?:string):Promise<Page> {
  const cfg = pickService(config, "extract", engine);
  const backup = !engine && cfg?.kind === "parallelExtract" && !url.pathname.toLowerCase().endsWith(".pdf")
    ? servicesOf(config, "extract").find((s) => s.kind === "jinaReader" && s.managedBy?.id === cfg.managedBy?.id) : undefined;
  return cachedPage(`${ctx.userId}|${cfg?.id ?? "local"}|${backup?.id ?? ""}|${url}`, async () => {
    const read = async (s: ServiceConfig | undefined) => {
      const key = s ? await getSecret(ctx, `service.${s.id}`) : "";
      return withApiLabel({ kind: "extract", service: s?.name ?? "本机提取" }, () => extractPage(url, s, key, ctx.signal, ctx.docDeps?.()));
    };
    try { return await read(cfg); }
    catch (err) {
      if (!backup || ctx.signal?.aborted) throw err;
      return read(backup);
    }
  });
}
