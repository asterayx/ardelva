// iOS App 内置的笔记编辑器：就是网页端的 NoteEditor（CodeMirror 6 + 实时预览），排版和操作和网页完全一样。
// 笔记的读写、附件、查询块由 App 用本机的笔记库回答（apiBridge.ts）。
// 键盘上方的工具栏和选中文字的菜单由 App 画，按钮清单从这里要（window.ardelva.tools，和网页编辑栏、选中格式条同一份 ui/notes/tools.ts），点了按 id 调回来（tool / selTool）。
// Mac 上没有屏幕键盘、键盘上方那一排出不来：App 调 window.ardelva.bar(true)，这里在顶上放网页同款的编辑栏（ui/notes/FormatBar.tsx）
import "katex/dist/katex.min.css";
import "../styles.css";
import "./embed.css";
import "./editor.css";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";
import { NoteEditor, type EditorHandle } from "../ui/notes/NoteEditor";
import { formatTools, plainLabel, selectionTools } from "../ui/notes/tools";
import { useNotes, type NoteMeta } from "../lib/notes";
import { applyNoteEdit } from "../lib/noteAnchor";
import { useAgentRequest } from "../lib/agentRequest";
import { MarkdownHost } from "../markdown/Markdown";
import type { ListKind } from "../../src/notes/lists";
import { applyLook, post, type Look } from "./bridge";
import { apiReply, cancelPending, installFetchShim } from "./apiBridge";
import { readingSelect } from "../ui/notes/readingSelect";
import { tableHost, useTablesVersion } from "../lib/tables";
import { Dictation } from "../ui/notes/dictation";
import { nativeDictation, speechHooks } from "./nativeSpeech";
import { ToastHost, toast } from "../ui/common";
import { FormatBar } from "../ui/notes/FormatBar";
import { initI18n, lang, t } from "../lib/i18n";

installFetchShim();
// 笔记里嵌入的表格（```view 块）：数据由 App 转给服务器取；点「打开表格」、关联的行交给 App
tableHost.open = (href) => post("nav", { href });

type Open = { note: NoteMeta; notes: NoteMeta[]; readOnly?: boolean; jump?: string };
type Layer = Open & { attempt: number };
let nextAttempt = 0;

let setOpen: (o: Open) => void = () => undefined;
let setClose: () => void = () => undefined;
let setReadOnly: (b: boolean) => void = () => undefined;
let setJump: (sub: string) => void = () => undefined;
let setBar: (b: boolean) => void = () => undefined;
let barPending = false;
/// 听写的状态（顶上编辑栏的按钮跟着变）；同时告诉 App（键盘上方那一排的按钮）
let setDictState: (s: { on: boolean; busy: boolean }) => void = () => undefined;
function dictating(on: boolean, busy = false) {
  setDictState({ on, busy });
  post("dictating", busy ? { on, busy } : { on });
}
// 每一层（正在显示的、换篇时在下面准备的）各有自己的编辑器；工具栏、保存、选区只对正在显示的那篇起作用
const handles = new Map<string, EditorHandle>();
let shownId: string | null = null;
const current = (): EditorHandle | null => (shownId ? handles.get(shownId) ?? null : null);
let pending: Layer | null = null;

const host = {
  alwaysWrapCode: true,
  copy: (text: string) => post("copy", { text }),
  fullscreen: (html: string, title: string) => post("fullscreen", { html, title }),
  openNote: (target: string) => post("open", { target }),
};

function setNotes(list: NoteMeta[]) {
  const notes: Record<string, NoteMeta> = {};
  for (const n of list) if (!n.deleted) notes[n.id] = n;
  useNotes.setState({ notes, loaded: true, error: null });
}

/// 选区变了、开始 / 结束编辑：告诉 App（助理带上选中的文字；键盘工具栏）
function watch(view: EditorView) {
  let last = "";
  view.dispatch({
    effects: StateEffect.appendConfig.of(EditorView.updateListener.of((u) => {
      if (!u.selectionSet && !u.focusChanged && !u.docChanged) return;
      const r = u.state.selection.main;
      const key = `${r.from}:${r.to}:${u.view.hasFocus}`;
      if (key === last) return;
      last = key;
      post("selection", { from: r.from, to: r.to, focused: u.view.hasFocus });
    })),
  });
}

