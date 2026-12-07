// 内置技能：随应用发布、在「设置 → 技能」里一键添加的技能。文件在这个文件夹里（pptx/、brand/），
// 构建时由 bundle.mjs 打包进 files.gen.ts。添加 = 把文件复制进用户的技能文件夹（和导入一样，之后用户可以自己改）；
// 有的技能还要一篇知识库页面（品牌规范），没有时建一篇模板，已有的不覆盖。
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
    id: "brand",
    folder: { zh: "品牌", en: "brand" },
    title: { zh: "品牌规范", en: "Brand guidelines" },
    description: {
      zh: "对外的 PPT、Word 文档、图表按公司的颜色、字体、Logo 和模板来做。品牌资料写在知识库的「品牌规范」页面（没有的话添加时建一篇模板，填上颜色、拖入 Logo 和模板文件即可）。",
      en: "Makes outward-facing decks, Word documents and charts follow your company's colors, fonts, logo and templates. The brand material lives on the \"Brand Guidelines\" page in your notes (created from a template when you add the skill: fill in the colors and drop in the logo and template files).",
    },
    sources: (lang) => ["brand/common/", `brand/${lang}/`],
    starter: {
      zh: { name: "品牌规范", src: "brand/starter/品牌规范.md" },
      en: { name: "Brand Guidelines", src: "brand/starter/Brand Guidelines.md" },
    },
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
