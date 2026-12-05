// 笔记编辑器：CodeMirror 6 + 实时预览。停止输入 0.8 秒后自动保存（带 baseRev）；
// 别处改了同一篇：没有未保存的修改时直接换成新内容，有的话下一次保存由服务器三方合并。
import { useEffect, useRef, useState } from "react";
import { ChangeSet, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, placeholder, drawSelection, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxHighlighting, HighlightStyle, indentUnit } from "@codemirror/language";
import { autocompletion, closeBrackets, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { search, searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import { livePreview } from "./livePreview";
import { NotesAPI, baseName, cachedRaw, resolveLink, useNotes, type NoteMeta } from "../../lib/notes";
import { errorText } from "../common";

export type SaveState = "saved" | "dirty" | "saving" | "error";

const highlight = HighlightStyle.define([
  { tag: t.heading, fontWeight: "650" },
  { tag: t.strong, fontWeight: "650" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.monospace, fontFamily: "var(--mono)" },
  { tag: [t.processingInstruction, t.meta], color: "var(--ink-3)" },
  { tag: t.url, color: "var(--ink-3)" },
  { tag: t.quote, color: "var(--ink-2)" },
  { tag: t.keyword, color: "#8250df" },
  { tag: [t.string, t.special(t.string)], color: "#0a7d5a" },
  { tag: t.comment, color: "var(--ink-3)", fontStyle: "italic" },
  { tag: [t.number, t.bool, t.atom], color: "#b35900" },
]);

/// 加粗 / 斜体 / 行内代码：有选区时包起来，再按一次取消
function wrap(mark: string) {
  return (view: EditorView) => {
    const changes = view.state.changeByRange((r) => {
      const text = view.state.sliceDoc(r.from, r.to);
      const before = view.state.sliceDoc(r.from - mark.length, r.from), after = view.state.sliceDoc(r.to, r.to + mark.length);
      if (before === mark && after === mark) {
        return { changes: [{ from: r.from - mark.length, to: r.from }, { from: r.to, to: r.to + mark.length }], range: { from: r.from - mark.length, to: r.to - mark.length } as never };
      }
      return { changes: { from: r.from, to: r.to, insert: mark + text + mark }, range: { from: r.from + mark.length, to: r.to + mark.length } as never };
    });
    view.dispatch(changes);
    return true;
  };
}

function wrapRange(view: EditorView, before: string, after: string) {
  const r = view.state.selection.main;
  const text = view.state.sliceDoc(r.from, r.to);
  view.dispatch({ changes: { from: r.from, to: r.to, insert: before + text + after }, selection: { anchor: r.from + before.length, head: r.from + before.length + text.length } });
  view.focus();
}

export interface EditorHandle {
  view: EditorView | null;
  insert(text: string): void;
  wrap(before: string, after: string): void;
  linePrefix(prefix: string): void;
}

export function NoteEditor({ note, onOpen, onState, handle, onUpload }: {
  note: NoteMeta;
  onOpen: (target: string) => void;
  onState: (s: SaveState, msg?: string) => void;
  handle?: (h: EditorHandle) => void;
  onUpload: (file: File) => Promise<string | null>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const rev = useRef(0);          // 编辑器内容基于的版本
  const saved = useRef("");       // 最后一次和服务器一致的内容
  const timer = useRef<number | null>(null);
  const saving = useRef<Promise<void> | null>(null);
  const sinceSave = useRef<ChangeSet | null>(null); // 保存请求发出后用户又做的修改
  const [loadError, setLoadError] = useState<string | null>(null);
  const live = useNotes((s) => s.notes[note.id]);
  const cb = useRef({ onOpen, onState, onUpload });
  cb.current = { onOpen, onState, onUpload };

  const save = async (): Promise<void> => {
    const view = viewRef.current;
    if (!view) return;
    if (saving.current) { await saving.current; return save(); }
    const content = view.state.doc.toString();
    if (content === saved.current) { cb.current.onState("saved"); return; }
    const path = useNotes.getState().notes[note.id]?.path ?? note.path;
    cb.current.onState("saving");
    sinceSave.current = ChangeSet.empty(content.length);
    saving.current = (async () => {
      try {
        const r = await NotesAPI.save({ id: note.id, path, baseRev: rev.current, content });
        rev.current = r.note.rev;
        if (r.content !== undefined && !r.conflict) {
          // 服务器合并了别处的修改：换成合并后的内容，保存期间又打的字保留
          saved.current = r.content;
          applyServer(view, content, r.content, sinceSave.current);
        } else if (r.conflict) {
          saved.current = r.content ?? "";
          applyServer(view, content, saved.current, sinceSave.current);
          cb.current.onState("error", `和别处的修改冲突：你刚才的内容已另存为「${baseName(r.conflict.path)}」`);
          return;
        } else saved.current = content;
        cb.current.onState(view.state.doc.toString() === saved.current ? "saved" : "dirty");
      } catch (e) {
        cb.current.onState("error", `保存失败：${errorText(e)}`);
      } finally {
        saving.current = null;
        sinceSave.current = null;
      }
    })();
    await saving.current;
  };

  // 建立编辑器
  useEffect(() => {
    let disposed = false;
    setLoadError(null);
    NotesAPI.read(note.id).then(({ note: n, content }) => {
      if (disposed || !host.current) return;
      rev.current = n.rev;
      saved.current = content ?? "";
      const notes = () => Object.values(useNotes.getState().notes);
      const mdPaths = () => notes().filter((x) => x.kind === "md").map((x) => x.path);
      const fileByTarget = (target: string) => {
        const all = notes().filter((x) => x.kind === "file");
        const k = target.toLowerCase();
        return all.find((x) => x.path.toLowerCase() === k) ?? all.find((x) => baseName(x.path).toLowerCase() === k.split("/").pop());
      };
      const complete = (ctx: CompletionContext): CompletionResult | null => {
        const m = ctx.matchBefore(/\[\[[^\[\]\n|#]*$/);
        if (!m) return null;
        const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2);
        const names = new Map<string, number>();
        for (const x of notes()) if (x.kind === "md") names.set(baseName(x.path).toLowerCase(), (names.get(baseName(x.path).toLowerCase()) ?? 0) + 1);
        return {
          from: m.from + 2,
          options: notes().filter((x) => x.kind !== "dir" && x.id !== note.id).map((x) => {
            const name = x.kind === "md" ? baseName(x.path) : x.path.split("/").pop()!;
            // 同名的笔记写全路径，避免链错
            const label = x.kind === "md" && (names.get(name.toLowerCase()) ?? 0) > 1 ? x.path.replace(/\.md$/i, "") : name;
            return {
              label, detail: x.kind === "md" && x.title !== name ? x.title : x.path.includes("/") ? x.path : undefined,
              type: x.kind === "md" ? "text" : "variable", boost: x.mtime / 1e13,
              // 光标停在 ]] 后面（自动补全的括号也一起跳过）
              apply: (view: EditorView, _c: unknown, from: number, to: number) => {
                const close = view.state.sliceDoc(to, to + 2) === "]]";
                const insert = label + (close ? "" : "]]");
                view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + label.length + 2 } });
              },
            };
          }),
          validFor: /^[^\[\]\n|#]*$/,
        };
      };
      const extensions: Extension[] = [
        history(), drawSelection(), highlightActiveLine(), indentUnit.of("  "),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage, addKeymap: true }),
        syntaxHighlighting(highlight),
        closeBrackets(),
        autocompletion({ override: [complete], icons: false }),
        search({ top: true }),
        placeholder("开始写… 用 [[ 链接其他笔记，# 加标签"),
        livePreview({
          openLink: (target) => cb.current.onOpen(target),
          exists: (target) => !!resolveLink(target, mdPaths(), note.path) || !!fileByTarget(target),
          imageURL: (target) => {
            const f = fileByTarget(target.replace(/^\.\//, ""));
            return f ? cachedRaw(f) : null;
          },
        }),
        Prec.high(keymap.of([
          { key: "Mod-b", run: wrap("**") },
          { key: "Mod-i", run: wrap("*") },
          { key: "Mod-e", run: wrap("`") },
          { key: "Mod-s", run: () => { void save(); return true; } },
        ])),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          if (sinceSave.current) sinceSave.current = sinceSave.current.compose(u.changes);
          cb.current.onState("dirty");
          if (timer.current) clearTimeout(timer.current);
          timer.current = window.setTimeout(() => void save(), 800);
        }),
        EditorView.domEventHandlers({
          paste: (e, view) => pasteFiles(e.clipboardData?.files, view),
          drop: (e, view) => {
            const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos !== null) view.dispatch({ selection: { anchor: pos } });
            return pasteFiles(e.dataTransfer?.files, view);
          },
        }),
        EditorView.contentAttributes.of({ spellcheck: "false", autocapitalize: "sentences" }),
      ];
      const view = new EditorView({ state: EditorState.create({ doc: saved.current, extensions }), parent: host.current });
      viewRef.current = view;
      handle?.({
        view,
        insert: (text) => { view.dispatch(view.state.replaceSelection(text)); view.focus(); },
        wrap: (a, b) => wrapRange(view, a, b),
        linePrefix: (prefix) => {
          const l = view.state.doc.lineAt(view.state.selection.main.head);
          const has = l.text.startsWith(prefix);
          view.dispatch({ changes: has ? { from: l.from, to: l.from + prefix.length } : { from: l.from, insert: prefix } });
          view.focus();
        },
      });
      // 新建的空笔记直接进入编辑
      if (!saved.current || saved.current.length < 40) view.focus();
      cb.current.onState("saved");
    }).catch((e) => setLoadError(errorText(e)));

    const flush = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; void save(); } };
    window.addEventListener("beforeunload", flush);
    return () => {
      disposed = true;
      window.removeEventListener("beforeunload", flush);
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      const v = viewRef.current;
      viewRef.current = null;
      if (!v) return;
      // 切换笔记时把没保存的修改发出去（等正在进行的保存结束，用它返回的版本号）
      const content = v.state.doc.toString();
      v.destroy();
      void (async () => {
        if (saving.current) await saving.current.catch(() => undefined);
        if (content === saved.current) return;
        const path = useNotes.getState().notes[note.id]?.path ?? note.path;
        await NotesAPI.save({ id: note.id, path, baseRev: rev.current, content }).catch(() => undefined);
      })();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.id]);

  // 别处修改了这篇：没有未保存的修改就重新载入
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !live || live.rev <= rev.current || saving.current) return;
    if (view.state.doc.toString() !== saved.current) return; // 有未保存的修改：下次保存时合并
    NotesAPI.read(note.id).then(({ note: n, content }) => {
      if (viewRef.current !== view || n.rev <= rev.current || view.state.doc.toString() !== saved.current) return;
      rev.current = n.rev;
      saved.current = content ?? "";
      replaceDoc(view, saved.current, view.state.doc.toString());
    }).catch(() => undefined);
  }, [live?.rev, note.id, live]);

  function pasteFiles(files: FileList | undefined, view: EditorView): boolean {
    const list = [...(files ?? [])];
    if (!list.length) return false;
    void (async () => {
      for (const f of list) {
        const name = await cb.current.onUpload(f);
        if (name) view.dispatch(view.state.replaceSelection(`${/^image\//.test(f.type) ? "!" : ""}[[${name}]]\n`));
      }
    })();
    return true;
  }

  if (loadError) return <div className="empty">{loadError}</div>;
  return <div className="note-editor" ref={host} />;
}

/// 服务器返回的内容和提交的不一样：把「提交的 → 服务器的」这处差异，映射到保存期间用户又做的修改之后再应用
function applyServer(view: EditorView, sent: string, server: string, since: ChangeSet | null) {
  if (sent === server) return;
  let a = 0;
  while (a < sent.length && a < server.length && sent[a] === server[a]) a++;
  let b = 0;
  while (b < sent.length - a && b < server.length - a && sent[sent.length - 1 - b] === server[server.length - 1 - b]) b++;
  const change = ChangeSet.of([{ from: a, to: sent.length - b, insert: server.slice(a, server.length - b) }], sent.length);
  view.dispatch({ changes: since ? change.map(since) : change });
}

/// 把编辑器内容换成 next，尽量让光标留在原来的地方（按差异前后缀映射）
function replaceDoc(view: EditorView, next: string, prev: string) {
  if (next === prev) return;
  let a = 0;
  while (a < prev.length && a < next.length && prev[a] === next[a]) a++;
  let b = 0;
  while (b < prev.length - a && b < next.length - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
  view.dispatch({ changes: { from: a, to: prev.length - b, insert: next.slice(a, next.length - b) } });
}
