// 页面修改建议就地显示：记忆从对话里提取的事实（「李经理负责售后」），建议写进这一页的某一节。
// 打开页面时，在它要改的地方插一块（CodeMirror 的块装饰）：追加的放在那一节正文后面，改写的放在标题下面并把原来的正文标成要删掉；
// 那一节已经不在了的放在页面最上面并说明。每块显示差异和「接受 / 修改 / 忽略」，不打断编辑。
// 位置按编辑器里的当前内容现找（和服务器的 applyToSection 用同一套小节切分），差异是服务器按页面当前内容算的预览。
import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { findBlock, findSection } from "../../../src/notes/structure";
import { splitFrontmatterBlock } from "../../../src/notes/properties";
import type { PendingOp } from "../../../src/memory/model";
import { compactDiff, lineDiff } from "../../lib/linediff";
import { lang, t } from "../../lib/i18n";

export interface SuggestionActions {
  accept(id: string): Promise<void>;
  reject(id: string): Promise<void>;
  edit(id: string, patch: { text: string; action: "append" | "replace" }): Promise<void>;
}

/// 换成这一组建议（服务器拉来的）
export const setSuggestions = StateEffect.define<PendingOp[]>();

interface Placement { pos: number; side: 1 | -1; top: boolean; old?: { from: number; to: number } }

/// 建议在编辑器当前内容里的位置；找不到小节时放在最上面（top）
export function placeSuggestion(doc: string, s: PendingOp): Placement {
  const p = s.page!;
  const start = Math.min(splitFrontmatterBlock(doc)?.end ?? 0, doc.length);
  const top: Placement = { pos: start, side: -1, top: true };
  const a = p.anchor.trim();
  if (s.preview?.anchorMissing) return top;
  if (!a) return { pos: doc.length, side: 1, top: false };
  if (a.startsWith("^")) {
    const b = findBlock(doc, a.slice(1));
    if (!b) return top;
    return p.action === "replace" ? { pos: b.from, side: -1, top: false, old: { from: b.from, to: b.to } } : { pos: b.to, side: 1, top: false };
  }
  const sec = findSection(doc, a);
  if (!sec || sec.from < start) return top;
  const end = sec.from + sec.text.length;
  if (p.action === "replace") {
    // 放在标题下面；原来的正文标成要替换掉
    let from = sec.heading.to;
    while (from < end && /\s/.test(doc[from])) from++;
    return { pos: sec.heading.to, side: 1, top: false, old: end > from ? { from, to: end } : undefined };
  }
  return { pos: end, side: 1, top: false };
}

class SuggestionWidget extends WidgetType {
  constructor(readonly s: PendingOp, readonly top: boolean, readonly actions: SuggestionActions) { super(); }

  eq(o: SuggestionWidget) {
    const a = this.s, b = o.s;
    return a.id === b.id && this.top === o.top && a.page?.text === b.page?.text && a.page?.action === b.page?.action
      && a.preview?.before === b.preview?.before && a.preview?.after === b.preview?.after && a.preview?.error === b.preview?.error;
  }

  ignoreEvent() { return true; }

