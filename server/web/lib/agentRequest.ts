// 页面里的按钮（比如随手记的「转成页面」）请助理侧栏做事：放一个请求，笔记页打开侧栏，侧栏发出去。
import { create } from "zustand";
import type { MessageContext } from "../../src/protocol";
import { t } from "./i18n";

export interface AgentRequest {
  seq: number;
  /// 哪篇笔记旁边的侧栏来处理
  noteId: string;
  prompt: string;
  /// 当作「选中的文字」带上
  selection?: string;
  output?: NonNullable<MessageContext["output"]>;
  /// 手帐里一条的「转成页面 / 并入… / 写成博客」：侧栏先让用户挑素材（同一次对话的几问、今天别的对话），再发出
  jot?: { kind: JotAction; text: string };
}

let lastSeq = 0;
export const useAgentRequest = create<{ req: AgentRequest | null; send(r: Omit<AgentRequest, "seq">): void; take(seq: number): boolean }>((set, get) => ({
  req: null,
  send: (r) => set({ req: { ...r, seq: ++lastSeq } }),
  /// 取走这个请求；已经被取走（或换了新的）返回 false，保证只发一次
  take: (seq) => { if (get().req?.seq !== seq) return false; set({ req: null }); return true; },
}));

/// 随手记一条的几种处理（发给助理的话）
export type JotAction = "page" | "merge" | "blog";
export const jotActions = (): { kind: JotAction; label: string; hint: string }[] => [
  { kind: "page", label: t("转成页面"), hint: t("整理成一篇独立页面（会议、人、项目、文档……），这里留下链接") },
  { kind: "merge", label: t("并入…"), hint: t("并入一篇已有页面（助理先找到那篇，请你确认）") },
  { kind: "blog", label: t("写成博客"), hint: t("保留你的口吻扩写成一篇博客") },
];

/// 手帐条目末尾已经加过的「→ [[页面]]」不算原话
const stripLinks = (s: string) => s.replace(/\s*→\s*\[\[[^\]]*\]\]/g, "").replace(/\s+/g, " ").trim();

export function jotPrompt(kind: JotAction, text: string): string {
  const item = t("「{text}」", { text: stripLinks(text).slice(0, 400) });
  switch (kind) {
    case "page":
      return t("把手帐里这条记录转成一篇独立页面：{item}\n按内容选合适的类型和模板（会议、人、组织、项目、文档、博客等），把能确定的信息整理进去，不确定的留空或标出来，不要编造；用 note_create 新建。然后用 note_edit 在手帐里这一条的末尾加上「→ [[新页面]]」，原文不删。", { item });
    case "merge":
      return t("把手帐里这条记录并入一篇已有页面：{item}\n先用 note_search 找最相关的页面（人、组织、项目、文档等），告诉我打算并入哪篇、放在哪一节、写成什么样，等我确认。确认后用 note_edit 写进去（注明日期和来源：今天的手帐），再在手帐里这一条的末尾加上「→ [[那篇]]」，原文不删。", { item });
    case "blog":
      return t("把手帐里这条记录写成一篇博客：{item}\n保留我的口吻和观点，只扩写和理顺，不要编造事实，需要我补充的地方用「（待补：…）」标出来。用 note_create 新建在「博客」文件夹，属性写 type: 博客、date: 今天；然后在手帐里这一条的末尾加上「→ [[新页面]]」。", { item });
  }
}

/// 挑了好几问当素材时发给助理的话：把挑中的几条都列出来，和用户看到的一致（每一条的问答由服务器附上）
export function jotPromptMany(kind: JotAction, items: { time: string | null; text: string }[]): string {
  const n = items.length;
  const list = items.map((x) => `- ${x.time ? x.time + " " : ""}${stripLinks(x.text).slice(0, 200)}`).join("\n");
  switch (kind) {
    case "page":
      return t("把手帐里这 {n} 条记录合起来转成一篇独立页面：\n{list}\n按内容选合适的类型和模板（会议、人、组织、项目、文档、博客等），把能确定的信息整理进去，不确定的留空或标出来，不要编造；用 note_create 新建，标题等内容写完再定：概括这几条合起来的核心问题或观点，不要照搬其中某一条的原话。然后用 note_edit 在手帐里这几条的末尾都加上「→ [[新页面]]」，原文不删。", { n, list });
    case "merge":
      return t("把手帐里这 {n} 条记录合起来并入一篇已有页面：\n{list}\n先用 note_search 找最相关的页面（人、组织、项目、文档等），告诉我打算并入哪篇、放在哪一节、写成什么样，等我确认。确认后用 note_edit 写进去（注明日期和来源：今天的手帐），再在手帐里这几条的末尾都加上「→ [[那篇]]」，原文不删。", { n, list });
    case "blog":
      return t("把手帐里这 {n} 条记录合起来写成一篇博客：\n{list}\n保留我的口吻和观点，只扩写和理顺，不要编造事实，需要我补充的地方用「（待补：…）」标出来。用 note_create 新建在「博客」文件夹，属性写 type: 博客、date: 今天，标题等内容写完再定：概括这几条合起来的核心问题或观点，不要照搬其中某一条的原话；然后在手帐里这几条的末尾都加上「→ [[新页面]]」。", { n, list });
  }
}
