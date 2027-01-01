import { pageScript, revisePages, type PageDraft } from "./pages-render";
// run_python：在 Cloudflare Containers 沙箱里运行 Python（数据分析、画图、处理表格）。
// 容器由 sandbox-do.ts 里的 Sandbox Durable Object 管理，每个对话一个；这里只放工具逻辑，
// 不引用 cloudflare:workers，方便在 Node 里做单元测试（测试时注入假的沙箱）。
import { ToolError, argNumber, argString, Schema, truncate, type AgentToolDef, type ToolContext, type ToolOutput } from "../tool";
import type { Attachment, Env, OutputFile } from "../types";
import { currentSink } from "../apilog";
import { cleanFilename } from "./files";

export const WORKDIR = "/workspace";
export const INPUT_DIR = `${WORKDIR}/input`;
export const OUTPUT_DIR = `${WORKDIR}/output`;

const MAX_INPUT_FILES = 10;
const MAX_OUTPUT_FILES = 10;
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT = 60;
const MAX_TIMEOUT = 300;
const STDOUT_CHARS = 12000;
const STDERR_CHARS = 6000;

/// 沙箱里的一个文件（path 相对于列出的目录）
export interface SandboxEntry { path: string; size: number; mtime: number }

export interface RunResult {
  exitCode: number;
  /// 只含开头一部分（stdoutBytes 是完整大小）
  stdout: string;
  /// 只含结尾一部分（报错的 traceback 在最后）
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  timedOut: boolean;
  durationMs: number;
}

/// 工具用到的沙箱操作。线上由 Sandbox Durable Object 通过 RPC 提供，测试时换成假的实现
export interface SandboxHandle {
  /// 启动容器（没在运行时），建好 input/、output/。返回这次是否冷启动（容器原本没在运行）
  prepare(): Promise<boolean | void>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  /// 递归列出目录里的普通文件；目录不存在时返回空数组
  listFiles(dir: string): Promise<SandboxEntry[]>;
  readFile(path: string): Promise<Uint8Array>;
  /// 在 /workspace 下用 python3 运行代码，超时后终止进程
  runPython(runId: string, code: string, timeoutSec: number): Promise<RunResult>;
  /// 终止正在运行的 runId（用户取消任务时）
  abort(runId: string): Promise<void>;
}

export type SandboxGetter = (env: Env, name: string) => SandboxHandle;

