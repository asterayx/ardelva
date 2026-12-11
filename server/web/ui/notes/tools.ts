// 笔记编辑器的两排按钮，网页和 App 共用这一份：
// - 编辑栏（formatTools）：网页在笔记上方 / 手机网页在底部（Notes.tsx 的 FormatBar），App 在键盘上方（WebNoteEditor.swift 向内置编辑器要这份清单）。
//   只放打字时随手要用的；加粗等在选中文字后的格式条里，编号列表、表格、代码块、标签、模板用「/」插入。
// - 选中文字后的格式（selectionTools）：网页是浮在选区上方的格式条（selectionBar.ts），App 加在系统的选中菜单里。
// App 一侧只按 id 调回来（window.ardelva.tool / selTool，见 embed/editor.tsx），按钮的名字、顺序、做什么都在这里。
import { EditorView } from "@codemirror/view";
import { undo, redo } from "@codemirror/commands";
import {
  Brackets, CalendarClock, Heading, IndentDecrease, IndentIncrease, List, ListChecks, Paperclip, Redo2, Sparkles, Undo2, type LucideIcon,
} from "lucide-react";
import { keys, t } from "../../lib/i18n";
import { linkSpec, toggleMarkSpec } from "./format";
import { indentListCommand } from "./listCommands";
import type { EditorHandle } from "./NoteEditor";

/// 按钮做事时需要的东西：编辑器，和各端自己的几件事（选附件、打开助理、日期选择器挨着哪里弹出）
export interface ToolContext {
  h: EditorHandle;
  /// 点的按钮（网页）；App 里没有，日期选择器挨着光标弹出
  anchor?: HTMLElement;
  attach: () => void;
  ai: () => void;
}

export interface ToolMenuItem { label: string; keys?: string; cls?: string; run: (c: ToolContext) => void }

export interface Tool {
  id: string;
  label: string;
  icon: LucideIcon;
  /// App 里用的 SF Symbols 图标名
  sf: string;
  /// main：左边一组；hist：右边的撤销、助理、重做
  group: "main" | "hist";
  /// 只在触屏上有（手机键盘没有 Tab 键）
  touch?: boolean;
  /// 点了弹出一个小菜单（标题：正文 / 一到三级）
  menu?: ToolMenuItem[];
  run?: (c: ToolContext) => void;
}

/// 不在列表里时整行加 / 减两个空格
function indent(view: EditorView, dir: 1 | -1) {
  if (indentListCommand(dir)(view)) return;
  const l = view.state.doc.lineAt(view.state.selection.main.head);
  if (dir > 0) view.dispatch({ changes: { from: l.from, insert: "  " } });
  else {
    const n = /^ {1,2}|^\t/.exec(l.text)?.[0].length ?? 0;
    if (n) view.dispatch({ changes: { from: l.from, to: l.from + n } });
  }
  view.focus();
}

