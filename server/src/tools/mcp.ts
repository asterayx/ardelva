// 远程 MCP 服务器客户端，使用 Streamable HTTP 传输（JSON-RPC 2.0 over HTTP POST，
// 响应可以是 application/json 或 text/event-stream）。
// 支持 initialize → notifications/initialized → tools/list（分页）→ tools/call，带 Mcp-Session-Id 会话。
// Durable Object 实例会存活较久，会话按 服务器 id + url 缓存在模块级 Map 里，闲置超过 TTL 后重建。
import { ToolError, parseHeaderLines, truncate, type AgentToolDef } from "../tool";
import { withApiLabel } from "../apilog";
import type { MCPServer } from "../types";
import { describeFetchError, fetchSignal, getSecret } from "./util";
import { isDefaultSearchMCP } from "../defaults";
import { safeFetch } from "../netguard";
import { span } from "../profile";

export interface MCPToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export class MCPError extends ToolError {
  constructor(message: string, public status = 0) { super(message); }
}

const CALL_TIMEOUT = 120_000;
const LIST_TIMEOUT = 15_000;
const TOOL_LIST_TTL = 10 * 60_000;
const FAILURE_TTL = 2 * 60_000;
/// 会话闲置多久后丢弃
export const MCP_SESSION_TTL = 10 * 60_000;

export class MCPClient {
  sessionID?: string;
  protocolVersion = "2025-06-18";
  initialized = false;
  lastUsed = Date.now();
  private nextID = 1;
  private initializing?: Promise<void>;

  constructor(readonly server: MCPServer, readonly token: string) {}

  // MARK: 公开接口

  /// 工具列表缓存：每轮对话都要用，不必每次都请求（服务器配置或令牌改了会换一个客户端）
  private toolList?: { at: number; tools: MCPToolInfo[] };
  /// 最近一次失败：一段时间内不再重连，直接报同样的错（连不上的服务器不再每轮拖慢回复）
  private listFailure?: { at: number; error: unknown };

  hasToolList(): boolean { return !!this.toolList && Date.now() - this.toolList.at < TOOL_LIST_TTL; }

  async listTools(signal?: AbortSignal): Promise<MCPToolInfo[]> {
    const now = Date.now();
    if (this.toolList && now - this.toolList.at < TOOL_LIST_TTL) return this.toolList.tools;
    if (this.listFailure && now - this.listFailure.at < FAILURE_TTL) throw this.listFailure.error;
    try {
      const tools = await this.fetchTools(signal);
      this.toolList = { at: Date.now(), tools };
      this.listFailure = undefined;
      return tools;
    } catch (e) {
      this.listFailure = { at: Date.now(), error: e };
      throw e;
    }
  }

