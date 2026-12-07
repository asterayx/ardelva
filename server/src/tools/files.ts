import { type AgentToolDef, DelegateToClient, Schema, ToolError, argString } from "../tool";
import { type DocFonts, type ExportFormat, type Sheet, type Slide, exportFormats, makeFile } from "../export";
import { brandOf } from "../notes/brand";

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

export const createFileTool: AgentToolDef = {
  name: "create_file",
  description: `生成文件给用户：Word (docx)、Excel (xlsx)、PowerPoint (pptx)、PDF、Markdown、HTML、CSV、TXT、JSON。文件会以文件卡片的形式显示在对话中，用户可以预览、分享或保存。
- docx / pdf / html / md：content 写完整的 Markdown（标题、列表、表格、粗体、链接都会转换）。
- xlsx：用 sheets 给出每个工作表的行（第一行是表头；以 = 开头的文本是公式，如 =SUM(B2:B10)）；也可以在 content 里写 Markdown 表格。
- pptx：用 slides 给出每页的标题和要点（第一页只有标题和副标题时作为封面）；也可以在 content 里用 ## 分页。
- csv / txt / json：content 原样写入（csv 也可以用 sheets）。`,
  schema: Schema.object({
    filename: Schema.string("文件名，不含扩展名，例如「2026 年度计划」"),
    format: Schema.enumString(exportFormats, "文件格式"),
    title: Schema.string("文档标题（写入文件属性），默认同文件名"),
    content: Schema.string("正文，通常是 Markdown"),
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
  }, ["filename", "format"]),
  where: "server",
  sideEffect: false,

  async run(args, ctx) {
    const fmtRaw = argString(args, "format")?.toLowerCase().replace(/^[. ]+|[. ]+$/g, "");
    const fmt = fmtRaw === "markdown" ? "md" : fmtRaw;
    if (!fmt || !(exportFormats as string[]).includes(fmt)) {
      throw new ToolError(`format 无效，可选：${exportFormats.join(", ")}`);
    }
    const format = fmt as ExportFormat;
    let name = argString(args, "filename") ?? "文件";
    // 去掉模型自己带上的同名扩展名
    const dot = name.lastIndexOf(".");
    if (dot > 0 && name.slice(dot + 1).toLowerCase() === format) name = name.slice(0, dot);
    const title = argString(args, "title") ?? name;
    const content = argString(args, "content") ?? "";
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
    if (content === "" && (sheets ?? []).length === 0 && (slides ?? []).length === 0) {
      throw new ToolError("没有内容：请提供 content，或者 sheets / slides。");
    }
    // PDF 在手机上用系统排版引擎生成
    if (format === "pdf") throw new DelegateToClient("pdf");

    // 字体跟「设置 → 品牌」（和品牌技能一样，有资料就用，不看导出 PDF 的开关）
    const { bytes, mimeType } = makeFile(format, { title, content, sheets, slides, fonts: brandFonts(ctx.config?.settings) });
    const file = await ctx.saveFile(bytes, `${name}.${format}`, mimeType);
    return {
      text: `已生成「${file.filename}」（${formatSize(file.size)}）。文件卡片已显示在对话中，用户可以预览和分享。`,
      files: [file],
    };
  },
};

/// 设置里的品牌字体 → Word / PPT 的字体；没填时为 undefined（用默认的 Calibri + 微软雅黑）
function brandFonts(settings: { brand?: unknown } | undefined): DocFonts | undefined {
  const f = brandOf(settings)?.fonts;
  if (!f?.body && !f?.heading) return undefined;
  const body = f.body ?? f.heading, head = f.heading ?? f.body;
  const out: DocFonts = {};
  if (body?.latin) out.latin = body.latin;
  if (body?.cjk) out.cjk = body.cjk;
  if (head?.latin) out.headLatin = head.latin;
  if (head?.cjk) out.headCjk = head.cjk;
  return out;
}
