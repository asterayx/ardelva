import type { ChatMessage, Attachment, Env, OutputFile, UserConfig } from "./types";
import type { SandboxHandle } from "./tools/sandbox";
import type { AttachmentDeps } from "./attach";

/// 工具运行时可用的上下文
export interface ToolContext {
  userText?: string;
  reportStatus?(status: string): void;
  env: Env;
  userId: string;
  convId: string;
  config: UserConfig;
  /// 读取客户端同步上来的密钥，键名与 iOS 钥匙串一致：provider.<id> / service.<id> / tool.<id> / mcp.<id>
  secret(key: string): Promise<string>;
  /// 把生成的文件存进 R2，返回可以放进消息里的 OutputFile
  saveFile(bytes: Uint8Array, filename: string, mimeType: string): Promise<OutputFile>;
  signal: AbortSignal;
  /// 在本轮表格写入的同步调用栈内报告已提交版本，不能等到异步返回后再取版本。
  tableWritten?(id: string, seq: number): void;
  /// 用户时区（IANA），默认 Asia/Shanghai
  timeZone: string;
  /// 读取本用户在 R2 里的文件（附件原件、提取的文字、生成的文件）
  readBlob(key: string): Promise<Uint8Array | null>;
  /// 当前对话里出现过的全部附件（最新的在后）
  attachments(): Attachment[];
  /// 解析文档（PDF 扫描页 OCR）用的沙盒；没有时只取文字层
  docDeps?(): Pick<AttachmentDeps, "sandbox" | "recordSandbox" | "newId">;
  prepareSandbox?(box:SandboxHandle): Promise<void>;
  online?(deviceId: string): boolean;
  /// 单元格局部改写等严格离线只读上下文：禁止触发附件解析、沙盒 OCR、网络模型调用或状态写入
  offlineReadOnly?: boolean;
  /// 分几次调用写完的长内容（create_file 的 more）：存在这一轮任务里，任务结束就清掉。
  draft?: { get(key: string): string; set(key: string, text: string | null): void };
}

export interface ToolOutput {
  text: string;
  files?: OutputFile[];
  /// 要给模型看的图片（不显示成生成的文件）
  attachments?: Attachment[];
  createdTable?: ChatMessage["createdTable"];
  isError?: boolean;
  /// 动态标记本次工具执行读取了不可信外部内容（例如只读子代理内部调用了联网工具），用于向父任务传播 tainted
  tainted?: boolean;
  companyEvidence?: boolean;
}

/// 工具在服务端执行时，发现这次调用只能在手机上完成（例如生成 PDF），抛出这个错误，
/// 运行器会把同一个调用转交给客户端
export class DelegateToClient extends Error {
  /// args：交给客户端时换用的参数（例如把分段写的内容拼成完整的一份）
  constructor(public reason = "", public args?: Record<string, unknown>) { super("delegate to client"); }
}

export class ToolError extends Error {}

const LOCAL_ONLY_TOOL_ERROR_RE =
  /^(?:执行出错：|工具执行出错：)?(?:query 为空|需要有效的 http\(s\) url|Jina 地址无效|Firecrawl 地址无效|无效的地址：|「[^」]+」不是搜索服务|还没有配置搜索服务|默认搜索暂时不可用|INVALID_JSON|工具参数不是合法|权限或前置校验失败|已拦截潜在外泄风险|只读探索不可使用工具|未知工具|当前客户端暂不支持|这是定时任务|not configured|invalid url)/i;

/** Returns true only for deterministic local config/validation errors that cannot contain untrusted external response bodies. */
export function isLocalOnlyToolError(text: string): boolean {
  return LOCAL_ONLY_TOOL_ERROR_RE.test(text.trim());
}

export type ExploreDomain = "library" | "enterprise" | "mail" | "attachment" | "web";

export interface AgentToolDef {
  /** Built-in sandbox operations that cannot issue network requests. */
  offline?: boolean;
  /** Explicit data domain for read-only Explore subagent scope isolation (decoupled from untrusted). */
  exploreDomain?: ExploreDomain;
  name: string;
  description: string;
  /// JSON Schema（type: object）
  schema: Record<string, unknown>;
  /// 在哪里执行。client 工具由 iOS 端定义并上报，服务端只转发
  where: "server" | "client";
  /// 会改变外部状态（写日历、发请求、打开链接等）。本轮读过不可信内容后，这类工具一律需要确认
  sideEffect?: boolean;
  /// 只读网络工具的整次执行上限，包含等待共享连接和读取响应体。
  timeoutMs?: number;
  /// 改的是用户自己知识库里能退回的东西（笔记有历史版本、表格有修改记录）：读过不可信内容后也直接执行，不用确认
  reversible?: boolean;
  /// 请求外部网站、接口不因已读取外部内容额外要求确认。
  /// 全局确认和工具自己的 needsApproval（如 HTTP 非 GET）仍生效。
  external?: boolean;
  /// 结果包含外部不可信内容（网页、搜索结果、MCP 返回），执行后本轮标记为 tainted
  untrusted?: boolean;
  /// Bind server-selected values to the persisted approval, never to model-supplied identifiers.
  prepareApproval?(args: Record<string, unknown>): { args: Record<string, unknown>; detail: string };
  needsApproval?(args: Record<string, unknown>): boolean;
  run?(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>;
}

export const Schema = {
  object: (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required }),
  string: (description: string) => ({ type: "string", description }),
  number: (description: string) => ({ type: "number", description }),
  boolean: (description: string) => ({ type: "boolean", description }),
  enumString: (values: string[], description: string) => ({ type: "string", enum: values, description }),
  array: (items: unknown, description: string) => ({ type: "array", items, description }),
};

export const argString = (a: Record<string, unknown>, k: string): string | undefined => {
  const v = a[k];
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
};
export const argNumber = (a: Record<string, unknown>, k: string): number | undefined => {
  const v = a[k];
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))) return Number(v);
  return undefined;
};
export const argBool = (a: Record<string, unknown>, k: string): boolean | undefined => {
  const v = a[k];
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.toLowerCase() === "true";
  return undefined;
};

export const TOOL_RESULT_CHARS = 20_000;

export function truncate(s: string, max = TOOL_RESULT_CHARS): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n…[内容过长，已截断，原长度 ${s.length} 字符]`;
}

/// "Header: value" 多行文本 → 键值对
export function parseHeaderLines(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of (text || "").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (k) out.push([k, line.slice(i + 1).trim()]);
  }
  return out;
}