export function formatTools(): Tool[] {
  const heading = (n: number): ToolMenuItem["run"] => (c) => c.h.heading(n);
  return [
    {
      id: "heading", label: t("标题"), icon: Heading, sf: "textformat.size", group: "main",
      menu: [
        { label: t("正文"), keys: keys("⌘⌥0"), cls: "h0", run: heading(0) },
        { label: t("一级标题"), keys: keys("⌘⌥1"), cls: "h1", run: heading(1) },
        { label: t("二级标题"), keys: keys("⌘⌥2"), cls: "h2", run: heading(2) },
        { label: t("三级标题"), keys: keys("⌘⌥3"), cls: "h3", run: heading(3) },
      ],
    },
    { id: "list", label: t("列表"), icon: List, sf: "list.bullet", group: "main", run: (c) => c.h.list("bullet") },
    { id: "todo", label: t("待办"), icon: ListChecks, sf: "checklist", group: "main", run: (c) => c.h.list("todo") },
    { id: "due", label: t("到期日（也可以在待办里输入 @明天）"), icon: CalendarClock, sf: "calendar.badge.clock", group: "main", run: (c) => c.h.setDue(c.anchor ?? cursorAnchor(c.h)) },
    { id: "link", label: t("链接笔记"), icon: Brackets, sf: "link", group: "main", run: (c) => c.h.wrap("[[", "]]") },
    { id: "attach", label: t("插入图片或文件"), icon: Paperclip, sf: "paperclip", group: "main", run: (c) => c.attach() },
    { id: "outdent", label: t("减少缩进"), icon: IndentDecrease, sf: "decrease.indent", group: "main", touch: true, run: (c) => { if (c.h.view) indent(c.h.view, -1); } },
    { id: "indent", label: t("缩进"), icon: IndentIncrease, sf: "increase.indent", group: "main", touch: true, run: (c) => { if (c.h.view) indent(c.h.view, 1); } },
    { id: "undo", label: t("撤销（⌘Z）"), icon: Undo2, sf: "arrow.uturn.backward", group: "hist", run: (c) => { if (c.h.view) undo(c.h.view); } },
    { id: "ai", label: t("助理（⌘J）：问这篇，或让它写在选中的地方 / 光标处"), icon: Sparkles, sf: "sparkles", group: "hist", run: (c) => c.ai() },
    { id: "redo", label: t("重做（⇧⌘Z）"), icon: Redo2, sf: "arrow.uturn.forward", group: "hist", run: (c) => { if (c.h.view) redo(c.h.view); } },
  ];
}

/// App 里没有点的按钮：日期选择器挨着光标弹出
function cursorAnchor(h: EditorHandle): HTMLElement {
  const view = h.view;
  const at = view?.coordsAtPos(view.state.selection.main.head);
  const anchor = document.createElement("div");
  Object.assign(anchor.style, { position: "fixed", left: `${at?.left ?? 20}px`, top: `${at?.top ?? 80}px`, width: "1px", height: `${at ? at.bottom - at.top : 16}px` });
  document.body.appendChild(anchor);
  setTimeout(() => anchor.remove(), 1000);
  return anchor;
}

export interface SelectionTool { id: string; label: string; text: string; cls: string; sf: string; run: (view: EditorView) => void }

/// 选中文字后的格式；ai：「问助理」做什么（不给就没有这一项）
export function selectionTools(ai?: (view: EditorView) => void): SelectionTool[] {
  const mark = (m: string) => (v: EditorView) => v.dispatch(toggleMarkSpec(v.state, m));
  const list: SelectionTool[] = [
    { id: "bold", label: t("加粗（⌘B）"), text: "B", cls: "b", sf: "bold", run: mark("**") },
    { id: "italic", label: t("斜体（⌘I）"), text: "I", cls: "i", sf: "italic", run: mark("*") },
    { id: "strike", label: t("删除线（⇧⌘X）"), text: "S", cls: "s", sf: "strikethrough", run: mark("~~") },
    { id: "highlight", label: t("高亮（⇧⌘H）"), text: "H", cls: "h", sf: "highlighter", run: mark("==") },
    { id: "code", label: t("行内代码（⌘E）"), text: "</>", cls: "c", sf: "chevron.left.forwardslash.chevron.right", run: mark("`") },
    { id: "link", label: t("链接（⌘K）"), text: "🔗", cls: "l", sf: "link", run: (v) => v.dispatch(linkSpec(v.state)) },
  ];
  if (ai) list.push({ id: "ai", label: t("问助理（⌘J）"), text: "✦ " + t("助理"), cls: "ai", sf: "sparkles", run: ai });
  return list;
}

/// 给 App 用的名字：去掉末尾括号里的快捷键和说明（「加粗（⌘B）」→「加粗」，"Bold (⌘B)" → "Bold"）
export function plainLabel(label: string): string {
  return label.split(/\s*[（(]|[：:]\s*/)[0].trim() || label;
}
