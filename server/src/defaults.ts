// 新账号的默认配置。模型服务的地址由部署决定（DEFAULT_LLM_BASE_URL）：云端版指向我们的模型服务，
// 私有化部署不设置时新账号不带模型服务商，由用户自己在设置里添加（数据不会默认发到域外）。
// 字段与 iOS 编码结果相同，手机第一次登录时按内容去重，不会重复添加。
import { emptyConfig, serviceCategory, type MCPServer, type Provider, type ServiceConfig, type ServiceKind, type UserConfig } from "./protocol";

const id = () => crypto.randomUUID().toUpperCase();

const service = (name: string, kind: ServiceKind, p: Partial<ServiceConfig> = {}): ServiceConfig =>
  ({ id: id(), name, kind, baseURL: "", model: "", language: "", extraHeaders: "", ...p });

// MARK: 预置的免费搜索 MCP

/// Exa、Parallel 的托管 MCP 不填 Key 也能用（有免费额度限制）。账号没有配置搜索服务时，助理用它们搜索。
/// id 固定（与 iOS MCPServer.defaultSearch 一致），每个账号都有、不能删除、地址和名称不能改，只能填 Key（访问令牌）、开关。
/// Exa 只开放 web_search_exa（读网页用我们自己的 fetch_webpage）；Parallel 的工具在客户端按名称过滤，只留搜索。
export const DEFAULT_SEARCH_MCP: readonly MCPServer[] = [
  { id: "5EA4C400-0000-4000-8000-0000000000A2", name: "Parallel 搜索（免费）", url: "https://search.parallel.ai/mcp",
    headers: "", enabled: true, requiresApproval: false, defaultSearch: true },
  { id: "5EA4C400-0000-4000-8000-0000000000A1", name: "Exa 搜索（免费）", url: "https://mcp.exa.ai/mcp?tools=web_search_exa",
    headers: "", enabled: true, requiresApproval: false, defaultSearch: true },
];

/// 私有化部署可以用 DEFAULT_SEARCH_MCP=off 关掉（搜索内容会发给 Exa / Parallel）
export function defaultSearchMCPEnabled(env: { DEFAULT_SEARCH_MCP?: string }): boolean {
  return !/^(off|false|0|no|disabled?)$/i.test((env.DEFAULT_SEARCH_MCP ?? "").trim());
}

const defaultSearchIDs = new Set(DEFAULT_SEARCH_MCP.map((s) => s.id));
export const isDefaultSearchMCP = (s: MCPServer) => s.defaultSearch === true || defaultSearchIDs.has(s.id.toUpperCase());

/// 未配置搜索服务，或明确选回免费搜索时使用预置 MCP
export const usesDefaultSearch = (c: UserConfig) =>
  (!(c.services ?? []).some((s) => serviceCategory[s.kind] === "search") ||
    (c.activeServiceIDs?.search === DEFAULT_SEARCH_MCP[0].id && c.mcpServers?.some(isDefaultSearchMCP))) && !(c.settings?.disabledBuiltins ?? []).includes("search");

/// 没有独立搜索服务，但有启用的默认搜索。连接失败与尚未配置需要分别提示。
export const hasDefaultSearch = (c: UserConfig) =>
  usesDefaultSearch(c) && (c.mcpServers ?? []).some((s) => s.enabled && isDefaultSearchMCP(s));

/// 保证预置的搜索 MCP 存在且名称、地址、标记不被改动（保留用户的开关、确认设置和请求头）；
/// 关掉时（enabled = false）全部移除。返回新的列表，没有变化时返回原数组
export function normalizeDefaultSearchMCP(list: MCPServer[], enabled: boolean): MCPServer[] {
  const others = list.filter((s) => !isDefaultSearchMCP(s));
  if (!enabled) return others.length === list.length ? list : others;
  const out: MCPServer[] = [];
  const seen = new Set<string>();
  for (const s of list) {
    if (!isDefaultSearchMCP(s)) { out.push(s); continue; }
    const d = DEFAULT_SEARCH_MCP.find((x) => x.id === s.id.toUpperCase());
    if (!d || seen.has(d.id)) continue;   // 伪造的标记或重复：去掉
    seen.add(d.id);
    out.push({ ...d, headers: typeof s.headers === "string" ? s.headers : "", enabled: s.enabled !== false, requiresApproval: s.requiresApproval === true });
  }
  for (const d of DEFAULT_SEARCH_MCP) if (!seen.has(d.id)) out.push({ ...d });
  // 固定免费服务的顺序，保留用户添加的 MCP 的位置和各自的配置。
  const first = out.findIndex(isDefaultSearchMCP);
  const parallel = out.findIndex((s) => s.id === DEFAULT_SEARCH_MCP[0].id);
  if (first !== parallel) [out[first], out[parallel]] = [out[parallel], out[first]];
  return JSON.stringify(out) === JSON.stringify(list) ? list : out;
}

