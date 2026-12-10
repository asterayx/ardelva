// 「/」命令菜单：行首、空格或中文后面打「/」弹出，可以接着打字筛选（中文名、英文、拼音首字母都认），
// 回车插入标题、列表、表格、代码块、提示框、公式、Mermaid、查询块、附件、模板等。
// 也放在这里：插入表格、代码块（格式栏和「/」菜单共用）。
import { syntaxTree } from "@codemirror/language";
import { startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { newTable } from "../../../src/notes/table";
import type { ListKind } from "../../../src/notes/lists";
import { splitFrontmatterBlock } from "../../../src/notes/properties";
import { focusTableCell } from "./blocks";
import { toggleListCommand } from "./listCommands";
import { blockSpec, headingSpec } from "./format";
import { keys, lang, t } from "../../lib/i18n";

/// 在光标处（单独成段）插入一张空表格，直接编辑第一格
export function insertTable(view: EditorView) {
  const st = view.state;
  const l = st.doc.lineAt(st.selection.main.head);
  const md = newTable();
  // 单独成段：前后各空一行；表格后面放光标（表格本身显示成可编辑的样子，第一格进入编辑）
  const at = l.text.trim() ? l.to : l.from;
  const before = l.text.trim() ? "\n\n" : at > 0 && st.doc.sliceString(at - 2, at) !== "\n\n" && at > 1 ? "\n" : "";
  const after = st.doc.sliceString(at, at + 1) === "\n" ? "\n" : "\n\n";
  const insert = before + md + after;
  focusTableCell(md, 0, 0, true);
  view.dispatch({ changes: { from: at, to: l.text.trim() ? at : l.to, insert }, selection: { anchor: at + insert.length }, scrollIntoView: true, userEvent: "input.table" });
}

/// 在光标处插入代码块（选中了文字就把它放进代码块），光标放进去
export function insertCode(view: EditorView) {
  const st = view.state;
  const r = st.selection.main;
  if (!r.empty) {
    const a = st.doc.lineAt(r.from), b = st.doc.lineAt(r.to);
    const body = st.doc.sliceString(a.from, b.to);
    view.dispatch({ changes: { from: a.from, to: b.to, insert: "```\n" + body + "\n```" }, selection: { anchor: a.from + 4 + body.length }, scrollIntoView: true });
  } else {
    const l = st.doc.lineAt(r.head);
    const pre = l.text.trim() ? "\n" : "";
    const at = l.text.trim() ? l.to : l.from;
    view.dispatch({ changes: { from: at, to: l.text.trim() ? at : l.to, insert: pre + "```\n\n```" }, selection: { anchor: at + pre.length + 4 }, scrollIntoView: true });
  }
  view.focus();
}

/// 「/」菜单里要调编辑器外面的东西（选文件上传、模板、助理）
export interface SlashHost {
  attach?: (view: EditorView) => void;
  template?: () => void;
  ai?: (view: EditorView) => void;
}

interface SlashItem {
  label: string;
  /// 筛选用的别名：英文、拼音首字母等（小写）
  keys: string[];
  section: { name: string; rank: number };
  hint?: string;
  run: (view: EditorView, from: number, to: number) => void;
  /// 这台设备上能不能用（比如没有模板）
  when?: () => boolean;
}

/// 先去掉「/命令」，再执行
const after = (fn: (view: EditorView) => void) => (view: EditorView, from: number, to: number) => {
  view.dispatch({ changes: { from, to }, selection: { anchor: from } });
  fn(view);
  view.focus();
};
const block = (text: string, cursor?: number) => (view: EditorView, from: number, to: number) => {
  view.dispatch(blockSpec(view.state, from, to, text, cursor));
  view.focus();
};
const inline = (text: string, cursor: number, complete = false) => (view: EditorView, from: number, to: number) => {
  view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + cursor }, userEvent: "input" });
  view.focus();
  if (complete) startCompletion(view);
};
const list = (kind: ListKind) => after((v) => toggleListCommand(v, kind));
const heading = (level: number) => after((v) => v.dispatch(headingSpec(v.state, level)));

