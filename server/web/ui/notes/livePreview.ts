// CodeMirror 6 的「实时预览」（类似 Obsidian）：光标不在的那几行隐藏 Markdown 标记，
// 显示成排好版的样子（标题变大、粗体斜体、链接、引用、列表圆点、勾选框、分隔线、图片）；
// 光标移到哪一行，那一行就露出原文可以直接改。[[双链]] 显示成可点的链接，![[图片]] 直接显示图片。
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";

export interface LiveOptions {
  /// 点了 [[双链]] 或指向笔记的链接
  openLink(target: string): void;
  /// 链接目标是否存在（不存在的显示成虚线，点了新建）
  exists(target: string): boolean;
  /// 图片：返回可以放进 <img> 的地址（附件需要带登录信息下载，所以是异步的）
  imageURL(target: string): Promise<string | null> | null;
}

const hidden = Decoration.replace({});

class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement("span"); s.className = "cm-bullet"; s.textContent = "•"; return s; }
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) { super(); }
  eq(o: CheckboxWidget) { return o.checked === this.checked && o.pos === this.pos; }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-task";
    box.checked = this.checked;
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", () => {
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? " " : "x" } });
    });
    return box;
  }
  ignoreEvent() { return false; }
}

class LinkWidget extends WidgetType {
  constructor(readonly label: string, readonly target: string, readonly missing: boolean, readonly open: (t: string) => void) { super(); }
  eq(o: LinkWidget) { return o.label === this.label && o.target === this.target && o.missing === this.missing; }
  toDOM() {
    const a = document.createElement("a");
    a.className = `cm-wikilink-w${this.missing ? " missing" : ""}`;
    a.textContent = this.label;
    a.title = this.missing ? `「${this.target}」还不存在，点击新建` : this.target;
    a.addEventListener("mousedown", (e) => e.preventDefault());
    a.addEventListener("click", (e) => { e.preventDefault(); this.open(this.target); });
    return a;
  }
  ignoreEvent() { return false; }
}

class ImageWidget extends WidgetType {
  constructor(readonly target: string, readonly alt: string, readonly src: Promise<string | null> | null) { super(); }
  eq(o: ImageWidget) { return o.target === this.target && o.alt === this.alt; }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-image";
    if (!this.src) { wrap.textContent = `🖼 ${this.alt || this.target}（找不到）`; wrap.classList.add("missing"); return wrap; }
    const img = document.createElement("img");
    img.alt = this.alt;
    wrap.appendChild(img);
    void this.src.then((u) => { if (u) img.src = u; else { wrap.textContent = `🖼 ${this.target}（找不到）`; wrap.classList.add("missing"); } }).catch(() => undefined);
    return wrap;
  }
  ignoreEvent() { return true; }
}

class HrWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement("span"); s.className = "cm-hr-w"; return s; }
}

/// 选区碰到的行（这些行显示原文）
function activeLines(state: EditorState): Set<number> {
  const out = new Set<number>();
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number, b = state.doc.lineAt(r.to).number;
    for (let i = a; i <= b; i++) out.add(i);
  }
  return out;
}

const IMG_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/i;

