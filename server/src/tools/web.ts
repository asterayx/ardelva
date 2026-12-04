// fetch_webpage：本机提取 / Jina Reader / Firecrawl v2 / Tavily Extract（对应 iOS WebExtractClient）
import { DelegateToClient, Schema, ToolError, argNumber, argString, truncate, type AgentToolDef } from "../tool";
import { withApiLabel } from "../apilog";
import type { ServiceConfig, UserConfig } from "../types";
import { applyHeaderLines, baseOf, describeFetchError, doFetch, fetchSignal, getSecret, htmlToText, pickService, sendJSON, servicesOf } from "./util";

export interface Page { title?: string; content: string; source: string }

export async function extractPage(url: URL, cfg: ServiceConfig | undefined, key: string, signal?: AbortSignal): Promise<Page> {
  switch (cfg?.kind) {
    case "jinaReader": return jina(url, cfg, key, signal);
    case "firecrawl": return firecrawl(url, cfg, key, signal);
    case "tavilyExtract": return tavily(url, cfg, key, signal);
    default: return localExtract(url, signal);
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
export async function localExtract(url: URL, signal?: AbortSignal): Promise<Page> {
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
  if (ctype.includes("pdf") || url.pathname.toLowerCase().endsWith(".pdf")) {
    // 服务端没有 PDF 解析，交给手机端按附件流程处理
    try { await resp.body?.cancel(); } catch { /* 忽略 */ }
    throw new DelegateToClient("PDF 需要在手机上解析");
  }
  let data: Uint8Array;
  try {
    data = new Uint8Array(await resp.arrayBuffer());
  } catch (e) {
    throw new ToolError(describeFetchError(e));
  }
  const html = decodeBody(data, ctype);
  if (html === null) throw new ToolError(`不是文本网页（${ctype}）`);
  if (!(ctype === "" || ctype.includes("html") || ctype.includes("xml"))) {
    return { content: html, source: "本机" };
  }
  return { title: htmlTitle(html), content: htmlToText(mainHTML(html)), source: "本机" };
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

export function webTool(config: UserConfig): AgentToolDef {
  const names = servicesOf(config, "extract").map((s) => s.name);
  const props: Record<string, unknown> = {
    url: Schema.string("完整的 http(s) 地址"),
    max_chars: Schema.number("最多返回多少字，默认 20000"),
  };
  if (names.length > 1) props.engine = Schema.enumString(names, "使用哪个提取服务，默认用当前选中的；某个服务失败时可以换一个再试");
  return {
    name: "fetch_webpage",
    description: "读取网页（或网上的 PDF）的正文，返回 Markdown/纯文本。适合阅读文章、文档、搜索结果链接。",
    schema: Schema.object(props, ["url"]),
    where: "server",
    untrusted: true,
    async run(args, ctx) {
      const s = argString(args, "url");
      let url: URL;
      try {
        url = new URL(s ?? "");
        if (!/^https?:$/.test(url.protocol)) throw new Error();
      } catch {
        throw new ToolError("需要有效的 http(s) url");
      }
      const cfg = pickService(config, "extract", argString(args, "engine"));
      const key = cfg ? await getSecret(ctx, `service.${cfg.id}`) : "";
      const page = await withApiLabel({ kind: "extract", service: cfg?.name ?? "本机提取" }, () => extractPage(url, cfg, key, ctx.signal));
      const limit = Math.trunc(argNumber(args, "max_chars") ?? 20000);
      let out = `来源：${url.toString()}（${page.source}）\n`;
      if (page.title) out += `标题：${page.title}\n`;
      return { text: out + "\n" + truncate(page.content, Math.max(1000, Math.min(limit, 100_000))) };
    },
  };
}