function items(host: SlashHost): SlashItem[] {
  const zh = lang === "zh";
  // 分组按 rank 排（不写的话按名字的字母顺序）
  const sBasic = { name: t("基础"), rank: 0 }, sInsert = { name: t("插入"), rank: 1 }, sQuery = { name: t("查询"), rank: 2 }, sMore = { name: t("其他"), rank: 3 };
  const calendar = zh ? "本周" : "this week";
  return [
    { label: t("正文"), keys: ["text", "paragraph", "p", "zw"], section: sBasic, hint: "⌘⌥0", run: heading(0) },
    { label: t("一级标题"), keys: ["h1", "heading1", "title", "bt", "yjbt"], section: sBasic, hint: "⌘⌥1", run: heading(1) },
    { label: t("二级标题"), keys: ["h2", "heading2", "bt", "ejbt"], section: sBasic, hint: "⌘⌥2", run: heading(2) },
    { label: t("三级标题"), keys: ["h3", "heading3", "bt", "sjbt"], section: sBasic, hint: "⌘⌥3", run: heading(3) },
    { label: t("无序列表"), keys: ["bullet", "list", "ul", "lb", "wxlb"], section: sBasic, hint: "-", run: list("bullet") },
    { label: t("有序列表"), keys: ["ordered", "numbered", "ol", "list", "yxlb", "bh"], section: sBasic, hint: "1.", run: list("ordered") },
    { label: t("待办"), keys: ["todo", "task", "checkbox", "db", "rw"], section: sBasic, hint: "- [ ]", run: list("todo") },
    { label: t("引用"), keys: ["quote", "blockquote", "yy"], section: sBasic, hint: ">", run: after((v) => {
      const l = v.state.doc.lineAt(v.state.selection.main.head);
      if (!l.text.startsWith("> ")) v.dispatch({ changes: { from: l.from, insert: "> " } });
    }) },
    { label: t("分隔线"), keys: ["divider", "hr", "line", "fgx"], section: sBasic, hint: "---", run: block("---\n", 4) },
    { label: t("表格"), keys: ["table", "bg"], section: sInsert, run: after(insertTable) },
    { label: t("代码块"), keys: ["code", "codeblock", "dmk", "dm"], section: sInsert, hint: "```", run: after(insertCode) },
    { label: t("提示框"), keys: ["callout", "note", "tip", "warning", "tsk", "gl"], section: sInsert, hint: "> [!note]", run: block("> [!note] ", 10) },
    { label: t("公式"), keys: ["math", "latex", "formula", "equation", "gs"], section: sInsert, hint: "$$", run: block("$$\n\n$$", 3) },
    { label: t("Mermaid 图"), keys: ["mermaid", "diagram", "flowchart", "chart", "lct", "tu"], section: sInsert, run: block("```mermaid\nflowchart TD\n  A --> B\n```", 33) },
    { label: t("链接笔记"), keys: ["link", "wikilink", "page", "lj", "ljbj"], section: sInsert, hint: "[[", run: inline("[[]]", 2, true) },
    { label: t("嵌入笔记"), keys: ["embed", "transclude", "qr", "qrbj"], section: sInsert, hint: "![[", run: inline("![[]]", 3, true) },
    { label: t("图片或文件"), keys: ["image", "file", "upload", "attach", "picture", "tp", "wj", "fj"], section: sInsert, run: after((v) => host.attach?.(v)), when: () => !!host.attach },
    { label: t("待办列表"), keys: ["tasks", "todo list", "query", "dblb", "cx"], section: sQuery, run: block("```tasks\nnot done\nsort by due\n```", 9) },
    { label: t("页面列表"), keys: ["pages", "query", "ymlb", "cx"], section: sQuery, run: block(`\`\`\`pages\n${zh ? "链接到" : "links"}: this\n\`\`\``, 9) },
    { label: t("日程"), keys: ["calendar", "events", "schedule", "rc", "rl"], section: sQuery, run: block(`\`\`\`calendar\n${calendar}\n\`\`\``, 12) },
    { label: t("模板"), keys: ["template", "mb"], section: sMore, run: after(() => host.template?.()), when: () => !!host.template },
    { label: t("让助理写"), keys: ["ai", "assistant", "write", "zl", "xz"], section: sMore, hint: "⌘J", run: after((v) => host.ai?.(v)), when: () => !!host.ai },
  ];
}

/// 「/」前面是什么字时才弹出菜单：行首、空白、中文和全角标点（避免网址、路径、日期 1/2 里的斜杠）
function canTrigger(prev: string): boolean {
  return prev === "" || /\s/.test(prev) || prev.charCodeAt(0) >= 0x2e80;
}

export function slashSource(host: () => SlashHost) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/\/[^\s/]{0,16}$/);
    if (!m) return null;
    const prev = ctx.state.sliceDoc(m.from - 1, m.from);
    if (!canTrigger(prev)) return null;
    // 代码、属性里不弹
    const fm = splitFrontmatterBlock(ctx.state.doc.toString());
    if (fm && m.from < fm.end) return null;
    for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(ctx.state).resolveInner(m.from, -1); n; n = n.parent) {
      if (/^(FencedCode|CodeBlock|InlineCode|CodeText|Table)$/.test(n.name)) return null;
    }
    const q = m.text.slice(1).toLowerCase();
    const h = host();
    const list = items(h).filter((it) => (!it.when || it.when()) && (!q || it.label.toLowerCase().includes(q) || it.keys.some((k) => k.startsWith(q))));
    if (!list.length) return null;
    return {
      from: m.from,
      filter: false,
      options: list.map((it, i): Completion => ({
        label: it.label,
        detail: it.hint && keys(it.hint),
        section: it.section,
        boost: -i,
        type: "slash",
        apply: (view, _c, from, to) => it.run(view, from, to),
      })),
    };
  };
}