function build(view: EditorView, o: LiveOptions): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const active = activeLines(state);
  const focused = view.hasFocus;
  const isActive = (pos: number) => focused && active.has(doc.lineAt(pos).number);
  const decos: Range<Decoration>[] = [];
  const codeRanges: [number, number][] = [];
  const line = (pos: number, cls: string) => decos.push(Decoration.line({ class: cls }).range(doc.lineAt(pos).from));

  // 开头的 YAML 属性（--- … ---）：小字灰色显示，不按 Markdown 解析（否则「tags: x」加「---」会被当成标题）
  const fm = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(doc.sliceString(0, Math.min(doc.length, 5000)));
  const fmEnd = fm ? fm[0].replace(/\r?\n$/, "").length : 0;
  if (fm) {
    for (let p = 0; p <= fmEnd;) {
      const l = doc.lineAt(p);
      const edge = l.number === 1 || l.to >= fmEnd;
      decos.push(Decoration.line({ class: `cm-frontmatter${edge ? " cm-fm-edge" : ""}` }).range(l.from));
      p = l.to + 1;
    }
    codeRanges.push([0, fmEnd]);
  }

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from, to,
      enter: (n) => {
        if (n.from < fmEnd) return n.to <= fmEnd ? false : undefined;
        const name = n.name;
        const h = /^ATXHeading(\d)$/.exec(name) ?? /^SetextHeading(\d)$/.exec(name);
        if (h) { line(n.from, `cm-h cm-h${h[1]}`); return; }
        switch (name) {
          case "HeaderMark": {
            if (isActive(n.from)) return;
            const parent = n.node.parent?.name ?? "";
            if (parent.startsWith("SetextHeading")) { decos.push(hidden.range(doc.lineAt(n.from).from, n.to)); return; }
            // 「## 」连同后面的空格一起隐藏；结尾的 # 也隐藏
            const end = doc.sliceString(n.to, n.to + 1) === " " ? n.to + 1 : n.to;
            decos.push(hidden.range(n.from, end));
            return;
          }
          case "EmphasisMark": case "StrikethroughMark":
            if (!isActive(n.from)) decos.push(hidden.range(n.from, n.to));
            return;
          case "Emphasis": decos.push(Decoration.mark({ class: "cm-em" }).range(n.from, n.to)); return;
          case "StrongEmphasis": decos.push(Decoration.mark({ class: "cm-strong" }).range(n.from, n.to)); return;
          case "Strikethrough": decos.push(Decoration.mark({ class: "cm-strike" }).range(n.from, n.to)); return;
          case "InlineCode": {
            codeRanges.push([n.from, n.to]);
            decos.push(Decoration.mark({ class: "cm-inline-code" }).range(n.from, n.to));
            if (!isActive(n.from)) {
              n.node.getChildren("CodeMark").forEach((c) => decos.push(hidden.range(c.from, c.to)));
            }
            return false;
          }
          case "FencedCode": case "CodeBlock": {
            codeRanges.push([n.from, n.to]);
            for (let p = n.from; p <= n.to;) {
              const l = doc.lineAt(p);
              const edge = name === "FencedCode" && (l.from === doc.lineAt(n.from).from || l.to === doc.lineAt(n.to).to);
              decos.push(Decoration.line({ class: `cm-codeblock${edge ? " cm-codefence" : ""}` }).range(l.from));
              p = l.to + 1;
            }
            return false;
          }
          case "Blockquote": {
            for (let p = n.from; p <= n.to;) { const l = doc.lineAt(p); line(l.from, "cm-quote"); p = l.to + 1; }
            return;
          }
          case "QuoteMark": {
            if (isActive(n.from)) return;
            const end = doc.sliceString(n.to, n.to + 1) === " " ? n.to + 1 : n.to;
            decos.push(hidden.range(n.from, end));
            return;
          }
          case "ListMark": {
            const text = doc.sliceString(n.from, n.to);
            const item = n.node.parent;
            const task = item?.getChild("Task");
            if (task) {
              // 「- [ ] 」：隐藏圆点，勾选框由 TaskMarker 显示
              if (!isActive(n.from)) decos.push(hidden.range(n.from, Math.min(n.to + 1, task.from)));
              return;
            }
            if (/^[-*+]$/.test(text) && !isActive(n.from)) decos.push(Decoration.replace({ widget: new BulletWidget() }).range(n.from, n.to));
            return;
          }
          case "TaskMarker": {
            const checked = /x/i.test(doc.sliceString(n.from, n.to));
            if (checked) {
              const l = doc.lineAt(n.from);
              if (n.to < l.to) decos.push(Decoration.mark({ class: "cm-task-done" }).range(n.to, l.to));
            }
            if (!isActive(n.from)) decos.push(Decoration.replace({ widget: new CheckboxWidget(checked, n.from) }).range(n.from, n.to));
            return;
          }
          case "HorizontalRule":
            if (!isActive(n.from)) decos.push(Decoration.replace({ widget: new HrWidget() }).range(n.from, n.to));
            return;
          case "Link": case "Image": {
            const marks = n.node.getChildren("LinkMark");
            const url = n.node.getChild("URL");
            if (!url || marks.length < 2) return;
            const href = doc.sliceString(url.from, url.to);
            const label = doc.sliceString(marks[0].to, marks[1].from);
            if (name === "Image") {
              if (isActive(n.from)) return;
              const src = /^https?:/i.test(href) ? Promise.resolve(href) : o.imageURL(decodeSafe(href));
              decos.push(Decoration.replace({ widget: new ImageWidget(href, label, src) }).range(n.from, n.to));
              return false;
            }
            decos.push(Decoration.mark({ class: "cm-link", attributes: { "data-href": href } }).range(marks[0].to, marks[1].from));
            if (!isActive(n.from)) {
              decos.push(hidden.range(n.from, marks[0].to));
              decos.push(hidden.range(marks[1].from, n.to));
            }
            return false;
          }
          case "URL":
            decos.push(Decoration.mark({ class: "cm-link", attributes: { "data-href": doc.sliceString(n.from, n.to) } }).range(n.from, n.to));
            return;
        }
      },
    });

    // [[双链]]、![[嵌入]]、#标签（语法树不认识，按行匹配；跳过代码）
    const text = doc.sliceString(from, to);
    const inCode = (a: number) => codeRanges.some(([x, y]) => a >= x && a < y);
    for (const m of text.matchAll(/(!?)\[\[([^\[\]\n]+?)\]\]/g)) {
      const a = from + (m.index ?? 0), b = a + m[0].length;
      if (inCode(a)) continue;
      const [raw, alias] = m[2].split("|", 2);
      const target = raw.split("#")[0].trim();
      const cursorIn = focused && state.selection.ranges.some((r) => r.from <= b && r.to >= a);
      if (m[1] && IMG_EXT.test(target)) {
        if (cursorIn) { decos.push(Decoration.mark({ class: "cm-wikilink" }).range(a, b)); continue; }
        decos.push(Decoration.replace({ widget: new ImageWidget(target, alias ?? "", o.imageURL(target)) }).range(a, b));
        continue;
      }
      if (cursorIn) { decos.push(Decoration.mark({ class: "cm-wikilink" }).range(a, b)); continue; }
      const label = alias?.trim() || raw.replace("#", " › ").trim();
      decos.push(Decoration.replace({ widget: new LinkWidget(label, target || raw, !!target && !o.exists(target), o.openLink) }).range(a, b));
    }
    for (const m of text.matchAll(/(^|[\s(（，,。])#([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu)) {
      const a = from + (m.index ?? 0) + m[1].length;
      if (inCode(a) || /^\d+$/.test(m[2])) continue;
      // 标题的 # 后面有空格，不会匹配到这里
      decos.push(Decoration.mark({ class: "cm-tag" }).range(a, a + m[2].length + 1));
    }
  }
  return Decoration.set(decos, true);
}