/// 部署给新账号的默认模型服务（OpenAI 兼容）：DEFAULT_LLM_BASE_URL 和可选的 DEFAULT_LLM_MODEL
export interface DefaultModels { baseURL?: string; model?: string }

export function defaultModelsFromEnv(env: { DEFAULT_LLM_BASE_URL?: string; DEFAULT_LLM_MODEL?: string }): DefaultModels {
  return { baseURL: (env.DEFAULT_LLM_BASE_URL ?? "").trim().replace(/\/+$/, "") || undefined, model: (env.DEFAULT_LLM_MODEL ?? "").trim() || undefined };
}

const sameBase = (a: string, b: string) => a.trim().replace(/\/+$/, "").toLowerCase() === b.trim().replace(/\/+$/, "").toLowerCase();

/// 已有账号（一次性）：默认服务上的 Inkling 还是以前默认的 16000 时改成 0（不发送 max_tokens）。
/// 只改指向这次部署默认模型服务（DEFAULT_LLM_BASE_URL）的：别家托管的 Inkling 不发时的默认上限各不相同，不动。
/// 没有要改的时候返回原来的数组
export function unlimitInklingOutput(providers: Provider[], baseURL: string | undefined): Provider[] {
  if (!baseURL) return providers;
  const hit = (p: Provider) => p.format === "openai" && p.maxTokens === 16000 && /inkling/i.test(p.model) && sameBase(p.baseURL ?? "", baseURL);
  return providers.some(hit) ? providers.map((p) => (hit(p) ? { ...p, maxTokens: 0 } : p)) : providers;
}

export function defaultProvider(baseURL: string, model: string): Provider {
  return {
    id: id(), name: model === "inkling-2-small" ? "Inkling 2 Small" : model, format: "openai", baseURL, model,
    // 0：不发送 max_tokens，输出长度由模型服务决定（默认服务没有固定的输出上限；之前写死 16000，长文档写到一半被截断）
    maxTokens: 0, stream: true, extraHeaders: "", anthropicVersion: "2026-10-21", authStyle: "xApiKey",
    thinkingSummary: false, effort: "", refusalFallback: false, serverWebSearch: false,
  };
}

export function defaultConfig(searchMCP = true, models: DefaultModels = {}): UserConfig {
  const TG = models.baseURL;
  const basics = [service("本机提取", "localExtract"), service("Apple 地图", "appleMaps"), service("Apple 系统朗读", "appleTTS")];
  const mcpServers = searchMCP ? DEFAULT_SEARCH_MCP.map((s) => ({ ...s })) : [];
  if (!TG) return { ...emptyConfig(), providers: [], selectedProviderID: null, services: basics, mcpServers };
  const model = models.model ?? "inkling-2-small";
  const provider = defaultProvider(TG, model);
  const services = [
    service("Qwen3-ASR", "openaiTranscription", { baseURL: TG, model: "Qwen3-ASR-1.7B" }),
    ...(searchMCP && hostedModel(TG) ? hostedReaders() : []),
    service("本机提取", "localExtract"),
    service("Apple 地图", "appleMaps"),
    service("Qwen3-Embedding-8B", "openaiEmbedding", { baseURL: TG, model: "Qwen3-Embedding-8B", dimensions: 1024, qwenTemplate: true }),
    service("Qwen3-Reranker-4B", "rerankAPI", { baseURL: TG, model: "Qwen3-Reranker-4B", qwenTemplate: true }),
    service("Apple 系统朗读", "appleTTS"),
  ];
  return { ...emptyConfig(), providers: [provider], selectedProviderID: provider.id, services, mcpServers };
}

// Only provision external readers on the hosted deployment, never for a private model URL.
export const hostedModel = (url?: string) => !!url && sameBase(url, "https://tg.ardelva.ai/v1");
export const hostedReaders = () => [
  service("Parallel.ai Extract", "parallelExtract"),
  service("Jina Reader", "jinaReader", { baseURL: "https://r.jina.ai" }),
];