function App() {
  // shown：正在显示的一篇；next：换篇时新的一篇先在下面一层隐藏着读内容、排版，好了（handle）再换下旧的——不会先白一下
  const [shown, setShown] = useState<Layer | null>(pending);
  const [next, setNext] = useState<Layer | null>(null);
  const [readOnly, setRO] = useState(!!pending?.readOnly);
  const [jump, setJ] = useState<{ sub: string; n: number } | undefined>(pending?.jump ? { sub: pending.jump, n: 1 } : undefined);
  const shownRef = useRef(shown);
  const nextRef = useRef(next);
  shownRef.current = shown;
  nextRef.current = next;
  setOpen = (o) => {
    setRO(!!o.readOnly);
    setJ(o.jump ? { sub: o.jump, n: 1 } : undefined);
    const cur = shownRef.current;
    if (!cur) {
      const layer: Layer = { ...o, attempt: ++nextAttempt };
      shownRef.current = layer;
      nextRef.current = null;
      setShown(layer);
      setNext(null);
    } else if (cur.note.id === o.note.id) {
      if (handles.has(o.note.id)) {
        // 正在显示的同一篇：编辑器已经好了，不会再走 handle，直接告诉 App（App 打开笔记时先把网页藏起来等这一句）
        const layer: Layer = { ...o, attempt: cur.attempt };
        shownRef.current = layer;
        nextRef.current = null;
        setShown(layer);
        setNext(null);
        post("loaded");
      } else {
        // 同一篇上次未加载完成或加载出错（例如之前超时）：递增 attempt 重新挂载并重新读取正文
        const layer: Layer = { ...o, attempt: ++nextAttempt };
        shownRef.current = layer;
        nextRef.current = null;
        setShown(layer);
        setNext(null);
      }
    } else {
      const layer: Layer = { ...o, attempt: ++nextAttempt };
      nextRef.current = layer;
      setNext(layer);
    }
  };
  setClose = () => {
    shownRef.current = null;
    nextRef.current = null;
    handles.clear();
    setShown(null);
    setNext(null);
    setJ(undefined);
  };
  setReadOnly = setRO;
  const [bar, setB] = useState(barPending);
  setBar = (b) => { barPending = b; setB(b); };
  const [dict, setDict] = useState({ on: false, busy: false });
  setDictState = setDict;
  setJump = (sub) => setJ((j) => ({ sub, n: (j?.n ?? 0) + 1 }));

  // 新的一篇迟迟读不出来（出错等）：也换过去，让它显示自己的错误
  useEffect(() => {
    if (!next) return;
    const t = setTimeout(() => promote(next), 1500);
    return () => clearTimeout(t);
  }, [next]);

  function promote(o: Layer) {
    if (nextRef.current !== o) return;
    if (!o.jump) window.scrollTo(0, 0);
    nextRef.current = null;
    shownRef.current = o;
    setShown(o);
    setNext(null);
  }

  // 页面里的按钮（随手记「转成页面」等）请助理做事：交给 App 的助理面板
  useEffect(() => useAgentRequest.subscribe((s) => {
    const r = s.req;
    if (!r || !useAgentRequest.getState().take(r.seq)) return;
    post("agent", { prompt: r.prompt, selection: r.selection ?? null, output: r.output ?? null, jot: r.jot?.kind ?? null });
  }), []);

  shownId = shown?.note.id ?? null;
  // 已经不在页面上的层：去掉它的编辑器（已销毁）
  useEffect(() => {
    const keep = new Set([shown?.note.id, next?.note.id]);
    for (const id of [...handles.keys()]) if (!keep.has(id)) handles.delete(id);
  }, [shown, next]);

  if (!shown) return null;
  const layers = next && next.note.id !== shown.note.id ? [shown, next] : [shown];
  const target = layers[layers.length - 1];
  return (
    <MarkdownHost.Provider value={host}>
      <ToastHost />
      {bar && !readOnly && (
        <div className="embed-format-bar">
          <FormatBar get={current} dictate dictation={{ ...dict, toggle: () => void toggleDictation() }}
            onAttach={() => post("pickImage")}
            onAI={() => { const v = current()?.view; if (v) { const r = v.state.selection.main; post("ai", { from: r.from, to: r.to, instruction: null }); } }}
            onError={(msg) => { if (msg) toast(msg); }} />
        </div>
      )}
      {layers.map((o) => {
        const hidden = layers.length > 1 && o === next;
        const active = o === target;
        return (
          <div key={`${o.note.id}#${o.attempt}`} style={hidden ? { position: "absolute", top: 0, left: 0, right: 0, visibility: "hidden", pointerEvents: "none" } : undefined}>
            <NoteEditor
              note={o.note}
              hidden={hidden}
              nativeCopy={host.copy}
              nativeDocumentCopy={text=>post("copyDocument",{text})}
              readOnly={active ? readOnly : !!o.readOnly}
              jump={active ? jump : undefined}
              onOpen={(t) => post("open", { target: t })}
              onTag={(tag) => post("tag", { tag })}
              onState={(state, msg) => { if (active) post("state", { state, msg: msg ?? null }); }}
              onAI={(view, instruction) => {
                const r = view.state.selection.main;
                post("ai", { from: r.from, to: r.to, instruction: instruction ?? null });
              }}
              onUpload={async (file) => {
                // 粘贴的图片等：App 存进附件文件夹，返回文件名
                const r = await fetch(`/api/notes/attach?document=${encodeURIComponent(o.note.id)}&filename=${encodeURIComponent(file.name || "image.png")}`, { method: "POST", body: file });
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return ((await r.json()) as { name: string }).name;
              }}
              handle={(h) => {
                if (handles.get(o.note.id) === h) return;
                handles.set(o.note.id, h);
                if (h.view) watch(h.view);
                post("loaded");
                promote(o);
              }}
            />
          </div>
        );
      })}
    </MarkdownHost.Provider>
  );
}

