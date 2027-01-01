// 内置技能：随应用发布、在「知识库 → 技能」里一键添加的技能。文件在这个文件夹里（pptx/、docx/、xlsx/、pdf/、brand/、doc-coauthoring/、internal-comms/、skill-creator/、prospecting/、newsletter/），
// 构建时由 bundle.mjs 打包进 files.gen.ts。添加 = 把文件复制进用户的技能文件夹（和导入一样，之后用户可以自己改）；
// 有的技能还要一篇知识库页面（品牌规范：颜色、字体、Logo、文字规范和模板文件；填好后在设置里导入），没有时建一篇模板，已有的不覆盖。
import { BUILTIN_FILES } from "./files.gen";

export type BuiltinLang = "zh" | "en";

export interface BuiltinSkill {
  id: string;
  /// 装到技能文件夹下的哪个子文件夹（按账号语言）
  folder: Record<BuiltinLang, string>;
  title: Record<BuiltinLang, string>;
  description: Record<BuiltinLang, string>;
  /// 技能文件：bundle 里的前缀 → 装进技能文件夹后的相对路径（按语言选）
  sources: (lang: BuiltinLang) => string[];
  /// 技能需要的知识库页面（[[链接]] 的目标），没有时用模板新建
  starter?: Record<BuiltinLang, { name: string; src: string }>;
}

