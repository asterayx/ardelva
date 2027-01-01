import { type AgentToolDef, DelegateToClient, Schema, ToolError, argString } from "../tool";
import { type DocFonts, type ExportFormat, type Sheet, type Slide, exportFormats, makeFile, mimeTypes } from "../export";
import { renderPDF } from "../notes/pdf";
import { brandOf, withDefaultFonts } from "../notes/brand";

/// 文件大小，按 1000 进制（同 iOS ByteCountFormatter 的 .file 风格）
export function formatSize(n: number): string {
  if (n < 1000) return `${n} 字节`;
  if (n < 1000 ** 2) return `${Math.round(n / 1000)} KB`;
  if (n < 1000 ** 3) return `${(n / 1000 ** 2).toFixed(1)} MB`;
  return `${(n / 1000 ** 3).toFixed(2)} GB`;
}

/// 同 iOS 的 TextUtil.stringify
function stringify(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  try { return JSON.stringify(v); } catch { return "{}"; }
}

const isDict = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/// 取对象数组参数；任何一项不是对象时整体视为没有（同 Swift 的 as? [[String: Any]]）。
/// 模型偶尔把数组写成 JSON 字符串，这里顺便解析一下
function dictArray(v: unknown): Record<string, unknown>[] | undefined {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return undefined; }
  }
  if (!Array.isArray(v) || !v.every(isDict)) return undefined;
  return v;
}

/// 文件名里自己带的扩展名（模型常把「译文.md」整个写进 filename）：去掉它，免得变成「译文.md.txt」「译文.md.pdf」
function splitName(args: Record<string, unknown>): { stem: string; ext?: ExportFormat } {
  let stem = argString(args, "filename") ?? "文件";
  let ext: ExportFormat | undefined;
  for (;;) {
    const m = /^(.+)\.([a-z]+)$/i.exec(stem);
    const e = m?.[2].toLowerCase() === "markdown" ? "md" : m?.[2].toLowerCase();
    if (!m || !(exportFormats as string[]).includes(e!)) return { stem, ext };
    stem = m[1];
    ext = e as ExportFormat;
  }
}

const fileStem = (args: Record<string, unknown>) => splitName(args).stem;

/// 代码生成的文件：「译文.md.txt」「图.svg.txt」是多写了一层扩展名，按里面那个保存
export const cleanFilename = (name: string) => name.replace(/(\.(?:md|markdown|svg))\.txt$/i, "$1");

/// 设备确认生成后才清理对应草稿。若等待期间又追加了内容，保留新版本。
export function finishPdfDraft(drafts: Record<string, string>, args: Record<string, unknown>) {
  const key = fileStem(args) + ".pdf";
  if (drafts[key] && argString(args, "content")?.startsWith(drafts[key])) delete drafts[key];
}