// MARK: 听写（App 录音、转发实时识别，见 nativeSpeech.ts；切句、识别、插入和网页同一份 ui/notes/dictation.ts）

let dictation: Dictation | null = null;

async function toggleDictation() {
  if (dictation) { dictation.stop(); return; }
  const view = current()?.view;
  if (!view) return;
  const d: Dictation = new Dictation(view, (msg) => toast(msg), () => {
    if (dictation === d) { dictation = null; dictating(false); }
  }, {
    ...nativeDictation((reason) => { if (reason) toast(reason); dictation?.stop(); }),
    refreshMs: (window as { ardelvaTest?: { dictationRefreshMs?: number } }).ardelvaTest?.dictationRefreshMs,
    // 停了录音、还在识别整理：App 的听写按钮变灰、不能点，结束后（上面的 onEnd）恢复
    onStopped: () => { if (dictation === d) dictating(false, true); },
  });
  dictation = d;
  dictating(true);
  try {
    await d.start();
  } catch (e) {
    dictation = null;
    dictating(false);
    toast(e instanceof Error ? e.message : String(e));
  }
}

const dictationHooks = {
  ...speechHooks,
  /// 离开这篇笔记：丢掉还没插进去的
  dictationCancel: () => dictation?.cancel(),
};

/// 给 App 的按钮清单：名字（去掉快捷键）、SF Symbols 图标、分组；标题等有小菜单的带菜单项的名字。
/// 听写按钮只有 App 的清单里有（网页的听写按钮在 Notes.tsx 的编辑栏里单独放）
function tools() {
  return {
    bar: [
      ...formatTools().map((x) => ({ id: x.id, label: plainLabel(x.label), sf: x.sf, group: x.group, menu: x.menu?.map((m) => m.label) ?? null })),
      { id: "dictate", label: t("听写"), sf: "mic", group: "main", menu: null },
    ],
    selection: selectionTools(() => undefined).map((x) => ({ id: x.id, label: plainLabel(x.label), sf: x.sf })),
  };
}

/// App 键盘上方工具栏的按钮：item 是小菜单里的第几项
function tool(id: string, item?: number): boolean {
  if (id === "dictate") { void toggleDictation(); return true; }
  const h = current();
  const x = formatTools().find((v) => v.id === id);
  if (!h?.view || !x) return false;
  const c = {
    h,
    attach: () => post("pickImage"),
    ai: () => { const r = h.view!.state.selection.main; post("ai", { from: r.from, to: r.to, instruction: null }); },
  };
  if (x.menu) x.menu[item ?? 0]?.run(c);
  else x.run?.(c);
  return true;
}

