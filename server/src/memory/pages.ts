// 知识缓存和页面修改建议用到的笔记操作：小节切分、小节哈希、把建议写进某一节。
// 记忆服务通过 MemoryNotes 访问笔记库（由 agent.ts 用 NotesService 实现，见 notesBridge），测试里用同一个实现。
import { parseStructure, findSection, findBlock } from "../notes/structure";
import { sha256Hex, baseName } from "../notes/paths";
import type { NoteLang } from "../notes/lang";

/// 记忆服务看到的一篇页面
export interface NotePage {
  id: string;
  path: string;
  title: string;
  rev: number;
  content: string;
  /// 规范的类型名（中文，例如「人」）；普通笔记为空串
  type: string;
  /// 类型的大类（「实体」等）；没有为 null
  category: string | null;
}

export interface MemoryNotes {
  get(id: string): NotePage | null;
  /// 路径或 [[名字]] → 页面（只认 Markdown，没删除的）
  resolve(ref: string): NotePage | null;
  /// 实体页（大类为「实体」）的清单：提取时给模型看、重建时全量提炼
  entityPages(): { id: string; path: string; title: string; type: string; headings: string[] }[];
  /// 按类型的模板新建页面（放在类型的默认文件夹），返回新页面
  create(type: string, title: string, beforeCommit?: () => void): Promise<NotePage>;
  /// 保存（baseRev 是读的时候的版本，期间被改过时由笔记库三方合并）
  save(id: string, path: string, baseRev: number, content: string, beforeCommit?: () => void): Promise<NotePage>;
  lang(): NoteLang;
}

export const isEntity = (p: Pick<NotePage, "category"> | null | undefined) => p?.category === "实体";

/// 页面在链接里的名字（[[名字#小节]]）
export const pageName = (path: string) => baseName(path);

/// 去掉属性块
export function bodyOf(md: string): string {
  const fm = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(md);
  return fm ? md.slice(fm[0].length) : md;
}

/// 某一节的原文：anchor 是标题文字或 ^块ID，空串是整篇（去掉属性）；小节不存在为 null
export function sectionText(md: string, anchor: string): string | null {
  const a = anchor.trim();
  if (!a) return bodyOf(md);
  if (a.startsWith("^")) return findBlock(md, a.slice(1))?.text ?? null;
  return findSection(md, a)?.text ?? null;
}

/// 小节哈希：规范化空白后 sha256 的前 16 位；小节不存在为 null
export async function sectionHash(md: string, anchor: string): Promise<string | null> {
  const t = sectionText(md, anchor);
  if (t === null) return null;
  return (await sha256Hex(t.replace(/\s+/g, " ").trim())).slice(0, 16);
}

/// 提炼的单位：页面的二级标题各是一节；没有二级标题时整篇算一节
export function pageAnchors(md: string): string[] {
  const hs = parseStructure(md).headings.filter((h) => h.level === 2).map((h) => h.text);
  return hs.length ? [...new Set(hs)] : [""];
}

/// 交给提炼模型的小节文字：去掉查询块（```pages、```tasks 是自动生成的列表，不是事实）
export function deriveInput(text: string): string {
  return text.replace(/^\s*(```|~~~)\s*(pages|tasks|query)\b[\s\S]*?^\s*\1\s*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

/// 把建议的文字写进页面的某一节。append：追加到这一节末尾（小节不存在时在页面末尾新建这一节）；
/// replace：替换这一节的正文（标题行保留；小节不存在时同 append）。返回新全文和这一节改前改后的样子
export function applyToSection(md: string, anchor: string, action: "append" | "replace", text: string): { content: string; before: string; after: string } {
  const add = text.trim();
  const a = anchor.trim();
  const joinEnd = (base: string, extra: string) => {
    const b = base.replace(/\s+$/, "");
    return (b ? b + "\n\n" : "") + extra + "\n";
  };
  if (!a) {
    const before = bodyOf(md).trim();
    const content = joinEnd(md, add);
    return { content, before, after: bodyOf(content).trim() };
  }
  if (a.startsWith("^")) {
    const b = findBlock(md, a.slice(1));
    if (b) {
      const replaced = action === "replace" ? `${add} ^${a.slice(1)}` : null;
      const content = replaced !== null
        ? md.slice(0, b.from) + replaced + md.slice(b.to)
        : md.slice(0, b.to) + "\n\n" + add + md.slice(b.to);
      return { content, before: b.text, after: replaced !== null ? add : `${b.text}\n\n${add}` };
    }
    const content = joinEnd(md, add);
    return { content, before: "", after: add };
  }
  const sec = findSection(md, a);
  if (!sec) {
    const block = `## ${a}\n\n${add}`;
    return { content: joinEnd(md, block), before: "", after: block };
  }
  const headLine = md.slice(sec.heading.from, sec.heading.to);
  const rest = md.slice(sec.from + sec.text.length, sec.to); // 这一节末尾的空白
  const tail = md.slice(sec.to);
  let after: string;
  if (action === "replace") {
    after = `${headLine}\n\n${add}`;
  } else {
    after = `${sec.text.replace(/\s+$/, "")}\n\n${add}`;
  }
  const sep = tail ? (rest.includes("\n\n") ? rest : "\n\n") : "\n";
  return { content: md.slice(0, sec.from) + after + sep + tail, before: sec.text, after };
}