/// 每个对话一个沙箱：同一对话里多次调用共享 /workspace 里的文件
// Escape separators before constructing the shared key. The user ID is supplied
// by authentication, while a client may choose a conversation identifier.
const keyPart = (s: string) => s.replace(/[%:#]/g, encodeURIComponent);
export const sandboxName = (userId: string, convId: string) => `py:${keyPart(userId)}:${keyPart(convId)}`;

/// Sandbox Durable Object 和容器的通道卡住时，错误信息里带这一句（sandbox-do.ts 的 guard）
export const SANDBOX_STUCK = "沙盒容器没有响应";

/// 卡住过的沙箱名 → 现在用第几代（name#1、name#2…）。只记在内存里：卡住只出现在本机容器上，
/// Worker 重启后容器通道也是新的，回到原来的名字没有问题
const generations = new Map<string, number>();

export const defaultSandboxGetter: SandboxGetter = (env, name) => {
  const gen = generations.get(name) ?? 0;
  if (env.LOCAL_SANDBOX) {
    const service = env.LOCAL_SANDBOX;
    const box = env.SANDBOX!.idFromName(name).toString();
    const call = async (op: string, body?: BodyInit, file = "", run = "", seconds = 60) => {
      const res = await service.fetch("http://sandbox/" + op, {
        method: "POST", headers: { box, file: encodeURIComponent(file), run, seconds: String(seconds) }, body,
      });
      if (!res.ok) throw new Error("本地代码沙盒操作失败 " + op + " " + res.status);
      return res;
    };
    return {
      prepare: async () => (await call("prepare")).json<boolean>(),
      listFiles: async (p) => (await call("list", undefined, p)).json<SandboxEntry[]>(),
      writeFile: async (p, d) => { await call("write", d, p); },
      readFile: async (p) => new Uint8Array(await (await call("read", undefined, p)).arrayBuffer()),
      runPython: async (id, code, seconds) => (await call("run", code, "", id, seconds)).json<RunResult>(),
      abort: async (id) => { await call("abort", undefined, "", id); },
    };
  }
  const stub = env.SANDBOX!.getByName(gen ? `${name}#${gen}` : name);
  // 卡住的那个调用照样失败（已经写进去的文件也在旧容器里），之后再拿这个名字的沙箱就是新的
  const call = async <T>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch (e) {
      if (String((e as Error)?.message ?? e).includes(SANDBOX_STUCK) && (generations.get(name) ?? 0) === gen) generations.set(name, gen + 1);
      throw e;
    }
  };
  // 显式转一层，避免 RPC 存根的类型和接口对不上
  return {
    prepare: () => call(stub.prepare()),
    writeFile: (p, d) => call(stub.writeFile(p, d)),
    listFiles: async (d) => (await call(stub.listFiles(d))) as SandboxEntry[],
    readFile: async (p) => (await call(stub.readFile(p))) as Uint8Array,
    runPython: async (id, c, t) => (await call(stub.runPython(id, c, t))) as RunResult,
    abort: (id) => call(stub.abort(id)),
  };
};

const DESCRIPTION = `在隔离的 Python 3 沙箱（Linux 容器）里运行代码，用于数据分析、统计计算、画图表、读写 Excel/CSV 等文件。
- 工作目录是 /workspace。对话里用户发的附件会复制到 input/（例如 pd.read_excel('input/销售.xlsx')）；默认复制最近的附件（最多 10 个），也可以用 files 指定文件名。只有提取文字、没有原文件的附件保存为「文件名.txt」。
- 要交给用户的文件（图表、表格、报告）保存到 output/，例如 plt.savefig('output/chart.png')、df.to_excel('output/结果.xlsx', index=False)。检查用的临时文件放在 output/ 之外。最终回复时才发送 output/ 里的成品，同名文件只发送最新版（最多 10 个，每个不超过 20 MB）。
- 已安装 numpy、pandas、matplotlib、seaborn、scipy、openpyxl、xlrd、tabulate、pymupdf（读写 PDF）、Pillow、python-pptx（读写 PPT）、python-docx（读写 Word）、PyYAML。matplotlib 已配置中文字体（Noto Sans CJK），可以直接用中文标题和坐标轴标签，不需要再设置字体。
- 用 print 输出需要看的结果；输出过长会被截断，大表格请先汇总，或只打印 head() / describe()。
- 每次调用都是新的 Python 进程，变量和 import 都不会保留（re、os、sys、json、math、csv、glob 已经预先导入，其他模块每次都要自己 import）；同一对话里的文件会保留一段时间（沙箱约 10 分钟无操作后回收，文件随之清空），需要在后续调用里复用的中间结果请写到文件。
- 用 skill_load 加载的技能，文件在 skills/<技能文件夹>/ 下，可以直接运行里面的脚本（subprocess 调 python3）、读模板和 Logo。
- 沙箱不能联网，不能 pip install。网上的图片先用 fetch_webpage 读，再用 input/ 里的文件。`;

export function sandboxTool(env: Env, getSandbox: SandboxGetter = defaultSandboxGetter): AgentToolDef | null {
  if (!env?.SANDBOX) return null;
  return {
    name: "run_python",
    offline: true,
    description: env.LOCAL_SANDBOX
      ? DESCRIPTION.replace(/- 已安装[^\n]*/, "- 本地镜像仅保证 Python 标准库，使用其他依赖前先检查是否安装。")
      : DESCRIPTION,
    schema: Schema.object({
      code: Schema.string("要运行的 Python 源代码"),
      files: Schema.array({ type: "string" }, "要复制到 input/ 的附件文件名；不填则复制对话里最近的附件（最多 10 个）"),
      timeout_seconds: Schema.number(`超时秒数，默认 ${DEFAULT_TIMEOUT}，最多 ${MAX_TIMEOUT}`),
    }, ["code"]),
    where: "server",
    // 在不能联网的容器里运行，不会改变外部状态
    sideEffect: false,
    untrusted: false,
    run: (args, ctx) => runPython(args, ctx, getSandbox(ctx.env, sandboxName(ctx.userId, ctx.convId))),
  };
}

const PAGE_DRAFT = "render_pages:v1";
const PAGE_ARCHIVES: ReadonlySet<string> = new Set(["pages-svg.zip", "pages-png.zip"]);
const PAGE_DRAFT_MAX = 256;
const PAGE_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const conversationPageDrafts = new Map<string, { raw: string; updatedAt: number }>();
const renderingConvs = new Set<string>();
const forceCollect = new WeakMap<ToolContext, ReadonlySet<string>>();

function pageDraftScope(ctx: { userId: string; convId: string }): string {
  return `${ctx.userId}\0${ctx.convId}`;
}

function loadConversationPageDraft(scope: string): string {
  const entry = conversationPageDrafts.get(scope);
  if (!entry) return "";
  if (Date.now() - entry.updatedAt > PAGE_DRAFT_TTL_MS) {
    conversationPageDrafts.delete(scope);
    return "";
  }
  conversationPageDrafts.delete(scope);
  conversationPageDrafts.set(scope, entry);
  return entry.raw;
}

function saveConversationPageDraft(scope: string, raw: string): void {
  conversationPageDrafts.delete(scope);
  conversationPageDrafts.set(scope, { raw, updatedAt: Date.now() });
  while (conversationPageDrafts.size > PAGE_DRAFT_MAX) {
    const oldest = conversationPageDrafts.keys().next().value;
    if (oldest === undefined) break;
    conversationPageDrafts.delete(oldest);
  }
}

export function renderPagesTool(sandbox: AgentToolDef): AgentToolDef {
  return {
    name: "render_pages",
    description: "多页纯文字重排，生成可编辑 SVG 和 PNG 两个 ZIP，不复刻原图。翻译图集优先用本工具，首轮用 pages 一次提交完整译文。核对或后续追问修改只传 edits，所有修改合并为一次调用，禁止并行调用。自动校验并打包全部页面，无需另写脚本。",
    schema: Schema.object({
      pages: Schema.array({ type: "string" }, "首次生成。1–20 页，每项一页纯文本，首行标题，正文分段换行，最多 4000 字。"),
      edits: Schema.array(Schema.object({
        page: { type: "integer", description: "从 1 开始的页码" },
        find: Schema.string("该页唯一匹配的原文字串，空串代表替换整页"),
        replace: Schema.string("替换后的文字"),
      }, ["page","find","replace"]), "校对或后续修改时仅传变更，按顺序应用，无需重发其他页。"),
    }),
    where: "server",
    offline: true,
    async run(args, ctx) {
      const scope = pageDraftScope(ctx);
      if (renderingConvs.has(scope)) throw new ToolError("正在生成图集，请等本次完成后再合并提交修改");
      const saved = ctx.draft?.get(PAGE_DRAFT) || loadConversationPageDraft(scope);
      const previous: PageDraft | undefined = saved ? JSON.parse(saved) : undefined;
      const pages = revisePages(args, previous);
      const count = pages.filter((p,i) => previous?.pages.length !== pages.length || previous.pages[i] !== p).length;
      if (!count) return { text: "译文无变化，沿用已校验的 pages-svg.zip、pages-png.zip，无需再次导出。" };
      if (previous) ctx.reportStatus?.(`正在更新 ${count}/${pages.length} 页…`);
      const hashes: Record<string,string> = {};
      const staged: Array<{ bytes: Uint8Array; name: string; mime: string }> = [];
      renderingConvs.add(scope);
      try {
        const innerCtx: ToolContext = {
          ...ctx, attachments: () => [],
          async saveFile(bytes, name, mime) {
            const hash = await crypto.subtle.digest("SHA-256", bytes);
            hashes[name] = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,"0")).join("");
            staged.push({ bytes, name, mime });
            return { id: `staged:${name}`, filename: name, size: bytes.byteLength, remoteKey: "" };
          },
        };
        forceCollect.set(innerCtx, PAGE_ARCHIVES);
        const result = await sandbox.run!({ code: pageScript(pages, previous), timeout_seconds: 120 }, innerCtx);
        if (result.isError) return { ...result, files: undefined };
        if (!hashes["pages-svg.zip"] || !hashes["pages-png.zip"])
          return { ...result, files: undefined, isError: true, text: "未收到完整的 SVG 和 PNG 压缩包，本次修改未生效。" };
        const files: OutputFile[] = [];
        for (const f of staged) files.push(await ctx.saveFile(f.bytes, f.name, f.mime));
        result.files = files;
        const serialized = JSON.stringify({ pages, hashes });
        ctx.draft?.set(PAGE_DRAFT, serialized);
        saveConversationPageDraft(scope, serialized);
        result.text += "\n如有校对改动，仅用 edits 提交差异，不要重写全部页面。无修改请直接回复，文件卡片会自动展示。";
        return result;
      } finally {
        renderingConvs.delete(scope);
      }
    },
  };
}

