import { DEFAULT_SEARCH_MCP } from "../defaults";
import { ToolError, argString } from "../tool";
import type { AgentToolDef } from "../tool";
import type { ServiceConfig } from "../types";
import { MCPClient } from "./mcp";
import { fetchSignal } from "./util";

// Separate credentials for explicitly configured services. Only the fixed
// Parallel endpoint may receive them; the fallback uses its own credentials.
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

// Give the model one search entry. Keep the native Parallel schema so it can
// express an objective and multiple queries. Never bypass per-server approval.
export function preferredSearch(primary: AgentToolDef, backup: AgentToolDef): AgentToolDef {
  return {
    ...primary,
    needsApproval: (args) => !!(primary.needsApproval?.(args) || backup.needsApproval?.(args)),
    sideEffect: primary.sideEffect || backup.sideEffect,
    async run(args, ctx) {
      try {
        const result = await primary.run!(args, ctx);
        if (result.text.trim() && result.text !== "(空结果)" && !/"results"\s*:\s*\[\s*\]/.test(result.text)) return result;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
      }
      ctx.signal?.throwIfAborted();
      const query = argString(args, "objective") || (Array.isArray(args.search_queries) ? args.search_queries.join(" ") : "");
      if (!query) throw new ToolError("缺少搜索词");
      const result = await backup.run!({ query }, ctx);
      return { ...result, text: "[Exa]\n" + result.text };
    },
  };
}
