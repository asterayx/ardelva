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
