// iOS App 内置的笔记编辑器：就是网页端的 NoteEditor（CodeMirror 6 + 实时预览），排版和操作和网页完全一样。
// 笔记的读写、附件、查询块由 App 用本机的笔记库回答（apiBridge.ts）。
// 键盘上方的工具栏和选中文字的菜单由 App 画，按钮清单从这里要（window.ardelva.tools，和网页编辑栏、选中格式条同一份 ui/notes/tools.ts），点了按 id 调回来（tool / selTool）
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
import { useAgentRequest } from "../lib/agentRequest";
import { MarkdownHost } from "../markdown/Markdown";
import type { ListKind } from "../../src/notes/lists";
import { applyLook, post, type Look } from "./bridge";
import { apiReply, installFetchShim } from "./apiBridge";
import { readingSelect } from "../ui/notes/readingSelect";
import { tableHost, useTablesVersion } from "../lib/tables";
import { Dictation, type PcmSource } from "../ui/notes/dictation";
import type { OpenSpeechStream, SpeechSocket, StreamEvent } from "../lib/speechstream";
import { ToastHost, toast } from "../ui/common";
import { t } from "../lib/i18n";

installFetchShim();
// 笔记里嵌入的表格（```table 块）：数据由 App 转给服务器取；点「打开表格」、关联的行交给 App
tableHost.open = (href) => post("nav", { href });

type Open = { note: NoteMeta; notes: NoteMeta[]; readOnly?: boolean; jump?: string };

let setOpen: (o: Open) => void = () => undefined;
let setReadOnly: (b: boolean) => void = () => undefined;
let setJump: (sub: string) => void = () => undefined;
// 每一层（正在显示的、换篇时在下面准备的）各有自己的编辑器；工具栏、保存、选区只对正在显示的那篇起作用
const handles = new Map<string, EditorHandle>();
let shownId: string | null = null;
const current = (): EditorHandle | null => (shownId ? handles.get(shownId) ?? null : null);
let pending: Open | null = null;

const host = {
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
  const [shown, setShown] = useState<Open | null>(pending);
  const [next, setNext] = useState<Open | null>(null);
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
    if (!cur || cur.note.id === o.note.id) { setShown(o); setNext(null); }
    else setNext(o);
  };
  setReadOnly = setRO;
  setJump = (sub) => setJ((j) => ({ sub, n: (j?.n ?? 0) + 1 }));

  // 新的一篇迟迟读不出来（出错等）：也换过去，让它显示自己的错误
  useEffect(() => {
    if (!next) return;
    const t = setTimeout(() => promote(next), 1500);
    return () => clearTimeout(t);
  }, [next]);

  function promote(o: Open) {
    if (nextRef.current !== o) return;
    if (!o.jump) window.scrollTo(0, 0);
    nextRef.current = null;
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
      {layers.map((o) => {
        const hidden = layers.length > 1 && o === next;
        const active = o === target;
        return (
          <div key={o.note.id} style={hidden ? { position: "absolute", top: 0, left: 0, right: 0, visibility: "hidden", pointerEvents: "none" } : undefined}>
            <NoteEditor
              note={o.note}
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
                const r = await fetch(`/api/notes/attach?filename=${encodeURIComponent(file.name || "image.png")}`, { method: "POST", body: file });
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

// MARK: 听写（App 录音，见 Ardelva/Notes/DictationMic.swift；切句、识别、插入和网页同一份 ui/notes/dictation.ts）

let mic: { onPcm: (pcm: Int16Array) => void; resolve: () => void; reject: (e: Error) => void } | null = null;
let dictation: Dictation | null = null;

const nativeMic: PcmSource = {
  start: (onPcm) => new Promise<void>((resolve, reject) => {
    mic = { onPcm, resolve, reject };
    post("mic", { on: true });
  }),
  stop: () => {
    if (!mic) return;
    mic = null;
    post("mic", { on: false });
  },
};

function pcmOf(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length & ~1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

// 实时识别的连接：网页在 ardelva-embed:// 里连不了服务器，由 App 转发 WebSocket /api/speech/stream
//（App 一侧只开、发、收、关，见 Ardelva/Notes/DictationMic.swift 的 SpeechSocketRelay）
let socketSeq = 0;
const sockets = new Map<number, SpeechSocket & { readyState: number }>();

function bytesB64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const nativeStream: OpenSpeechStream = (onEvent, onClose) => {
  const id = ++socketSeq;
  const sock: SpeechSocket & { readyState: number } = {
    readyState: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    send(data) {
      if (sock.readyState !== 1) return;
      post("speechSend", typeof data === "string" ? { id, text: data } : { id, b64: bytesB64(data) });
    },
    close() {
      if (sock.readyState >= 2) return;
      sock.readyState = 3;
      sockets.delete(id);
      post("speechClose", { id });
    },
  };
  sock.onmessage = (e: { data: unknown }) => {
    if (typeof e.data !== "string") return;
    try { onEvent(JSON.parse(e.data) as StreamEvent); } catch { /* 忽略 */ }
  };
  sock.onclose = () => onClose();
  sockets.set(id, sock);
  post("speechOpen", { id });
  return sock;
};

async function toggleDictation() {
  if (dictation) { dictation.stop(); return; }
  const view = current()?.view;
  if (!view) return;
  const d: Dictation = new Dictation(view, (msg) => toast(msg), () => {
    if (dictation === d) { dictation = null; post("dictating", { on: false }); }
  }, { source: nativeMic, openStream: nativeStream, refreshMs: (window as { ardelvaTest?: { dictationRefreshMs?: number } }).ardelvaTest?.dictationRefreshMs });
  dictation = d;
  post("dictating", { on: true });
  try {
    await d.start();
  } catch (e) {
    dictation = null;
    post("dictating", { on: false });
    toast(e instanceof Error ? e.message : String(e));
  }
}

const dictationHooks = {
  pcm: (b64: string) => mic?.onPcm(pcmOf(b64)),
  micStarted: () => mic?.resolve(),
  micError: (msg: string) => { const m = mic; mic = null; m?.reject(new Error(msg)); },
  /// 原生那边停了（来电等打断）：已经录到的照样识别完
  micEnded: (reason: string | null) => { mic = null; if (reason) toast(reason); dictation?.stop(); },
  /// 转发的实时识别连接：open / message（服务器发来的文字）/ close
  speechSocket: (id: number, type: string, data?: string) => {
    const s = sockets.get(id);
    if (!s) return;
    if (type === "open") { s.readyState = 1; s.onopen?.(); }
    else if (type === "message") s.onmessage?.({ data });
    else { s.readyState = 3; sockets.delete(id); s.onclose?.(); }
  },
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
function cmd(name: string, a?: unknown, b?: unknown, c?: unknown): unknown {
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
    case "replaceAll": h.replaceAll(String(a ?? ""), Number(b ?? 0)); break;
    case "rebase": h.rebase(String(a ?? ""), String(b ?? ""), c === undefined ? undefined : Number(c)); break;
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

createRoot(document.getElementById("root")!).render(<App />);

Object.assign(window, {
  ardelva: {
    open: (o: Open) => { setNotes(o.notes); pending = o; setOpen(o); },
    notes: (list: NoteMeta[]) => setNotes(list),
    readOnly: (b: boolean) => setReadOnly(b),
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
