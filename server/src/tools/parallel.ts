import type { AgentToolDef } from "../tool";
import { DEFAULT_SEARCH_MCP } from "../defaults";
import { ToolError } from "../tool";
import type { ServiceConfig } from "../types";
import { MCPClient } from "./mcp";
import { fetchSignal } from "./util";

// Separate credentials for explicitly configured services. Only the fixed
// Parallel endpoint may receive them.
export async function parallelResults(cfg: ServiceConfig, key: string, name: "web_fetch" | "web_search",
  args: Record<string, unknown>, signal?: AbortSignal) {
  const client = new MCPClient({ ...DEFAULT_SEARCH_MCP[0], headers: cfg.extraHeaders }, key);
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