  private async fetchTools(signal?: AbortSignal): Promise<MCPToolInfo[]> {
    await this.ensureInitialized(signal);
    const tools: MCPToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const params: Record<string, unknown> = {};
      if (cursor) params.cursor = cursor;
      const res = await this.rpc("tools/list", params, signal);
      for (const t of Array.isArray(res.tools) ? res.tools : []) {
        if (!t || typeof t.name !== "string") continue;
        const schema: Record<string, unknown> = t.inputSchema && typeof t.inputSchema === "object" ? { ...t.inputSchema } : {};
        if (schema.type === undefined) schema.type = "object";
        if (schema.properties === undefined) schema.properties = {};
        tools.push({
          name: t.name,
          description: typeof t.description === "string" ? t.description : typeof t.title === "string" ? t.title : t.name,
          inputSchema: schema,
          annotations: t.annotations && typeof t.annotations === "object" ? t.annotations : undefined,
        });
      }
      cursor = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
    } while (cursor && tools.length < 500);
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; isError: boolean; media: { kind: "image" | "audio"; mimeType: string; data: string }[] }> {
    await this.ensureInitialized(signal);
    const res = await this.rpc("tools/call", { name, arguments: args }, signal);
    const parts: string[] = [];
    const media: { kind: "image" | "audio"; mimeType: string; data: string }[] = [];
    for (const c of Array.isArray(res.content) ? res.content : []) {
      switch (c?.type) {
        case "text":
          parts.push(typeof c.text === "string" ? c.text : "");
          break;
        case "image":
          if (typeof c.data === "string" && c.data.length > 0) {
            const mimeType = typeof c.mimeType === "string" && c.mimeType.startsWith("image/") ? c.mimeType : "image/png";
            media.push({ kind: "image", mimeType, data: c.data });
            parts.push(`[图片 ${mimeType}，已附加供查看]`);
          } else {
            parts.push(`[图片 ${c.mimeType ?? ""}，无数据]`);
          }
          break;
        case "audio":
          if (typeof c.data === "string" && c.data.length > 0) {
            const mimeType = typeof c.mimeType === "string" && c.mimeType.startsWith("audio/") ? c.mimeType : "audio/mpeg";
            media.push({ kind: "audio", mimeType, data: c.data });
            parts.push(`[音频 ${mimeType}，已作为文件附加给用户播放或下载]`);
          } else {
            parts.push(`[音频 ${c.mimeType ?? ""}，无数据]`);
          }
          break;
        case "resource": {
          const r = c.resource ?? {};
          parts.push(typeof r.text === "string" ? r.text : `[资源 ${r.uri ?? ""}]`);
          break;
        }
        case "resource_link":
          parts.push(`[链接 ${c.name ?? ""} ${c.uri ?? ""}]`);
          break;
        default:
          parts.push(JSON.stringify(c));
      }
    }
    if (parts.length === 0 && res.structuredContent !== undefined) parts.push(JSON.stringify(res.structuredContent));
    return { text: parts.join("\n"), isError: res.isError === true, media };
  }

  // MARK: 协议

  private ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (this.initialized) return Promise.resolve();
    // 并发调用共用同一次初始化
    if (!this.initializing) {
      this.initializing = (async () => {
        const res = await this.send({
          jsonrpc: "2.0", id: this.nextID++, method: "initialize",
          params: { protocolVersion: this.protocolVersion, capabilities: {}, clientInfo: { name: "Ardelva", version: "1.0" } },
        }, signal);
        if (typeof res?.protocolVersion === "string") this.protocolVersion = res.protocolVersion;
        this.initialized = true;
        await this.send({ jsonrpc: "2.0", method: "notifications/initialized" }, signal);
      })().finally(() => { this.initializing = undefined; });
    }
    return this.initializing;
  }

  private async rpc(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, any>> {
    try {
      return (await this.send({ jsonrpc: "2.0", id: this.nextID++, method, params }, signal)) ?? {};
    } catch (e) {
      if (e instanceof MCPError && e.status === 404 && this.sessionID && method !== "initialize") {
        // 会话过期：重新初始化后重试一次
        this.sessionID = undefined;
        this.initialized = false;
        await this.ensureInitialized(signal);
        return (await this.send({ jsonrpc: "2.0", id: this.nextID++, method, params }, signal)) ?? {};
      }
      throw e;
    }
  }

  /// 发送一条 JSON-RPC 消息；有 id 时等待对应的响应并返回 result，通知返回 undefined
  private async send(body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, any> | undefined> {
    this.lastUsed = Date.now();
    let url: URL;
    try {
      url = new URL(this.server.url.trim());
    } catch {
      throw new MCPError(`MCP 地址无效：${this.server.url}`);
    }
    // 带上 User-Agent：Workers 的 fetch 默认不带，部分服务（如 Exa，前面有 Cloudflare 防火墙）会把空 UA 当机器人拦掉
    const h = new Headers({ "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": "Ardelva-MCP/1.0" });
    if (this.initialized) h.set("MCP-Protocol-Version", this.protocolVersion);
    if (this.sessionID) h.set("Mcp-Session-Id", this.sessionID);
    if (this.token) h.set(...tokenHeader(this.server, url, this.token));
    for (const [k, v] of parseHeaderLines(this.server.headers)) {
      try { h.set(k, v); } catch { /* 非法请求头忽略 */ }
    }
    let resp: Response;
    try {
      resp = await withApiLabel({ kind: "mcp", service: this.server.name || url.hostname, note: String((body as { method?: string })?.method ?? "") || undefined },
        () => safeFetch(url, { method: "POST", headers: h, body: JSON.stringify(body), signal }));
    } catch (e) {
      throw new MCPError(`MCP ${describeFetchError(e)}`);
    }
    const sid = resp.headers.get("Mcp-Session-Id");
    if (sid) this.sessionID = sid;
    const code = resp.status;
    const ctype = (resp.headers.get("Content-Type") ?? "").toLowerCase();

    if (code < 200 || code >= 300) {
      let text = "";
      try { text = (await resp.text()).slice(0, 2000); } catch { /* 忽略 */ }
      const html = /^\s*<(!doctype|html)/i.test(text);
      const detail = html ? "" : text.slice(0, 300);
      if (html && (code === 403 || code === 503 || code === 429)) {
        throw new MCPError(`MCP HTTP ${code}：请求被对方网站的防火墙拦截了（返回的是网页而不是 MCP 响应），可能是限流或拦截了云服务器的访问，稍后再试。`, code);
      }
      if (code === 401 || code === 403) throw new MCPError(`MCP HTTP ${code}：认证失败${this.token ? "，请检查访问令牌" : "（没有填访问令牌）"}。${detail}`, code);
      throw new MCPError(`MCP HTTP ${code}${html ? "（返回了网页而不是 MCP 响应）" : ""}：${detail}`, code);
    }
    const id = body.id;
    if (id === undefined) {
      // 通知：202 Accepted，无需读取
      try { await resp.body?.cancel(); } catch { /* 忽略 */ }
      return undefined;
    }

    try {
      if (ctype.includes("text/event-stream")) return await readSSE(resp, id as number);
      const text = await resp.text();
      let any: unknown;
      try { any = JSON.parse(text); } catch { any = undefined; }
      if (Array.isArray(any)) {
        const obj = any.find((x) => x && matches(x.id, id as number));
        if (obj) return result(obj);
      } else if (any && typeof any === "object") {
        return result(any as Record<string, any>);
      }
      throw new MCPError(`MCP 协议错误：${text.slice(0, 300) || "空响应"}`);
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new MCPError(`MCP ${describeFetchError(e)}`);
    }
  }
}

/// 访问令牌放在哪个请求头：一般是 Authorization: Bearer；预置的 Exa 搜索按 Exa 的要求放在 x-api-key
export function tokenHeader(server: MCPServer, url: URL, token: string): [string, string] {
  if (isDefaultSearchMCP(server) && url.hostname === "mcp.exa.ai") return ["x-api-key", token];
  return ["Authorization", `Bearer ${token}`];
}

function matches(raw: unknown, id: number): boolean {
  if (typeof raw === "number") return raw === id;
  if (typeof raw === "string") return raw === String(id);
  return false;
}

function result(obj: Record<string, any>): Record<string, any> {
  if (obj.error && typeof obj.error === "object") {
    throw new MCPError(`MCP 错误：${typeof obj.error.message === "string" ? obj.error.message : JSON.stringify(obj.error)}`);
  }
  return obj.result && typeof obj.result === "object" ? obj.result : {};
}

/// 读事件流，返回 id 匹配的响应；忽略服务器发来的其他通知/请求
async function readSSE(resp: Response, id: number): Promise<Record<string, any>> {
  if (!resp.body) throw new MCPError("MCP 协议错误：事件流结束，但没有收到响应");
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let data: string[] = [];
  const dispatch = (): Record<string, any> | undefined => {
    const payload = data.join("\n");
    data = [];
    if (!payload) return undefined;
    try {
      const obj = JSON.parse(payload);
      if (obj && typeof obj === "object" && !Array.isArray(obj) && matches(obj.id, id)) return result(obj);
    } catch (e) {
      if (e instanceof ToolError) throw e;
    }
    return undefined;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: true });
      if (done) buf += decoder.decode() + "\n\n";
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (line === "") {
          const r = dispatch();
          if (r) return r;
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
      if (done) break;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  throw new MCPError("MCP 协议错误：事件流结束，但没有收到响应");
}

// MARK: 会话缓存

// 由每个用户的 Runner 持有，即使组织配置和令牌相同也不能共享会话。
export type MCPSessions = Map<string, MCPClient>;

/// 取缓存的客户端；令牌或请求头变了、或闲置超时就重建
export function mcpClient(server: MCPServer, token: string, sessions: MCPSessions = new Map()): MCPClient {
  const now = Date.now();
  for (const [k, c] of sessions) if (now - c.lastUsed > MCP_SESSION_TTL) sessions.delete(k);
  const key = `${server.id}|${server.url.trim()}`;
  const c = sessions.get(key);
  if (c && c.token === token && c.server.headers === server.headers) {
    c.lastUsed = now;
    return c;
  }
  const fresh = new MCPClient(server, token);
  sessions.set(key, fresh);
  return fresh;
}

// MARK: 包装成 Agent 工具

/// 工具名需符合 ^[a-zA-Z0-9_-]{1,64}$，并加上服务器前缀避免重名
export function exposedName(serverIndex: number, server: MCPServer, tool: string): string {
  const clean = (s: string) => Array.from(s, (ch) => (/^[A-Za-z0-9_-]$/.test(ch) ? ch : "_")).join("");
  let prefix = Array.from(clean(server.name)).slice(0, 16).join("");
  // 预置的搜索 MCP 名称带中文：去掉多余的下划线，工具名是 Exa__web_search_exa、Parallel__web_search
  if (isDefaultSearchMCP(server)) prefix = prefix.replace(/_+/g, "_").replace(/^_|_$/g, "");
  if (/^_*$/.test(prefix)) prefix = `s${serverIndex + 1}`;
  return `${prefix}__${clean(tool)}`.slice(0, 64);
}

function mcpTool(server: MCPServer, index: number, info: MCPToolInfo, sessions: MCPSessions): AgentToolDef {
  return {
    name: exposedName(index, server, info.name),
    timeoutMs: isDefaultSearchMCP(server) ? CALL_TIMEOUT : undefined,
    description: `[MCP: ${server.name}] ${info.description}`,
    schema: info.inputSchema,
    where: "server",
    untrusted: true,
    external: true,
    sideEffect: info.annotations?.readOnlyHint !== true,
    needsApproval: () => server.requiresApproval,
    async run(args, ctx) {
      const token = await getSecret(ctx, `mcp.${server.id}`);
      const client = mcpClient(server, token, sessions);
      let res: { text: string; isError: boolean; media: { kind: "image" | "audio"; mimeType: string; data: string }[] };
      try {
        res = await client.callTool(info.name, args, fetchSignal(ctx.signal, CALL_TIMEOUT));
      } catch (e) {
        if (e instanceof MCPError && e.status === 429 && isDefaultSearchMCP(server)) {
          if (token) throw new ToolError(`「${server.name}」的请求受到限制（HTTP 429）。请稍后重试或换用另一个搜索工具。`);
          throw new ToolError(`「${server.name}」的免费额度暂时用完了（HTTP 429）。可以换用另一个搜索工具；用户也可以在设置的 MCP 服务器里给它填 Key 提高额度。`);
        }
        if (e instanceof MCPError && (e.status === 403 || e.status === 503) && isDefaultSearchMCP(server)) {
          throw new ToolError(`「${server.name}」暂时拒绝了请求（HTTP ${e.status}）。请换用另一个搜索工具。`);
        }
        throw e;
      }
      const { text, isError, media } = res;
      if (isError) throw new ToolError(truncate(text || "MCP 工具返回错误"));
      const attachments: import("../types").Attachment[] = [];
      const files: import("../types").OutputFile[] = [];
      let imgIdx = 0, audIdx = 0;
      for (const item of media) {
        let bytes: Uint8Array;
        try {
          const bin = atob(item.data.replace(/\s+/g, ""));
          bytes = new Uint8Array(bin.length);
          for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
        } catch { continue; }
        if (!bytes.byteLength || bytes.byteLength > 20 * 1024 * 1024) continue;
        const ext = (item.mimeType.split("/")[1] || "").replace(/[^a-z0-9]/gi, "").toLowerCase() || (item.kind === "image" ? "png" : "mp3");
        if (item.kind === "image") {
          imgIdx += 1;
          const filename = `${info.name}-${imgIdx}.${ext === "jpeg" ? "jpg" : ext}`;
          try {
            const saved = await ctx.saveFile(bytes, filename, item.mimeType);
            attachments.push({ id: saved.id, kind: "image", filename: saved.filename, mimeType: item.mimeType, fileKey: saved.remoteKey ?? null });
            files.push(saved);
          } catch { /* 存储不可用时保留文本占位 */ }
        } else {
          audIdx += 1;
          const filename = `${info.name}-${audIdx}.${ext === "mpeg" ? "mp3" : ext}`;
          try {
            files.push(await ctx.saveFile(bytes, filename, item.mimeType));
          } catch { /* 存储不可用时保留文本占位 */ }
        }
      }
      return {
        text: truncate(text || "(空结果)"),
        ...(attachments.length ? { attachments } : {}),
        ...(files.length ? { files } : {}),
      };
    },
  };
}

/// 预置的搜索 MCP 只提供搜索工具（读网页用 fetch_webpage），其他 MCP 全部提供
export const exposesTool = (server: MCPServer, tool: string) => !isDefaultSearchMCP(server) || /search/i.test(tool);

/// 读取所有启用的 MCP 服务器的工具（并行，每台有超时）。单个服务器失败不影响其他服务器。
/// defaultSearchTools：其中来自预置搜索 MCP 的工具数（有时不再提供未配置的 search_web）
export async function loadMCPTools(servers: MCPServer[], secret: (key: string) => Promise<string>,
  signal?: AbortSignal, sessions: MCPSessions = new Map()): Promise<{ tools: AgentToolDef[]; errors: string[]; defaultSearchTools: number; defaults: Set<AgentToolDef> }> {
  const defaults = new Set<AgentToolDef>();
  const defaultFailed: string[] = [];
  const jobs = servers.map(async (s, i): Promise<[AgentToolDef[], string | undefined]> => {
    if (!s.enabled || !s.url.trim()) return [[], undefined];
    try {
      const token = await getSecret({ secret }, `mcp.${s.id}`);
      const client = mcpClient(s, token, sessions);
      const cached = client.hasToolList();
      const infos = await span(`MCP ${s.name || s.url}`, () => client.listTools(fetchSignal(signal, LIST_TIMEOUT)),
        (t) => `${cached ? "缓存" : "连接"}，${t.length} 个工具`);
      const tools = infos.filter((info) => exposesTool(s, info.name)).map((info) => mcpTool(s, i, info, sessions));
      if (isDefaultSearchMCP(s)) tools.forEach((t) => defaults.add(t));
      return [tools, undefined];
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 预置搜索是兜底的；连不上时只记日志，其他预置搜索能用就不打扰用户
      if (isDefaultSearchMCP(s)) { console.warn(`default search MCP ${s.name}: ${msg}`); defaultFailed.push(`「${s.name}」：${msg}`); return [[], undefined]; }
      return [[], `MCP 服务器「${s.name}」连接失败：${msg}`];
    }
  });
  const tools: AgentToolDef[] = [];
  const errors: string[] = [];
  const names = new Set<string>();
  for (const [t, e] of await Promise.all(jobs)) {
    for (const tool of t) {
      if (names.has(tool.name)) continue;
      names.add(tool.name);
      tools.push(tool);
    }
    if (e) errors.push(e);
  }
  if (!defaults.size && defaultFailed.length) errors.push(`默认搜索暂时连不上（${defaultFailed.join("；")}）。请稍后重试。`);
  return { tools, errors, defaultSearchTools: defaults.size, defaults };
}
