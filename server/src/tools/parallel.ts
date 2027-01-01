import type { AgentToolDef } from "../tool";
import { DEFAULT_SEARCH_MCP } from "../defaults";
import { ToolError } from "../tool";
import type { MCPServer, ServiceConfig } from "../types";
import { MCPClient, MCP_SESSION_TTL } from "./mcp";
import { fetchSignal } from "./util";

const MAX_CACHED_CLIENTS = 32;
const clientCache = new Map<string, MCPClient>();

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/// 按服务器地址、密钥哈希与自定义请求头复用 MCPClient，避免每次 tools/call 重复 initialize 握手
export async function getCachedMCPClient(server: MCPServer, token: string): Promise<MCPClient> {
  const now = Date.now();
  for (const [k, c] of clientCache) {
    if (now - c.lastUsed > MCP_SESSION_TTL) clientCache.delete(k);
  }
  const key = `${server.url.trim()}|${await sha256Hex(token)}|${await sha256Hex(server.headers ?? "")}`;
  const hit = clientCache.get(key);
  if (hit && hit.token === token && (hit.server.headers ?? "") === (server.headers ?? "")) {
    hit.lastUsed = now;
    clientCache.delete(key);
    clientCache.set(key, hit);
    return hit;
  }
  const fresh = new MCPClient(server, token);
  clientCache.set(key, fresh);
  while (clientCache.size > MAX_CACHED_CLIENTS) {
    const oldest = clientCache.keys().next().value;
    if (oldest === undefined) break;
    clientCache.delete(oldest);
  }
  return fresh;
}

export function clearCachedMCPClients() {
  clientCache.clear();
}

// Separate credentials for explicitly configured services. Only the fixed
// Parallel endpoint may receive them.
export async function parallelResults(cfg: ServiceConfig, key: string, name: "web_fetch" | "web_search",
  args: Record<string, unknown>, signal?: AbortSignal) {
  const client = await getCachedMCPClient({ ...DEFAULT_SEARCH_MCP[0], headers: cfg.extraHeaders }, key);
  const response = await client.callTool(name, args, fetchSignal(signal, 30_000));
  if (!response.isError) {
    const data = JSON.parse(response.text);
    if (Array.isArray(data?.results)) return data.results as Record<string, unknown>[];
  }
  throw new ToolError("Parallel.ai 未返回有效结果");
}

// Change only presentation. Each tool keeps its own credentials and approval checks.
export function prioritizeParallel(list: AgentToolDef[], parallel: AgentToolDef, exa: AgentToolDef) {
  const p = list.indexOf(parallel), e = list.indexOf(exa);
  if (p < 0 || e < 0) return;
  list[p] = { ...parallel, description: "默认优先使用 Parallel 搜索。"+parallel.description };
  list[e] = { ...exa, description: "仅在用户明确选择 Exa 时使用，不能作为 Parallel 失败或无结果时的自动重试。"+exa.description };
  if (p > e) list.splice(e, 0, ...list.splice(p, 1));
}