function decodeSafe(s: string) { try { return decodeURIComponent(s); } catch { return s; } }

export function livePreview(o: LiveOptions) {
  return [
    ViewPlugin.fromClass(class {
      decorations: DecorationSet;
      constructor(view: EditorView) { this.decorations = build(view, o); }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
          this.decorations = build(u.view, o);
        }
      }
    }, { decorations: (v) => v.decorations }),
    // 点普通链接：笔记链接在应用里打开，网址在新窗口打开（按住 Cmd/Ctrl 时，或者光标不在这一行时）
    EditorView.domEventHandlers({
      click(e, view) {
        const el = (e.target as HTMLElement).closest<HTMLElement>(".cm-link");
        if (!el) return false;
        const href = el.dataset.href ?? "";
        const pos = view.posAtDOM(el);
        const onActiveLine = view.hasFocus && activeLines(view.state).has(view.state.doc.lineAt(pos).number);
        if (onActiveLine && !(e.metaKey || e.ctrlKey)) return false;
        e.preventDefault();
        if (/^[a-z][a-z0-9+.-]*:/i.test(href)) window.open(href, "_blank", "noopener,noreferrer");
        else o.openLink(decodeSafe(href).replace(/^\.\//, "").replace(/#.*$/, ""));
        return true;
      },
    }),
  ];
}