/// App 选中菜单里的格式（加粗、斜体……）；问助理由 App 自己处理
function selTool(id: string): boolean {
  const view = current()?.view;
  const x = selectionTools().find((v) => v.id === id);
  if (!view || !x) return false;
  x.run(view);
  view.focus();
  return true;
}

/// 原生这边的命令（换内容、跳转、光标……）
function cmd(name: string, a?: unknown, b?: unknown, c?: unknown, revision?: number): unknown {
  const h = current();
  const view = h?.view;
  if (!h || !view) return false;
  switch (name) {
    case "insert": h.insert(String(a ?? "")); break;
    case "wrap": h.wrap(String(a ?? ""), String(b ?? "")); break;
    case "linePrefix": h.linePrefix(String(a ?? "")); break;
    case "list": h.list(a as ListKind); break;
    case "insertTable": h.insertTable(); break;
    case "insertCode": h.insertCode(); break;
    case "noteEdit": {
      const edit = a as { original: string; from: number; to: number; insert: string; path: string };
      return shownId === edit.path && applyNoteEdit(view, edit.original, edit.from, edit.to, edit.insert);
    }
    case "replaceAll": h.replaceAll(String(a ?? ""), Number(b ?? 0)); break;
    case "rebase": h.rebase(String(a ?? ""), String(b ?? ""), c === undefined ? undefined : Number(c),revision); break;
    case "jumpTo": h.jumpTo(Number(a ?? 0)); break;
    case "cursor": {
      const pos = Math.min(Math.max(0, Number(a ?? 0)), view.state.doc.length);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
      break;
    }
    case "select": {
      const len = view.state.doc.length;
      view.dispatch({ selection: { anchor: Math.min(Number(a ?? 0), len), head: Math.min(Number(b ?? 0), len) }, scrollIntoView: true });
      break;
    }
    case "undo": undo(view); break;
    case "redo": redo(view); break;
    case "blur": view.contentDOM.blur(); break;
    case "focus": view.focus(); break;
    case "text": return view.state.doc.toString();
    default: return false;
  }
  return true;
}

// 笔记里点到的链接：#note= 是查询块里的笔记链接，别的交给 App（网址用系统浏览器打开）
document.addEventListener("click", (e) => {
  if (e.defaultPrevented) return;
  const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute("href") ?? "";
  if (href.startsWith("#note=")) post("open", { target: decodeURIComponent(href.slice(6)) });
  else post("link", { href });
});

readingSelect(() => current()?.view ?? null, (p) => post("selected", p));

// 页面上有没有选中的文字（右键菜单只在选中了文字时加格式项）：编辑器的选区有时和页面上看到的不一致（点在别处后没更新），以页面为准
let domSelected = false;
document.addEventListener("selectionchange", () => {
  const sel = document.getSelection();
  const on = !!sel && !sel.isCollapsed && sel.toString().length > 0;
  if (on === domSelected) return;
  domSelected = on;
  post("domSelected", { on });
});

const mount = () => createRoot(document.getElementById("root")!).render(<App />);
if (lang === "en") void initI18n().then(mount);
else mount();

Object.assign(window, {
  ardelva: {
    open: (o: Open) => { setNotes(o.notes); pending = { ...o, attempt: ++nextAttempt }; setOpen(o); },
    close: () => { dictation?.cancel(); pending = null; setClose(); cancelPending(); },
    notes: (list: NoteMeta[]) => setNotes(list),
    readOnly: (b: boolean) => setReadOnly(b),
    /// 顶上显示编辑栏（Mac）
    bar: (b: boolean) => setBar(!!b),
    jump: (sub: string) => setJump(sub),
    look: (l: Look) => applyLook(l),
    /// 服务器上的表格变了：嵌入的表格重新取
    tablesChanged: (tableId: string | null) => useTablesVersion.getState().bump(tableId),
    apiReply,
    ...dictationHooks,
    cmd,
    tools,
    tool,
    selTool,
    /// 马上保存没保存的修改（离开页面前）；内容已经存好时返回 true
    saveNow: async () => {
      const h = current();
      return h ? h.saveNow() : true;
    },
  },
});
post("ready");
