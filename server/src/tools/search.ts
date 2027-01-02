import { parallelResults } from "./parallel";
// search_web：Parallel / Keenable / Tavily / Brave / Serper / Exa / SearXNG（对应 iOS WebSearchClient）
import { Schema, ToolError, argNumber, argString, type AgentToolDef } from "../tool";
import { hasDefaultSearch, usesDefaultSearch } from "../defaults";
import { withApiLabel } from "../apilog";
import type { ServiceConfig, ServiceKind, UserConfig } from "../types";
import { applyHeaderLines, baseOf, fetchSignal, getSecret, htmlToText, pickService, sendJSON, servicesOf } from "./util";

export interface SearchHit { title: string; url: string; snippet: string }
export interface SearchResponse { answer?: string; hits: SearchHit[] }

/// Markdown 链接 [标题](URL)：标题里的方括号、URL 里的括号和空格转义，避免链接断开
export function mdLink(title: string, url: string): string {
  const t = (title.trim() || url).replace(/\s+/g, " ").replace(/([\[\]\\])/g, "\\$1");
  const u = url.trim().replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
  return `[${t}](${u})`;
}

/// 整理成适合模型阅读的文本：每条结果是 Markdown 链接，模型引用时可以直接照抄
export function formatSearch(r: SearchResponse): string {
  let s = "";
  if (r.answer) s += `答案摘要：${r.answer}\n\n`;
  if (r.hits.length === 0) return s + "没有搜索结果。";
  r.hits.forEach((h, i) => { s += `${i + 1}. ${mdLink(h.title, h.url)}\n${h.snippet}\n\n`; });
  return s.trim();
}

export async function webSearch(cfg: ServiceConfig, key: string, query: string, count = 6, signal?: AbortSignal): Promise<SearchResponse> {
  const n = Math.max(1, Math.min(Math.trunc(count) || 6, 10));
  if (cfg.kind === "parallelSearch") {
    const pages = await parallelResults(cfg, key, "web_search", { objective: query, search_queries: [query] }, signal);
    return { hits: pages.slice(0, n).map((p) => ({
      title: String(p.title ?? ""), url: String(p.url ?? ""),
      snippet: Array.isArray(p.excerpts) ? p.excerpts.join("\n").slice(0, 1600) : "",
    })) };
  }
  // Workers 的 fetch 默认不带 User-Agent，前面有 Cloudflare 防火墙的服务可能直接 403
  const headers = new Headers({ "User-Agent": "Ardelva-Search/1.0", Accept: "application/json" });
  let url: string;
  let init: RequestInit = { method: "GET", headers };
  const post = (body: unknown) => {
    headers.set("Content-Type", "application/json");
    init = { method: "POST", headers, body: JSON.stringify(body) };
  };

  // 官方接口地址固定；baseURL 填了 http(s) 地址时当作代理/自建地址使用（iOS 端忽略）
  switch (cfg.kind) {
    case "keenable": {
      const base = baseOf(cfg, "https://api.keenable.ai").replace(/\/v1$/i, "");
      url = base + (key ? "/v1/search" : "/v1/search/public");
      post({ query, max_results: n, snippet_max_length: 800 });
      if (key) headers.set("X-API-Key", key);
      else headers.set("X-Keenable-Title", "Ardelva");
      break;
    }
    case "tavily":
      url = baseOf(cfg, "https://api.tavily.com") + "/search";
      post({ query, max_results: n, include_answer: true });
      headers.set("Authorization", `Bearer ${key}`);
      break;
    case "brave": {
      const u = new URL(baseOf(cfg, "https://api.search.brave.com") + "/res/v1/web/search");
      u.searchParams.set("q", query);
      u.searchParams.set("count", String(n));
      url = u.toString();
      headers.set("Accept", "application/json");
      headers.set("X-Subscription-Token", key);
      break;
    }
    case "serper":
      url = baseOf(cfg, "https://google.serper.dev") + "/search";
      post({ q: query, num: n });
      headers.set("X-API-KEY", key);
      break;
    case "exa":
      url = baseOf(cfg, "https://api.exa.ai") + "/search";
      post({ query, numResults: n, contents: { text: { maxCharacters: 800 } } });
      headers.set("x-api-key", key);
      break;
    case "searxng": {
      let base = (cfg.baseURL || "").trim().replace(/\/+$/, "");
      if (base.endsWith("/search")) base = base.slice(0, -7);
      let u: URL;
      try {
        u = new URL(base + "/search");
        if (!/^https?:$/.test(u.protocol) || !u.hostname) throw new Error();
      } catch {
        throw new ToolError(`无效的地址：${cfg.baseURL}`);
      }
      u.searchParams.set("q", query);
      u.searchParams.set("format", "json");
      url = u.toString();
      if (key) headers.set("Authorization", `Bearer ${key}`);
      break;
    }
    default:
      throw new ToolError(`「${cfg.name}」不是搜索服务`);
  }
  applyHeaderLines(headers, cfg.extraHeaders);
  init.signal = fetchSignal(signal, 30_000);
  const obj = await sendJSON(url, init);
  return parseSearch(cfg.kind, obj, n);
}