  toDOM() {
    const s = this.s, p = s.page!, pv = s.preview;
    const el = (tag: string, cls?: string, text?: string) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const root = el("div", "cm-suggest");
    root.contentEditable = "false";
    const head = el("div", "cm-suggest-head");
    const name = p.anchor.replace(/^\^/, "");
    const where = name ? (lang === "zh" ? `「${name}」` : `“${name}”`) : "";
    head.append(el("b", undefined, t("记忆建议")), el("span", undefined,
      p.action === "replace" ? (where ? t("改写{where}这一节", { where }) : t("改写页面")) : (where ? t("追加到{where}", { where }) : t("追加到页面末尾"))));
    if (p.from) head.append(el("span", "cm-suggest-from", t("来自对话「{title}」", { title: p.from })));
    root.append(head);
    if (this.top && p.anchor) {
      root.append(el("div", "cm-suggest-note", pv?.anchorMissing || !pv
        ? t("这一页已经没有「{name}」这一节了，接受后会在页面末尾新建这一节。", { name: p.anchor.replace(/^\^/, "") })
        : t("在编辑器里没找到「{name}」这一节（可能刚改了标题），接受时按服务器上的页面写入。", { name: p.anchor.replace(/^\^/, "") })));
    }
    if (p.reason) root.append(el("div", "cm-suggest-note", p.reason));

    const body = el("div");
    const showDiff = () => {
      body.replaceChildren();
      if (!pv) return;
      const diff = el("div", "ai-diff cm-suggest-diff");
      for (const d of compactDiff(lineDiff(pv.before, pv.after), 1)) {
        if (d.kind === "skip") { diff.append(el("div", "ai-diff-skip", `⋯ ${t("{n} 行没变", { n: d.count })}`)); continue; }
        const line = el("div", `ai-diff-line ${d.kind}`);
        line.append(el("span", undefined, d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "), document.createTextNode(d.text || " "));
        diff.append(line);
      }
      body.append(diff);
    };
    showDiff();
    root.append(body);

    const err = el("div", "error-text cm-suggest-error");
    if (pv?.error) err.textContent = pv.error;
    const bar = el("div", "cm-suggest-actions");
    const btn = (label: string, cls: string, run: () => Promise<void>) => {
      const b = el("button", `btn sm ${cls}`, label) as HTMLButtonElement;
      b.type = "button";
      b.onmousedown = (e) => e.preventDefault(); // 不抢编辑器的焦点
      b.onclick = async () => {
        bar.querySelectorAll("button").forEach((x) => { (x as HTMLButtonElement).disabled = true; });
        err.textContent = "";
        try { await run(); } catch (e) { err.textContent = e instanceof Error ? e.message : String(e); }
        if (root.isConnected) bar.querySelectorAll("button").forEach((x) => { (x as HTMLButtonElement).disabled = false; });
      };
      return b;
    };
    const normal = () => {
      bar.replaceChildren(
        btn(t("接受"), "primary", () => this.actions.accept(s.id)),
        btn(lang === "zh" ? "修改" : t("编辑"), "ghost", async () => edit()),
        btn(t("忽略"), "ghost", () => this.actions.reject(s.id)),
      );
      if (pv?.error) (bar.firstChild as HTMLButtonElement).disabled = true;
    };
    const edit = () => {
      body.replaceChildren();
      const ta = el("textarea", "textarea mono cm-suggest-text") as HTMLTextAreaElement;
      ta.value = p.text;
      ta.rows = Math.min(8, Math.max(2, p.text.split("\n").length + 1));
      const sel = el("select", "select") as HTMLSelectElement;
      for (const [v, label] of [["append", t("追加到这一节末尾")], ["replace", t("替换这一节的正文")]] as const) {
        const o = el("option", undefined, label) as HTMLOptionElement;
        o.value = v;
        o.selected = p.action === v;
        sel.append(o);
      }
      body.append(ta, sel);
      bar.replaceChildren(
        btn(t("更新预览"), "primary", async () => {
          if (!ta.value.trim()) return;
          await this.actions.edit(s.id, { text: ta.value, action: sel.value === "replace" ? "replace" : "append" });
        }),
        btn(t("取消"), "ghost", async () => { showDiff(); normal(); }),
      );
      setTimeout(() => ta.focus(), 0);
    };
    normal();
    root.append(bar, err);
    return root;
  }
}

function build(state: EditorState, list: PendingOp[], actions: SuggestionActions): DecorationSet {
  if (!list.length) return Decoration.none;
  const doc = state.doc.toString();
  const out: Range<Decoration>[] = [];
  for (const s of list) {
    if (!s.page) continue;
    const pl = placeSuggestion(doc, s);
    out.push(Decoration.widget({ widget: new SuggestionWidget(s, pl.top, actions), block: true, side: pl.side }).range(Math.min(pl.pos, doc.length)));
    if (pl.old) {
      const a = state.doc.lineAt(pl.old.from).number, b = state.doc.lineAt(pl.old.to).number;
      for (let i = a; i <= b; i++) out.push(Decoration.line({ class: "cm-suggest-old" }).range(state.doc.line(i).from));
    }
  }
  return Decoration.set(out, true);
}

/// 编辑器扩展：用 setSuggestions 放进建议；内容变了重新找位置
export function suggestionsExtension(actions: SuggestionActions): Extension {
  const field = StateField.define<{ list: PendingOp[]; deco: DecorationSet }>({
    create: () => ({ list: [], deco: Decoration.none }),
    update(v, tr) {
      let list = v.list;
      for (const e of tr.effects) if (e.is(setSuggestions)) list = e.value;
      if (list === v.list && !tr.docChanged) return v;
      return { list, deco: build(tr.state, list, actions) };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });
  return field;
}