/// 每次运行前预先导入的常用标准库：模型常以为上一次调用的 import 还在（NameError: name 're' is not defined）
const PRELUDE = "import re, os, sys, json, math, csv, glob\n";

/// 加上预先导入的一行；from __future__ 必须在最前面，有它时不加
export function withPrelude(code: string): { code: string; offset: number } {
  return /^\s*from\s+__future__\s+import/m.test(code) ? { code, offset: 0 } : { code: PRELUDE + code, offset: 1 };
}

/// 报错里指向这次代码的行号减去预先导入的行，和模型写的代码对得上
export function shiftTraceback(stderr: string, offset: number): string {
  if (!offset) return stderr;
  return stderr.replace(/(File "[^"]*\/\.runs\/[^"]*\.py", line )(\d+)/g, (_, head: string, n: string) => head + Math.max(1, Number(n) - offset));
}

async function runPython(args: Record<string, unknown>, ctx: ToolContext, box: SandboxHandle): Promise<ToolOutput> {
  const code = argString(args, "code") ?? "";
  if (!code.trim()) throw new ToolError("缺少参数 code");
  const timeout = Math.min(MAX_TIMEOUT, Math.max(1, Math.round(argNumber(args, "timeout_seconds") ?? DEFAULT_TIMEOUT)));
  const requested = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === "string" && f.trim() !== "") : undefined;
  const notes: string[] = [];
  ctx.signal.throwIfAborted();

  // 统计：每次 run_python 记一条（外部 API 调用统计里的「Cloudflare 沙盒」）
  const stat = { start: Date.now(), prepMs: 0, cold: undefined as boolean | undefined, bytesIn: 0, bytesOut: 0, status: 0, error: null as string | null, scriptExitCode: null as number | null };
  try {
    return await runPythonInner();
  } catch (e) {
    if (!stat.error) { stat.status = ctx.signal.aborted ? 499 : 0; stat.error = errMsg(e).slice(0, 300); }
    throw e;
  } finally {
    const baseNote = stat.cold === undefined ? "run_python" : stat.cold ? "冷启动" : "热启动";
    const note = stat.scriptExitCode != null && stat.scriptExitCode !== 0 ? `${baseNote} · 脚本退出码 ${stat.scriptExitCode}` : baseNote;
    currentSink()?.record({
      ts: stat.start, kind: "sandbox", service: ctx.env.LOCAL_SANDBOX ? "Docker 沙盒" : "Cloudflare 沙盒", model: null, method: "RUN", host: "sandbox", path: "/run_python",
      status: stat.status, ok: stat.status === 200, ttfbMs: stat.prepMs, durationMs: Date.now() - stat.start,
      bytesIn: stat.bytesIn, bytesOut: stat.bytesOut, error: stat.error, inputTokens: null, outputTokens: null, cacheReadTokens: null,
      note,
    });
  }

  async function runPythonInner(): Promise<ToolOutput> {
    try {
      stat.cold = (await box.prepare()) ?? undefined;
      stat.prepMs = Date.now() - stat.start;
    } catch (e) {
      stat.error = `启动失败：${errMsg(e)}`.slice(0, 300);
      throw new ToolError(`代码沙箱启动失败：${errMsg(e)}`);
    }

    await ctx.prepareSandbox?.(box);
    ctx.signal.throwIfAborted();

    // 1. 复制附件到 input/（同名同大小的已经在里面就跳过）
    const { picks, missing } = pickAttachments(ctx.attachments(), requested);
    if (missing.length) notes.push(`未找到附件：${missing.join("、")}`);
    const existing = new Map((await box.listFiles(INPUT_DIR)).map((e) => [e.path, e.size]));
    const copied: string[] = [];
    for (const p of picks) {
      ctx.signal.throwIfAborted();
      const bytes = await ctx.readBlob(p.key);
      if (!bytes) { notes.push(`附件 ${p.attachment.filename} 的内容已不存在`); continue; }
      if (existing.get(p.name) !== bytes.byteLength) {
        await box.writeFile(`${INPUT_DIR}/${p.name}`, bytes);
        stat.bytesOut += bytes.byteLength;
      }
      copied.push(`input/${p.name}`);
    }

    // 2. 运行前记下 output/ 的状态，运行后对比找出新增、修改的文件
    const before = new Map((await box.listFiles(OUTPUT_DIR)).map((e) => [e.path, e]));
    const runId = crypto.randomUUID();
    const onAbort = () => { box.abort(runId).catch(() => undefined); };
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    let result: RunResult;
    try {
      const prepared = withPrelude(code);
      result = await box.runPython(runId, prepared.code, timeout);
      result = { ...result, stderr: shiftTraceback(result.stderr, prepared.offset) };
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
    }
    ctx.signal.throwIfAborted();

    // 3. 收集 output/ 里的新文件，存进 R2
    const after = result.timedOut ? [] : await box.listFiles(OUTPUT_DIR);
    const forced = forceCollect.get(ctx);
    const changed = after
      .filter((e) => {
        if (forced?.has(e.path)) return true;
        const b = before.get(e.path);
        return !b || b.size !== e.size || b.mtime !== e.mtime;
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    const files: OutputFile[] = [];
    const produced: string[] = [];
    for (const e of result.exitCode === 0 && !result.timedOut ? changed : []) {
      if (files.length >= MAX_OUTPUT_FILES) { notes.push(`output/ 里新文件超过 ${MAX_OUTPUT_FILES} 个，其余未发送：${changed.slice(changed.indexOf(e)).map((x) => x.path).join("、")}`); break; }
      if (e.size > MAX_OUTPUT_BYTES) { notes.push(`output/${e.path} 有 ${formatSize(e.size)}，超过 20 MB，未发送`); continue; }
      const bytes = await box.readFile(`${OUTPUT_DIR}/${e.path}`);
      stat.bytesIn += bytes.byteLength;
      const filename = cleanFilename(e.path.split("/").pop() || e.path);
      files.push(await ctx.saveFile(bytes, filename, mimeType(filename)));
      produced.push(`output/${e.path}（${formatSize(bytes.byteLength)}）`);
    }

    if (result.timedOut) {
      stat.status = 504;
      stat.error = `超时（${timeout} 秒）`;
    } else {
      stat.status = 200;
      stat.scriptExitCode = result.exitCode;
    }

    // 4. 组织返回给模型的文字
    const lines: string[] = [];
    if (result.timedOut) lines.push(`运行超时（${timeout} 秒），进程已终止。退出码：${result.exitCode}`);
    else lines.push(`退出码：${result.exitCode}${result.exitCode === 0 ? "（成功）" : "（出错）"}`);
    if (copied.length) lines.push(`输入文件：${copied.join("、")}`);
    lines.push("", "[stdout]", formatStdout(result) || "（无输出）");
    if (result.stderr.trim() || result.stderrBytes > 0) lines.push("", "[stderr]", formatStderr(result));
    lines.push("", produced.length ? `生成的文件（最终回复时发送同名文件的最新版）：\n${produced.map((p) => `- ${p}`).join("\n")}` : "没有生成新文件（要发给用户的文件请保存到 output/）");
    if (notes.length) lines.push("", ...notes.map((n) => `注意：${n}`));
    return { text: lines.join("\n"), files: files.length ? files : undefined, isError: result.exitCode !== 0 || result.timedOut };
  }
}

interface Pick { attachment: Attachment; key: string; name: string }

/// 选出要复制的附件：指定了文件名就按名字找，否则取对话里全部有原件（或提取文字）的附件；
/// 同名只留最新的，最多 10 个（取最新的）
export function pickAttachments(all: Attachment[], requested?: string[]): { picks: Pick[]; missing: string[] } {
  const missing: string[] = [];
  let chosen: Attachment[];
  if (requested?.length) {
    chosen = [];
    for (const want of requested) {
      const base = want.replace(/^.*\//, "").trim();
      const hit = [...all].reverse().find((a) => a.filename === base)
        ?? [...all].reverse().find((a) => a.filename.toLowerCase() === base.toLowerCase() || `${a.filename}.txt`.toLowerCase() === base.toLowerCase());
      if (hit && (hit.fileKey || hit.textKey)) chosen.push(hit);
      else missing.push(want);
    }
  } else {
    chosen = all.filter((a) => a.fileKey || a.textKey);
  }
  const byName = new Map<string, Pick>();
  for (const a of chosen) {
    const p = a.fileKey
      ? { attachment: a, key: a.fileKey, name: safeName(a.filename) }
      : { attachment: a, key: a.textKey!, name: textName(a) };
    byName.delete(p.name);
    byName.set(p.name, p);
  }
  return { picks: [...byName.values()].slice(-MAX_INPUT_FILES), missing };
}

/// 文件名去掉路径分隔符等，防止写到 input/ 外面
export function safeName(name: string): string {
  const s = (name || "").replace(/[\/\\\0]/g, "_").replace(/^\.+/, "").trim();
  return s.slice(0, 200) || "file";
}

/// 只有提取文字的附件：纯文本类的保持原名，其余加 .txt
function textName(a: Attachment): string {
  const n = safeName(a.filename);
  return a.kind === "text" && /\.(txt|csv|tsv|md|json|log)$/i.test(n) ? n : `${n}.txt`;
}

function formatStdout(r: RunResult): string {
  let s = r.stdout;
  if (s.length > STDOUT_CHARS) s = s.slice(0, STDOUT_CHARS);
  const shownBytes = new TextEncoder().encode(s).byteLength;
  if (r.stdoutBytes > shownBytes) s += `\n…[输出过长，只显示开头，共 ${formatSize(r.stdoutBytes)}]`;
  return truncate(s.trimEnd(), STDOUT_CHARS + 200);
}

function formatStderr(r: RunResult): string {
  let s = r.stderr;
  if (s.length > STDERR_CHARS) s = s.slice(-STDERR_CHARS);
  const shownBytes = new TextEncoder().encode(s).byteLength;
  if (r.stderrBytes > shownBytes) s = `…[前面省略，共 ${formatSize(r.stderrBytes)}]\n` + s;
  return s.trimEnd();
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
  pdf: "application/pdf",
  csv: "text/csv", tsv: "text/tab-separated-values", txt: "text/plain", md: "text/markdown", json: "application/json",
  html: "text/html", htm: "text/html", xml: "application/xml", log: "text/plain", py: "text/x-python",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip", gz: "application/gzip", parquet: "application/vnd.apache.parquet",
  mp4: "video/mp4", wav: "audio/wav", mp3: "audio/mpeg",
};

export function mimeType(filename: string): string {
  const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
  return MIME[ext] ?? "application/octet-stream";
}

const errMsg = (e: unknown) => (e as Error)?.message ?? String(e);