export const BUILTIN_SKILLS: BuiltinSkill[] = [
  {
    id: "pptx",
    folder: { zh: "pptx", en: "pptx" },
    title: { zh: "PPT 演示文稿", en: "PowerPoint decks" },
    description: {
      zh: "用 python-pptx 做和改 PPT：先定主题配色和字体，再用母版、版式和占位符搭页面，支持公司模板（.potx）、原生图表、表格和图片。自带检查脚本（文字溢出、超出页面、重叠、非主题色）和不依赖 PowerPoint 的预览渲染。改编自 Anthropic 的 pptx 技能（Apache 2.0）。",
      en: "Create and edit PowerPoint decks with python-pptx: theme colors and fonts first, then masters, layouts and placeholders; company templates (.potx), native charts, tables and images. Includes a deck checker (text overflow, off-slide shapes, overlaps, off-theme colors) and a preview renderer that needs no PowerPoint. Adapted from Anthropic's pptx skill (Apache 2.0).",
    },
    sources: () => ["pptx/"],
  },
  {
    id: "docx",
    folder: { zh: "docx", en: "docx" },
    title: { zh: "Word 文档", en: "Word documents" },
    description: {
      zh: "用 python-docx 做和改 Word 文档：先定样式（中文字体、标题、列表、表格），支持公司模板（.dotx）、目录和页码域、图片、页眉页脚、横向分节、批注和修订（带检查：每处改动都有修订标记）。自带文本提取和不依赖 Word 的分页预览渲染。改编自 Anthropic 的 docx 技能（Apache 2.0）。",
      en: "Create and edit Word documents with python-docx: styles first (East Asian fonts, headings, lists, tables), company templates (.dotx), table of contents and page-number fields, pictures, headers and footers, landscape sections, comments and tracked changes (with a check that every edit is tracked). Includes text extraction and a paged preview renderer that needs no Word. Adapted from Anthropic's docx skill (Apache 2.0).",
    },
    sources: () => ["docx/"],
  },
  {
    id: "xlsx",
    folder: { zh: "xlsx", en: "xlsx" },
    title: { zh: "Excel 表格", en: "Excel spreadsheets" },
    description: {
      zh: "用 openpyxl 做和改 Excel：公式而不是写死的数值、规范的格式和财务模型约定、表头样式、列宽、图表。自带公式检查（引用错误、#REF!/#DIV/0!、循环引用、公式列里混入的数值）和计算器，打开时自动重算，并能把工作表渲染成图片检查。改编自 Anthropic 的 xlsx 技能（Apache 2.0）。",
      en: "Create and edit Excel workbooks with openpyxl: live formulas instead of hardcoded values, consistent formatting and financial-model conventions, header styles, column widths, charts. Includes a formula checker (bad references, #REF!/#DIV/0!, circular references, hardcoded numbers in formula columns) with its own evaluator, full recalculation on open, and sheet previews as images. Adapted from Anthropic's xlsx skill (Apache 2.0).",
    },
    sources: () => ["xlsx/"],
  },
  {
    id: "pdf",
    folder: { zh: "pdf", en: "pdf" },
    title: { zh: "PDF 处理", en: "PDF tools" },
    description: {
      zh: "用 PyMuPDF 读取和处理 PDF：提取文字和表格、合并拆分旋转、水印和页码、加密解密、提取图片、扫描件 OCR（中文）、填写表单；用 HTML + CSS 经 Chromium 生成报告类 PDF，并把页面渲染成图片检查。改编自 Anthropic 的 pdf 技能（Apache 2.0）。",
      en: "Read and process PDFs with PyMuPDF: extract text and tables, merge, split and rotate, watermarks and page numbers, encrypt and decrypt, extract images, OCR scanned pages (including Chinese), fill forms; create report-style PDFs from HTML + CSS through Chromium, and render pages to images for checking. Adapted from Anthropic's pdf skill (Apache 2.0).",
    },
    sources: () => ["pdf/"],
  },
  {
    id: "brand",
    folder: { zh: "品牌", en: "brand" },
    title: { zh: "品牌规范", en: "Brand guidelines" },
    description: {
      zh: "对外的 PPT、Word 文档、Excel 表格、PDF 和图表按公司的颜色、字体、Logo 和模板来做。品牌色、字体、Logo、使用规则、文风和 PPT / Word / Excel 模板文件写在知识库的「品牌规范」页面（没有的话添加时建一篇模板）；填好后在「设置 → 品牌」点「从品牌规范页导入」，导出 PDF 和这个技能用的颜色、字体、Logo 以设置里保存的为准。",
      en: "Makes outward-facing decks, Word documents, spreadsheets, PDFs and charts follow your company's colors, fonts, logo and templates. Brand colors, fonts, logos, usage rules, tone of voice and PowerPoint / Word / Excel template files are written on the \"Brand Guidelines\" page in your notes (created from a template when you add the skill); once it is filled in, click \"Import from the Brand Guidelines page\" in Settings → Brand — Export PDF and this skill use the colors, fonts and logos saved in settings.",
    },
    sources: (lang) => ["brand/common/", `brand/${lang}/`],
    starter: {
      zh: { name: "品牌规范", src: "brand/starter/品牌规范.md" },
      en: { name: "Brand Guidelines", src: "brand/starter/Brand Guidelines.md" },
    },
  },
  {
    id: "doc-coauthoring",
    folder: { zh: "文档协作", en: "doc-coauthoring" },
    title: { zh: "文档协作", en: "Doc co-authoring" },
    description: {
      zh: "和你一起写方案、技术设计、需求文档、决策文档这类长文档：先把背景问清楚，再一节一节地头脑风暴、起草和修改，文档直接写在笔记里；最后用新对话做读者测试，看没有上下文的人能不能读懂。改编自 Anthropic 的 doc-coauthoring 技能（Apache 2.0）。",
      en: "Co-write long documents such as proposals, technical designs, PRDs and decision docs: gather the background first, then brainstorm, draft and refine section by section, with the document written straight into your notes; finally test it in a new conversation to see whether a reader without the context can follow it. Adapted from Anthropic's doc-coauthoring skill (Apache 2.0).",
    },
    sources: (lang) => ["doc-coauthoring/common/", `doc-coauthoring/${lang}/`],
  },
  {
    id: "internal-comms",
    folder: { zh: "内部沟通", en: "internal-comms" },
    title: { zh: "内部沟通", en: "Internal comms" },
    description: {
      zh: "写团队周报（进展 / 计划 / 问题）、给领导的汇报、全员通讯、FAQ 答疑、事故通报和复盘、内部通知。先从笔记、手帐、待办、日历和邮件里收集这段时间的事；知识库里有团队自己的格式或以前写过的就照着写。改编自 Anthropic 的 internal-comms 技能（Apache 2.0）。",
      en: "Write team weekly updates (progress / plans / problems), status reports for leadership, company newsletters, FAQs, incident reports and post-mortems, and internal notices. Gathers what happened from your notes, journal, tasks, calendar and mail first, and follows your team's own format or earlier updates when they are in your notes. Adapted from Anthropic's internal-comms skill (Apache 2.0).",
    },
    sources: (lang) => ["internal-comms/common/", `internal-comms/${lang}/`],
  },
  {
    id: "skill-creator",
    folder: { zh: "技能创建", en: "skill-creator" },
    title: { zh: "技能创建", en: "Skill creator" },
    description: {
      zh: "让助理帮你做新技能、改已有的技能：问清楚要做什么、什么时候用，写好 SKILL.md 存进技能文件夹（带脚本的打包成 zip 导入），给出测试用的请求，按试用结果反复改进，并检查说明写得够不够让助理想到用它。改编自 Anthropic 的 skill-creator 技能（Apache 2.0）。",
      en: "Have the assistant create new skills and improve existing ones: it asks what the skill should do and when to use it, writes the SKILL.md into your Skills folder (skills with scripts are packaged as a zip to import), suggests test requests, refines the skill from how they go, and checks the description is clear enough for the assistant to pick it up. Adapted from Anthropic's skill-creator skill (Apache 2.0).",
    },
    sources: (lang) => ["skill-creator/common/", `skill-creator/${lang}/`],
  },
  {
    id: "prospecting",
    folder: { zh: "客户开发", en: "prospecting" },
    title: { zh: "客户开发", en: "Prospecting" },
    description: { zh: "发现目标客户、核实工作邮箱，结合产品笔记按表格行撰写开发信。", en: "Find prospects, check work emails and draft tailored outreach from table rows and product notes." },
    sources: lang => [`prospecting/${lang}/`],
  },
  {
    id: "newsletter",
    folder: { zh: "新闻邮件", en: "newsletter" },
    title: { zh: "新闻邮件", en: "Newsletter" },
    description: { zh: "根据知识库起草 Newsletter，准备订阅分群、校样和投递复盘。", en: "Draft newsletters from notes, prepare subscriber segments, review proofs and measure results." },
    sources: lang => [`newsletter/${lang}/`],
  },
  {
    id: "ardelva-guide",
    folder: { zh: "助理指南", en: "ardelva-guide" },
    title: { zh: "助理指南", en: "Ardelva guide" },
    description: {
      zh: "让助理准确回答关于 Ardelva 自身功能、执行模式（默认 / 只读规划 / 写前确认）、知识库与表格、技能、代码沙盒、审批与设备工具的使用与排查问题。",
      en: "Helps the assistant accurately answer questions about Ardelva's own features, execution modes (Default / Plan / Confirm), knowledge base & tables, skills, sandbox, approvals, and device tools.",
    },
    sources: (lang) => [`ardelva-guide/${lang}/`],
  },
];

export function builtinSkill(id: string): BuiltinSkill | undefined {
  return BUILTIN_SKILLS.find((s) => s.id === id);
}

function bytesOf(v: { text?: string; b64?: string }): Uint8Array {
  if (v.text !== undefined) return new TextEncoder().encode(v.text);
  const bin = atob(v.b64 ?? "");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/// 技能的文件（相对技能文件夹的路径 → 内容）
export function builtinFiles(skill: BuiltinSkill, lang: BuiltinLang): { rel: string; data: Uint8Array }[] {
  const out: { rel: string; data: Uint8Array }[] = [];
  for (const prefix of skill.sources(lang)) {
    for (const [k, v] of Object.entries(BUILTIN_FILES)) {
      if (k.startsWith(prefix)) out.push({ rel: k.slice(prefix.length), data: bytesOf(v) });
    }
  }
  return out;
}

export function builtinText(path: string): string | null {
  return BUILTIN_FILES[path]?.text ?? null;
}