export const createFileTool: AgentToolDef = {
  name: "create_file",
  description: `生成文件给用户：Word (docx)、Excel (xlsx)、PowerPoint (pptx)、PDF、Markdown、HTML、CSV、TXT、JSON、SVG。文件会以文件卡片的形式显示在对话中，用户可以预览、分享或保存。
- 用户指定了格式就只生成那些格式，不要换成别的格式，也不要另外附上没要的格式（要 md 就不要生成 PDF、HTML、Word 或 txt）。
- 生成的是对话里的附件，不进笔记库。用户说「md 文件」「.md」就是要文件，用 format: "md"。用户只说要 Markdown、文字稿、文档而没有说要文件、附件或下载时，有 note_create 就用 note_create 存成笔记，不要用这个工具生成 md / txt。
- docx / pdf / md：content 写完整的 Markdown（标题、列表、表格、粗体、链接都会转换）。
- svg：content 写完整的 <svg>…</svg> 源码，要有 viewBox，中文字体用 sans-serif。
- md 里配图：每张图先单独生成一个 svg 文件，md 里在原来的位置写 ![图的说明](图1.svg)，只写文件名，不带目录；预览 md 时会在原位显示。
- html：必须把正文放在 content 字符串里。普通文章用 Markdown，自定义布局（如九宫格卡片）用完整的 HTML 文档，包含内联样式，不要加代码围栏。只传文件名、标题或笔记名无法生成文件。
- xlsx：用 sheets 给出每个工作表的行（第一行是表头；以 = 开头的文本是公式，如 =SUM(B2:B10)）；也可以在 content 里写 Markdown 表格。
- pptx：用 slides 给出每页的标题和要点（第一页只有标题和副标题时作为封面）；也可以在 content 里用 ## 分页。
- csv / txt / json：content 原样写入（csv 也可以用 sheets）。
- 内容很长（大约超过 6000 字，例如整篇报告、中英对照的全文）时不要一次写完，否则会超出单次输出上限、调用失败：分几次调用，filename 和 format 相同，每次在 content 里写一段（在段落之间断开）并设 more: true；最后一次不带 more，这时才生成文件。`,
  schema: Schema.object({
    filename: Schema.string("文件名，不含扩展名，例如「2026 年度计划」"),
    format: Schema.enumString(exportFormats, "文件格式"),
    title: Schema.string("文档标题（写入文件属性），默认同文件名"),
    content: Schema.string("必填字符串，写实际正文。仅用 sheets、slides 或结束已有分段草稿时可传空字符串"),
    more: { type: "boolean", description: "内容太长、分几次写时设为 true：这一段 content 先存下，接着用同样的 filename 和 format 再调用写下一段；最后一段不带 more" },
    sheets: Schema.array({
      type: "object",
      properties: {
        name: Schema.string("工作表名"),
        rows: Schema.array(Schema.array({ type: "string" }, "一行的各个单元格"), "所有行，第一行为表头；数字可直接写"),
      },
      required: ["name", "rows"],
    }, "仅 xlsx/csv：工作表"),
    slides: Schema.array({
      type: "object",
      properties: {
        title: Schema.string("这一页的标题"),
        subtitle: Schema.string("副标题（封面用）"),
        bullets: Schema.array({ type: "string" }, "要点，行首两个空格表示下一级，可用 **粗体**"),
      },
      required: ["title"],
    }, "仅 pptx：每一页"),
  }, ["filename", "format", "content"]),
  where: "server",
  sideEffect: false,

  async run(args, ctx) {
    const fmtRaw = argString(args, "format")?.toLowerCase().replace(/^[. ]+|[. ]+$/g, "");
    const named = splitName(args);
    // 文件名写着 .md / .svg 等文字格式，格式却选了纯文本：按文件名来
    const fmt = fmtRaw === "markdown" ? "md"
      : fmtRaw === "txt" && ["md", "svg", "json", "csv"].includes(named.ext ?? "") ? named.ext : fmtRaw;
    if (!fmt || !(exportFormats as string[]).includes(fmt)) {
      throw new ToolError(`format 无效，可选：${exportFormats.join(", ")}`);
    }
    const format = fmt as ExportFormat;
    const name = named.stem;
    const title = argString(args, "title") ?? name;
    // 兼容模型把 HTML 正文放在 html 字段的调用，包括分段写入。
    const body = argString(args, "content") ?? "";
    const part = format === "html" && !body.trim() && typeof args.html === "string" ? args.html : body;
    // 分段写的长内容：先存下，最后一段到了再拼起来（存取都在第一个 await 之前，同一步里的几段按顺序拼）
    const draftKey = `${name}.${format}`;
    if (args.more === true || args.more === "true") {
      if (!part) throw new ToolError("more 为 true 时要在 content 里写这一段的内容。");
      if (!ctx.draft) throw new ToolError("这里不能分段写，请把内容精简后一次写完。");
      const all = joinParts(format, ctx.draft.get(draftKey), part);
      ctx.draft.set(draftKey, all);
      return { text: `已收到这一段（累计 ${all.length} 字），文件还没有生成。接着用同样的 filename 和 format 调用 create_file 写下一段；最后一段不带 more。` };
    }
    const earlier = ctx.draft?.get(draftKey) ?? "";
    const content = joinParts(format, earlier, part);
    const sheets: Sheet[] | undefined = dictArray(args.sheets)?.map((d) => {
      const rows = d.rows;
      return {
        name: argString(d, "name") ?? "Sheet",
        rows: Array.isArray(rows) && rows.every(Array.isArray) ? (rows as unknown[][]) : [],
      };
    });
    const slides: Slide[] | undefined = dictArray(args.slides)?.map((d) => {
      const subtitle = argString(d, "subtitle");
      return {
        title: argString(d, "title") ?? "",
        ...(subtitle !== undefined ? { subtitle } : {}),
        bullets: Array.isArray(d.bullets) ? d.bullets.map(stringify) : [],
      };
    });
    const structured = ((format === "xlsx" || format === "csv") && sheets?.length)
      || (format === "pptx" && slides?.length);
    if (!content.trim() && !structured) {
      const expected = format === "html" ? "在 content 字符串中写完整的 HTML 文档或 Markdown 正文"
        : format === "xlsx" || format === "csv" ? "提供 sheets 或 content"
        : format === "pptx" ? "提供 slides 或 content" : "在 content 字符串中写入正文";
      throw new ToolError(`缺少 ${format} 文件内容，未生成文件。请用相同的 filename 和 format 重新调用 create_file，${expected}。长文可分段传入，每段除最后一段外设 more: true。`);
    }
    // 已登记且可用的设备沿用委托流程，纯 Web 会话使用服务端排版。
    let pdf: Uint8Array | null = null;
    if (format === "pdf") {
      const tool = ctx.config?.clientTools?.find(t => t.name === "create_file");
      if (!ctx.config || (tool && (!tool.devices?.length || tool.devices.some(d => ctx.online?.(d.id))))) {
        throw new DelegateToClient("pdf", earlier || named.ext ? { ...args, filename: name, content } : undefined);
      }
      const deps = ctx.docDeps?.();
      if (deps) {
        const today = new Intl.DateTimeFormat("sv-SE", { timeZone: ctx.timeZone }).format(new Date());
        pdf = await renderPDF(deps, { title, md: content, path: name + ".md", updated: Date.now(), today }, [], ctx.timeZone);
      }
    }
    // 没有排版服务或设备时提供可下载的打印版，避免丢失全文或把 HTML 误标为 PDF。
    const output = format === "pdf" && !pdf ? "html" : format;
    // 仅显式请求 HTML 且提供完整网页时保留布局。Markdown 和 PDF 回退仍走转义排版。
    const webpage = format === "html" && /^\s*(?:<!doctype\s+html\s*>\s*)?<html[\s>]/i.test(content)
      && /<\/html>\s*$/i.test(content);
    const { bytes, mimeType } = webpage ? { bytes: new TextEncoder().encode(content), mimeType: mimeTypes.html }
      : pdf ? { bytes: pdf, mimeType: "application/pdf" }
      : makeFile(output, { title, content, sheets, slides, fonts: brandFonts(ctx.config?.settings) });
    ctx.signal?.throwIfAborted();
    const file = await ctx.saveFile(bytes, `${name}.${output}`, mimeType);
    // 完成持久化前保留草稿，且不清除保存期间收到的新内容。
    if (earlier && ctx.draft?.get(draftKey) === earlier) ctx.draft.set(draftKey, null);
    if (output !== format) return {
      text: `PDF 排版服务不可用，没有生成 PDF，改为生成了完整的 HTML 打印版「${file.filename}」。请告诉用户：下载后在浏览器打开，选择打印并另存为 PDF。不要说已生成 PDF，也不要写 PDF 的链接。`,
      files: [file],
    };
    return {
      text: `已生成「${file.filename}」（${formatSize(file.size)}）。文件卡片将在最终回复时显示，用户可以预览和分享。回复里写文件名即可，不要自己编下载链接或路径。`,
      files: [file],
    };
  },
};

/// 两段内容接起来：中间保证有一个换行（模型在段落之间断开，行尾的换行常被省掉）
function joinParts(format: ExportFormat, a: string, b: string): string {
  if (format === "txt" || format === "csv" || format === "json" || format === "svg") return a + b;
  if (!a || !b) return a + b;
  return a.endsWith("\n") || b.startsWith("\n") ? a + b : `${a}\n${b}`;
}

/// 设置里的品牌字体 → Word / PPT 的字体；没填的格子用默认字体规范（标题 Georgia、正文 Calibri，中文 Noto Sans CJK SC）
function brandFonts(settings: { brand?: unknown } | undefined): DocFonts {
  const f = withDefaultFonts(brandOf(settings)?.fonts);
  return { latin: f.body.latin, cjk: f.body.cjk, headLatin: f.heading.latin, headCjk: f.heading.cjk };
}