export function parseSearch(kind: ServiceKind, obj: Record<string, any>, limit: number): SearchResponse {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const hits = (arr: unknown, snippet: string, title = "title", url = "url"): SearchHit[] =>
    (Array.isArray(arr) ? arr : []).filter((x) => x && typeof x === "object").slice(0, limit).map((x: any) => ({
      title: str(x[title]), url: str(x[url]), snippet: htmlToText(str(x[snippet])),
    }));
  switch (kind) {
    case "keenable":
      return { hits: hits(obj.results, "snippet") };
    case "tavily":
      return { answer: str(obj.answer) || undefined, hits: hits(obj.results, "content") };
    case "brave":
      return { hits: hits(obj.web?.results, "description") };
    case "serper": {
      const box = obj.answerBox;
      const answer = str(box?.answer) || str(box?.snippet) || undefined;
      return { answer, hits: hits(obj.organic, "snippet", "title", "link") };
    }
    case "exa":
      return { hits: hits(obj.results, "text") };
    case "searxng":
      return { answer: Array.isArray(obj.answers) ? str(obj.answers[0]) || undefined : undefined, hits: hits(obj.results, "content") };
    default:
      return { hits: [] };
  }
}

export function searchTool(config: UserConfig): AgentToolDef {
  const services = usesDefaultSearch(config) ? [] : servicesOf(config, "search");
  const automatic = !services[0]?.serverDefault && !services.some(s => s.id === config.activeServiceIDs?.search)
    && ["exa","parallelSearch"].includes(services[0]?.kind);
  const primary = automatic && services.find(s => s.kind === "parallelSearch");
  const engines = services.map((s) => s.name);
  const props: Record<string, unknown> = {
    query: Schema.string("搜索关键词"),
    count: Schema.number("返回结果数，1–10，默认 6"),
  };
  if (engines.length > 1) props.engine = Schema.enumString(engines, "使用哪个搜索服务，默认用当前选中的");
  return {
    name: "search_web",
    timeoutMs: 120_000,
    description: "搜索互联网，返回标题、链接和摘要。需要最新信息、新闻、价格、事实核查时使用；需要细节时再用 fetch_webpage 打开结果链接。",
    schema: Schema.object(props, ["query"]),
    where: "server",
    untrusted: true,
    async run(args, ctx) {
      const q = argString(args, "query");
      if (!q) throw new ToolError("query 为空");
      const engine = argString(args, "engine");
      const cfg = !services.length ? undefined : primary && (!engine || !engines.includes(engine)) ? primary : pickService(config, "search", engine);
      if (!cfg && hasDefaultSearch(config)) throw new ToolError("默认搜索暂时不可用，请稍后重试。");
      if (!cfg) throw new ToolError("还没有配置搜索服务。请直接告诉用户到 设置 > 网页搜索 中添加（如 Tavily、Brave），不要用 fetch_webpage 去抓取搜索引擎页面来替代搜索。");
      const run = async (service: ServiceConfig) => {
        ctx.signal?.throwIfAborted();
        const key = await getSecret(ctx, "service."+service.id);
        return withApiLabel({kind:"search",service:service.name}, () =>
          webSearch(service,key,q,argNumber(args,"count") ?? 6,ctx.signal));
      };
      return {text: "["+cfg.name+"] "+formatSearch(await run(cfg))};
    },
  };
}

/// 服务器提供的 Exa 搜索（env.DEFAULT_EXA_API_KEY）：账号没有配置搜索服务时代替免 Key 的 Exa MCP
/// （Cloudflare Workers 匿名访问 mcp.exa.ai 会被对方防火墙 403）
export function defaultExaSearchTool(key: string): AgentToolDef {
  const cfg = { id: "default-exa", kind: "exa", name: "Exa 搜索" } as ServiceConfig;
  return {
    name: "search_web",
    timeoutMs: 120_000,
    description: "搜索互联网，返回标题、链接和摘要。需要最新信息、新闻、价格、事实核查时使用；需要细节时再用 fetch_webpage 打开结果链接。",
    schema: Schema.object({ query: Schema.string("搜索关键词"), count: Schema.number("返回结果数，1–10，默认 6") }, ["query"]),
    where: "server",
    untrusted: true,
    async run(args, ctx) {
      const q = argString(args, "query");
      if (!q) throw new ToolError("query 为空");
      const res = await withApiLabel({ kind: "search", service: cfg.name }, () => webSearch(cfg, key, q, argNumber(args, "count") ?? 6, ctx.signal));
      return { text: `[${cfg.name}] ${formatSearch(res)}` };
    },
  };
}
