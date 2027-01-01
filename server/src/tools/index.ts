// 服务端可执行的工具集合（对应 iOS BuiltinTools.catalog 中能在云端运行的部分 + 自定义工具 + MCP）
import type { AgentToolDef } from "../tool";
import type { Env, UserConfig } from "../types";
import { readAttachmentTool } from "./attachments";
import { customTool } from "./custom";
import { createFileTool } from "./files";
import { httpTool } from "./http";
import { mapsTools } from "./maps";
import { sandboxTool, renderPagesTool } from "./sandbox";
import { searchTool } from "./search";
import { timeTool } from "./time";
import { webTool } from "./web";

/// 内置工具 id（与 iOS 目录一致）→ 服务端提供的工具。
/// location 在服务端只有高德 / Google 的 search_places、geocode；定位、路程时间、Apple 地图由手机提供。
/// code（run_python）只在部署了沙箱容器（env.SANDBOX）时提供
export const serverBuiltinIDs = ["time", "search", "web", "files", "location", "http", "code"] as const;

function builtin(id: (typeof serverBuiltinIDs)[number], config: UserConfig, env?: Env): AgentToolDef[] {
  switch (id) {
    case "time": return [timeTool];
    case "search": return [searchTool(config)];
    case "web": return [webTool(config)];
    case "files": return [createFileTool];
    case "location": return mapsTools(config);
    case "http": return [httpTool];
    case "code": { const t = env ? sandboxTool(env) : null; return t ? [t, renderPagesTool(t)] : []; }
  }
}

/// 启用的内置工具 + 启用的自定义工具（重名的跳过）
export function serverTools(config: UserConfig, env?: Env): AgentToolDef[] {
  const disabled = new Set(config.settings?.disabledBuiltins ?? []);
  const tools: AgentToolDef[] = serverBuiltinIDs.filter((id) => !disabled.has(id)).flatMap((id) => builtin(id, config, env));
  // 读取用户上传的附件不依赖「生成文件」开关，运行器仅在有附件的对话中展示。
  tools.push(readAttachmentTool);
  const names = new Set(tools.map((t) => t.name));
  for (const def of config.customTools ?? []) {
    if (!def.enabled || !def.name || names.has(def.name)) continue;
    tools.push(customTool(def));
    names.add(def.name);
  }
  return tools;
}

export { loadMCPTools, type MCPSessions } from "./mcp";
