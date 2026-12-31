// 笔记编辑器：CodeMirror 6 + 实时预览。停止输入 0.8 秒后自动保存（带 baseRev）；
// 别处改了同一篇：没有未保存的修改时直接换成新内容，有的话下一次保存由服务器三方合并。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Annotation, ChangeSet, Compartment, EditorState, Prec, StateEffect, StateField, Text, Transaction, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, placeholder, drawSelection, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { syntaxHighlighting, HighlightStyle, indentUnit, syntaxTree } from "@codemirror/language";
import { copySelection, nativeSelectionCopy, pasteDocument } from "./documentCopy";
import { htmlToMarkdown } from "./pasteHtml";
import { autocompletion, closeBrackets, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { search, searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import { takeDiscardIfEmpty, takePendingCursor, takePendingLine, takePendingSub, setPendingCursor } from "./Templates";
import { merge3 } from "../../../src/notes/merge";
import { splitFrontmatterBlock } from "../../../src/notes/properties";
import { livePreview, refreshPreview } from "./livePreview";
import { headingSpec, linkSpec, toggleMarkSpec } from "./format";
import { insertCode, insertTable, slashSource } from "./slash";
import { selectionBar } from "./selectionBar";
import { uploadField, uploadFiles } from "./uploads";
import { dictationField } from "./dictation";
import { onPrefsChange, prefs } from "../../lib/prefs";
import { listExtensions, toggleListCommand } from "./listCommands";
import type { ListKind } from "../../../src/notes/lists";
import {
  acceptAllAiHunksInView,
  computeDiffHunks,
  inlineAiDiffExtension,
  inlineAiDiffField,
  setInlineAiDiff,
} from "./InlineAiDiff";
import { setSuggestions, suggestionsExtension, type SuggestionActions } from "./Suggestions";
import { SuggestionsAPI, useSuggestions, type PendingOp } from "../../lib/suggestions";
import type { OutlineItem } from "./Outline";
import { findBlock, findHeading, headingLinkText, newBlockId, ensureBlockId, parseStructure, parseSubpath } from "../../../src/notes/structure";
import { NotesAPI, TAB_CLIENT, baseName, cachedRaw, findFileFast, resolveNoteFast, useNotes, type NoteMeta } from "../../lib/notes";
import { draftSlot, type NoteDraft } from "../../lib/drafts";
import { createPortal } from "react-dom";
import { API, APIError } from "../../lib/api";
import { errorText, Lightbox, toast } from "../common";
import {
  blockMoveKeymap,
  commitMentionLinkInView,
  countDocumentStats,
  createNoteSearchPanel,
  markdownFoldParserExtension,
  markdownFoldingExtension,
  pasteUrlOverSelection,
  type DocumentStats,
  type MentionLinkOutcome,
  type SaveOutcome,
} from "./editorEnhancements";
import { TASK_LINE, parseTaskLine, setTaskDate, todoSuggestions } from "../../../src/notes/todo";
import { localToday, pickDate, shortDateLabel, useTodos } from "../../lib/todo";
import { lang, t as tr } from "../../lib/i18n";

export { commitMentionLinkInView, type MentionLinkOutcome, type SaveOutcome };

/// 正文从哪里开始：开头有属性（--- 块）时是它之后，否则是 0
const bodyStart = (md: string) => Math.min(splitFrontmatterBlock(md)?.end ?? 0, md.length);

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
  { tag: t.keyword, color: "var(--syn-kw)" },
  { tag: [t.string, t.special(t.string)], color: "var(--syn-str)" },
  { tag: t.comment, color: "var(--ink-3)", fontStyle: "italic" },
  { tag: [t.number, t.bool, t.atom], color: "var(--syn-num)" },
]);

/// 加粗 / 斜体 / 删除线 / 高亮 / 行内代码：有选区时包起来，再按一次取消（format.ts）
function toggleMark(mark: string) {
  return (view: EditorView) => { view.dispatch(toggleMarkSpec(view.state, mark)); return true; };
}

/// 设成 N 级标题（已经是这一级时变回正文）
function setHeading(level: number) {
  return (view: EditorView) => { view.dispatch(headingSpec(view.state, level)); return true; };
}

/// 前后不一样的标记（[[ ]] 等）：包起来，选中原来的文字
function wrapRange(view: EditorView, before: string, after: string) {
  const r = view.state.selection.main;
  const text = view.state.sliceDoc(r.from, r.to);
  view.dispatch({ changes: { from: r.from, to: r.to, insert: before + text + after }, selection: { anchor: r.from + before.length, head: r.from + before.length + text.length } });
  view.focus();
}

/// 跳转后短暂高亮目标所在的行
const flashEffect = StateEffect.define<number | null>();
const flashField = StateField.define({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(flashEffect)) v = e.value === null ? Decoration.none : Decoration.set([Decoration.line({ class: "cm-flash" }).range(tr.state.doc.lineAt(e.value).from)]);
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/// 「标题」「^块ID」在文中的位置
export function subpathPos(doc: string, sub: string): number | null {
  const { heading, block } = parseSubpath(sub);
  if (block) return findBlock(doc, block)?.from ?? null;
  if (heading) return findHeading(doc, heading)?.from ?? null;
  return null;
}

function scrollToPos(view: EditorView, pos: number) {
  view.dispatch({ effects: [EditorView.scrollIntoView(pos, { y: "start", yMargin: 80 }), flashEffect.of(pos)] });
  window.setTimeout(() => { if (view.dom.isConnected) view.dispatch({ effects: flashEffect.of(null) }); }, 1400);
}

export interface EditorHandle {
  copySource?: {id:string; base?:string};
  view: EditorView | null;
  /// 滚动到某个位置并闪一下
  jumpTo(pos: number): void;
  /// 跳到「标题」或「^块ID」，找不到返回 false
  jumpToSub(sub: string): boolean;
  insert(text: string): void;
  /// 前后一样的标记（** * ~~ == `）已经包着时去掉，否则包起来；不一样的（[[ ]]）照常包起来
  wrap(before: string, after: string): void;
  /// 行首加 / 去掉 prefix；prefix 是「## 」这样的标题时按标题处理（换级别，不叠加）
  linePrefix(prefix: string): void;
  /// 光标所在（选中的）行设成 level 级标题，0 = 正文；已经是这一级时变回正文
  heading(level: number): void;
  /// 上传文件，插到光标处（上传期间显示占位）
  upload(files: File[], append?: boolean): void;
  /// 选中的每一行变成 kind 列表（全部已经是时变回普通文字），有序列表重新编号
  list(kind: ListKind): void;
  /// 在光标处（单独成段）插入一张空表格，直接编辑第一格
  insertTable(): void;
  /// 在光标处插入代码块（选中了文字就把它放进代码块），光标放进去
  insertCode(): void;
  /// 整篇换成 text，光标放到 cursor（插入模板用；可以撤销）
  replaceAll(text: string, cursor: number): void;
  /// 外面（App 的同步）把内容从 base 改成了 next：把这处修改套到编辑器当前内容上，还没存的输入保留
  rebase(base: string, next: string, cursor?: number, revision?: number): void;
  /// 给光标所在行的待办设到期日（不是待办先变成待办），在 anchor 旁边弹出日期选择器
  setDue(anchor: HTMLElement): void;
  /// 马上保存没保存的修改；编辑器内容和服务器一致且未冲突时返回 true（导出 PDF 前用）
  saveNow(): Promise<boolean>;
  /// 当前编辑器已确认的服务端版本号
  getRev?(): number;
  /// 当前编辑器是否存在未落库的本地修改
  isDirty?(): boolean;
  /// 以文内逐块（Hunk）差异的方式展示 AI 修改建议，返回建议块数量
  showAiDiff?(before: string, after: string, label?: string): number;
  /// 通过编辑器事务安全替换指定原文区间为双链并立即保存（用于同标签页转链接，避免与自动保存互相覆盖）
  applyMentionLink?(from: number, to: number, expected: string, replacement: string): Promise<MentionLinkOutcome>;
}

/// 服务器那边来的修改（保存时合并、别处改了这篇）
const fromServer = Annotation.define<boolean>();

export type NoteSource = Pick<typeof NotesAPI, "read"|"save"> & {
  key:string;
  version?:string|number;
  copyBase?:string;
  table:import("./ViewSource").EmbedSource;
  list():NoteMeta[];
  image(file:NoteMeta):Promise<string|null>;
  changed?(content:string):void;
  mentions?(): { label: string; apply: string; detail: string }[];
  transient?:boolean;
  blocked?():boolean;
  allowChange?(before:string,after:string):boolean;
};

/// 每篇笔记当前打开着几个编辑器（新建的空灵感离开时才删）
const openEditors = new Map<string, number>();

/// 关掉编辑器时没能存进去的内容（笔记在这期间被并进了另一篇）：base 是最后存好的那版，cursor 是光标位置（编辑器没有焦点时没有）
const unsaved = new Map<string, { base: string; content: string; cursor?: number }>();
/// 笔记 from 被并进了同一路径的 to（两台设备各自新建了同一篇）：把 from 里还没存的字合并进 to，打开 to 时接着保存；
/// 合并不了就按原样交给保存去处理（另存冲突副本），不丢
export async function carryUnsaved(from: string, to: string): Promise<void> {
  await pendingSaves.get(`note:${from}`)?.catch(() => undefined);
  const left = unsaved.get(from);
  if (!left) return;
  const { note, content } = await NotesAPI.read(to);
  const merged = merge3(left.base, content ?? "", left.content);
  const text = merged.ok ? merged.text : left.content;
  draftSlot<NoteDraft>("note", to).write({ content: text, baseRev: merged.ok ? note.rev : 0 });
  draftSlot<NoteDraft>("note", from).write(undefined);
  unsaved.delete(from);
  if (left.cursor === undefined) return;
  // 光标留在刚才打的那段字后面
  const before = left.content.slice(Math.max(0, left.cursor - 40), left.cursor);
  const at = text.lastIndexOf(before);
  setPendingCursor(to, at < 0 ? Math.min(left.cursor, text.length) : at + before.length);
}
/// 每篇笔记在途的保存（含切换离开后的卸载保存）：同一篇重新打开前先等它落库，避免读到旧 rev
const pendingSaves = new Map<string, Promise<void>>();
function trackSave(key: string, work: () => Promise<void>): Promise<void> {
  const prev = pendingSaves.get(key);
  const next = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(work);
  pendingSaves.set(key, next);
  void next.finally(() => { if (pendingSaves.get(key) === next) pendingSaves.delete(key); });
  return next;
}

/// 等待指定笔记在途保存落库（供后台单文档写操作串行化）
export async function waitPendingSave(noteId: string, sourceKey = "note"): Promise<void> {
  const p = pendingSaves.get(`${sourceKey}:${noteId}`);
  if (p) await p.catch(() => undefined);
}

export function NoteEditor({ source, note, nativeCopy, nativeDocumentCopy, onOpen, onState, handle, onUpload, onOutline, jump, onTag, onAI, readOnly, selectionToolbar, onTemplate, onAiDiffResolved, hidden }: {
  source?: NoteSource;
  nativeCopy?: (text: string) => void;
  nativeDocumentCopy?: (text:string)=>void;
  /// 只读（App 的阅读模式）：照常排版、能点链接，不能编辑
  readOnly?: boolean;
  /// 嵌入双缓冲切篇期间的隐藏层：关闭 Lightbox / 纠错浮层避免穿透显示
  hidden?: boolean;
  /// 选中文字后浮出格式条（网页用；App 里有系统的选择菜单和键盘工具栏）
  selectionToolbar?: boolean;
  /// 「/」菜单里的「模板」（不给就不显示）
  onTemplate?: () => void;
  /// ⌘J，或单独一行写「@ai 指令」回车：AI 编辑（instruction 是直接执行的指令）
  onAI?: (view: EditorView, instruction?: string) => void;
  /// 文内 AI 差异审阅结束（接受/放弃/因手动编辑失效）时回调，用于刷新或清除选区锚点
  onAiDiffResolved?: (kind: "accepted" | "dismissed" | "invalidated", view: EditorView | null) => void;
  /// 点了 #标签
  onTag?: (tag: string) => void;
  note: NoteMeta;
  /// 打开后跳到哪里（「标题」或「^块ID」），n 变了就再跳一次
  jump?: { sub: string; n: number };
  /// 标题列表和光标所在的章节（大纲用）
  onOutline?: (items: OutlineItem[], active: number) => void;
  onOpen: (target: string) => void;
  onState: (s: SaveState, msg?: string) => void;
  handle?: (h: EditorHandle) => void;
  onUpload: (file: File) => Promise<string | null>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const rev = useRef(0);          // 编辑器内容基于的版本
  const saved = useRef("");       // 最后一次和服务器一致的内容
  const clientRef = useRef<string | undefined>(undefined); // 恢复的草稿所归属的原标签页标识（刷新后延续 ownBase）
  const current=useRef(source);
  current.current=source;
  const data=()=>current.current ?? NotesAPI;
  const saveKey = `${source?.key ?? "note"}:${note.id}`;
  const draft = draftSlot<NoteDraft>(source?.key??"note", note.id,source?.transient);
  const pathOf=()=>source ? note.path : useNotes.getState().notes[note.id]?.path ?? note.path;
  const checkpoint = useRef<number | null>(null);
  const remember = (content: string) => {
    if (checkpoint.current) clearTimeout(checkpoint.current);
    checkpoint.current = null;
    if(source && readOnlyRef.current) return;
    const snapshot = content === saved.current && !saving.current ? undefined : {
      content, baseRev: rev.current, client: clientRef.current ?? TAB_CLIENT,
      ...(current.current?.blocked?.() ? {manual:true} : {}),
    };
    draft.write(snapshot);
    return snapshot;
  };
  const timer = useRef<number | null>(null);
  const saving = useRef<Promise<void> | null>(null);
  const sinceSave = useRef<ChangeSet | null>(null); // 保存请求发出后用户又做的修改
  const detached = useRef<string | null>(null);      // 编辑器已关掉（切换了笔记）但还没保存的最终内容
  const retry = useRef<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const editable = useRef(new Compartment());
  const previewComp = useRef(new Compartment());
  const previewExtRef = useRef<Extension>([]);
  const [sourceMode, setSourceMode] = useState(false);
  const sourceModeRef = useRef(false);
  sourceModeRef.current = sourceMode;
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [aiDiffInfo, setAiDiffInfo] = useState<{ count: number; label?: string }>({ count: 0 });
  const [stats, setStats] = useState<DocumentStats>({ words: 0, chars: 0, readingMin: 0 });
  const [selWords, setSelWords] = useState(0);
  const statsTimer = useRef<number | null>(null);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const editableExt = (ro?: boolean) => [EditorView.editable.of(!ro), EditorState.readOnly.of(!!ro)];
  const personal = useNotes((s) => source ? undefined : s.notes[note.id]);
  const live=source ? note : personal;
  // 页面修改建议：就地显示在要改的地方（Suggestions.ts）
  const suggestVersion = useSuggestions((s) => s.versions[note.id] ?? 0);
  const suggestCount = useSuggestions((s) => s.counts[note.id] ?? 0);
  const suggestions = useRef<PendingOp[]>([]);
  const loadSuggestions = () => SuggestionsAPI.forNote(note.id).then((r) => {
    suggestions.current = r.suggestions;
    const v = viewRef.current;
    if (v) v.dispatch({ effects: setSuggestions.of(r.suggestions) });
  }).catch(() => undefined);
  const suggestActions = useRef<SuggestionActions>(null!);
  suggestActions.current = {
    // 先把没保存的修改发出去，服务器写进页面后照常走「别处改了这篇」：没有新的修改就重新载入，有的话下次保存时三方合并
    accept: async (id) => {
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      await save();
      await SuggestionsAPI.approve(id);
      await loadSuggestions();
    },
    reject: async (id) => { await SuggestionsAPI.reject(id); await loadSuggestions(); },
    edit: async (id, patch) => { await SuggestionsAPI.edit(id, patch); await loadSuggestions(); },
  };
  const cb = useRef({ onOpen, onState, onUpload, onOutline, onTag, onAI, onTemplate, onAiDiffResolved });
  cb.current = { onOpen, onState, onUpload, onOutline, onTag, onAI, onTemplate, onAiDiffResolved };
  const notesVersion = useNotes((s) => (source ? 0 : s.version));
  const hostPath = useNotes((s) => (source ? note.path : s.notes[note.id]?.path ?? note.path));
  const lastEmittedState = useRef<{ s: SaveState; msg?: string } | null>(null);
  const emitState = (s: SaveState, msg?: string) => {
    const prev = lastEmittedState.current;
    if (prev && prev.s === s && prev.msg === msg) return;
    lastEmittedState.current = { s, msg };
    cb.current.onState(s, msg);
  };
  useEffect(() => {
    lastEmittedState.current = null;
    setLightboxUrl(null);
    setSpeechFix(null);
  }, [note.id, hidden]);
  const sourceKey = source?.key;
  const sourceVersion = source?.version;
  useEffect(() => {
    const v = viewRef.current;
    if (!v || !v.dom.isConnected) return;
    // 自己刚完成的 800ms 正文自动保存（路径/标题/类型未变）不需要整篇重扫装饰器
    if (!source && useNotes.getState().lastApplyOnlyId === note.id) return;
    v.dispatch({ effects: refreshPreview.of(null) });
  }, [notesVersion, hostPath, sourceKey, sourceVersion, source, note.id]);
  const [speechFix, setSpeechFix] = useState<{ from: number; to: number; wrong: string; lead: string; trail: string; left: number; top: number } | null>(null);
  const openSpeechFix = (view: EditorView) => {
    const r = view.state.selection.main;
    if (r.empty || view.state.readOnly) return;
    const raw = view.state.sliceDoc(r.from, r.to);
    const wrong = raw.trim();
    if (!wrong || wrong.length > 20 || /[\r\n]/.test(wrong)) return;
    const leadLen = raw.length - raw.trimStart().length;
    const trailLen = raw.length - raw.trimEnd().length;
    const at = view.coordsAtPos(r.from);
    const left = Math.max(12, Math.min(window.innerWidth - 280, (at?.left ?? 24)));
    const top = Math.max(12, (at?.top ?? 80) - 52);
    setSpeechFix({
      from: r.from,
      to: r.to,
      wrong,
      lead: raw.slice(0, leadLen),
      trail: trailLen ? raw.slice(raw.length - trailLen) : "",
      left,
      top,
    });
  };
  const outlineTimer = useRef<number | null>(null);
  const outlineItemsRef = useRef<OutlineItem[]>([]);
  const outlineActiveRef = useRef<number>(-1);
  const computeActiveOutline = (items: OutlineItem[], head: number) => {
    let active = -1;
    for (let i = 0; i < items.length; i++) if (items[i].from <= head) active = i; else break;
    return active;
  };
  // 文档改动时重新解析大纲；仅光标移动时复用缓存的大纲列表，避免全篇 doc.toString() + parseStructure()
  const reparseOutline = (view: EditorView, target?: number, immediate = false) => {
    if (outlineTimer.current) clearTimeout(outlineTimer.current);
    const run = () => {
      outlineTimer.current = null;
      if (!cb.current.onOutline || !view.dom.isConnected) return;
      const items = parseStructure(view.state.doc.toString()).headings.map((h) => ({ level: h.level, text: h.text, from: h.from }));
      const active = computeActiveOutline(items, target ?? view.state.selection.main.head);
      outlineItemsRef.current = items;
      outlineActiveRef.current = active;
      cb.current.onOutline(items, active);
    };
    if (immediate) run();
    else outlineTimer.current = window.setTimeout(run, 150);
  };
  const syncOutlineActive = (view: EditorView, target?: number) => {
    if (!cb.current.onOutline || !view.dom.isConnected) return;
    const items = outlineItemsRef.current;
    const active = computeActiveOutline(items, target ?? view.state.selection.main.head);
    if (active === outlineActiveRef.current) return;
    outlineActiveRef.current = active;
    cb.current.onOutline(items, active);
  };
  const scheduleStats = (view: EditorView, immediate = false) => {
    const run = () => {
      if (!view.dom.isConnected) return;
      setStats(countDocumentStats(view.state.doc.toString()));
    };
    if (statsTimer.current) clearTimeout(statsTimer.current);
    if (immediate) { statsTimer.current = null; run(); }
    else statsTimer.current = window.setTimeout(run, 250);
  };
  const syncSelStats = (view: EditorView) => {
    const r = view.state.selection.main;
    if (r.empty) { setSelWords(0); return; }
    setSelWords(countDocumentStats(view.state.sliceDoc(r.from, r.to), false).words);
  };

  const save = async (opts?: { keepalive?: boolean }): Promise<SaveOutcome> => {
    const view = viewRef.current;
    if (!view || !draft.currentAccount() || (source && (readOnlyRef.current || current.current?.blocked?.()))) return { status: "skipped" };
    if (retry.current) { clearTimeout(retry.current); retry.current = null; }
    if (saving.current) { await saving.current; return save(opts); }
    const content = view.state.doc.toString();
    const sent = remember(content);
    if (!sent) { emitState("saved"); return { status: "unchanged", rev: rev.current, content }; }
    const path = pathOf();
    emitState("saving");
    sinceSave.current = ChangeSet.empty(content.length);
    let outcome: SaveOutcome = { status: "error" };
    saving.current = trackSave(saveKey, async () => {
      try {
        const r = await data().save({ id: note.id, path, baseRev: rev.current, content, client: clientRef.current }, opts);
        rev.current = Math.max(rev.current, r.note.rev);
        if (!r.conflict) clientRef.current = undefined;
        if (draft.read() === sent) draft.write(undefined);
        // 保存期间编辑器被关掉了（切换了笔记）：服务器的合并结果套到关掉时的最终内容上，不再碰已销毁的编辑器
        const apply = (server: string) => {
          const change = serverChange(content, server, sinceSave.current);
          if (!change) return;
          // 别处的修改不进撤销记录：⌘Z 只撤销自己的
          if (viewRef.current === view) view.dispatch({ changes: change, annotations: [fromServer.of(true), Transaction.addToHistory.of(false)] });
          else if (detached.current !== null) detached.current = change.apply(Text.of(detached.current.split("\n"))).toString();
        };
        if (r.content !== undefined && !r.conflict) {
          // 服务器合并了别处的修改：换成合并后的内容，保存期间又打的字保留
          saved.current = r.content;
          apply(r.content);
        } else if (r.conflict) {
          clientRef.current = undefined;
          saved.current = r.content ?? "";
          apply(saved.current);
          if (viewRef.current === view) {
            const now = view.state.doc.toString();
            if (now !== saved.current) remember(now);
            else draft.write(undefined);
            emitState("error", tr("和别处的修改冲突：你刚才的内容已另存为「{name}」", { name: baseName(r.conflict.path) }));
          }
          outcome = { status: "conflict", rev: rev.current, content: saved.current, conflictPath: r.conflict.path };
          return;
        } else saved.current = content;
        outcome = { status: "saved", rev: rev.current, content: saved.current };
        if (viewRef.current === view) {
          const now = view.state.doc.toString();
          if (now !== saved.current) remember(now);
          else draft.write(undefined);
          emitState(now === saved.current ? "saved" : "dirty");
        }
      } catch (e) {
        outcome = { status: "error" };
        if (viewRef.current !== view) return;
        emitState("error", tr("保存失败：{error}", { error: errorText(e) }));
        // 网络或服务器暂时的问题：过一会儿自动再试（编辑器还开着时；关掉后的保存由卸载逻辑处理）
        const status = e instanceof APIError ? e.status : 0;
        if (status === 0 || status === 429 || status >= 500) {
          retry.current = window.setTimeout(() => { retry.current = null; if (viewRef.current === view) void save(); }, 5000);
        }
      } finally {
        saving.current = null;
        sinceSave.current = null;
      }
    });
    await saving.current;
    return outcome;
  };

  // 关掉时有没有焦点：要在元素移出页面之前看
  const hadFocus = useRef(false);
  useLayoutEffect(() => () => { hadFocus.current = !!viewRef.current?.hasFocus; }, [note.id]);
  // 建立编辑器
  useEffect(() => {
    let disposed = false;
    setLoadError(null);
    openEditors.set(note.id, (openEditors.get(note.id) ?? 0) + 1);
    (pendingSaves.get(saveKey)?.catch(() => undefined) ?? Promise.resolve()).then(() => {
      if (disposed || !host.current) return;
      return data().read(note.id).then(({ note: n, content }) => {
      if (disposed || !host.current) return;
      saved.current = content ?? "";
      const prior = source && readOnlyRef.current ? undefined : draft.read();
      const restored = prior && prior.content !== saved.current ? prior : undefined;
      rev.current = restored?.baseRev ?? n.rev;
      clientRef.current = restored?.client;
      const initial = restored?.content ?? saved.current;
      if (prior && !restored) draft.write(undefined);
      const copySource = source ? source.copyBase ? {id:note.id,base:source.copyBase} : undefined : {id:note.id};
      const noteSource = () => current.current?.list() ?? useNotes.getState().notes;
      const notes = () => current.current?.list() ?? Object.values(useNotes.getState().notes);
      const fileByTarget = (target: string) => findFileFast(noteSource(), target);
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
          }).concat(notes().filter((x) => x.kind === "md" && x.id !== note.id && x.aliases?.length).flatMap((x) => x.aliases!.map((alias) => {
            const name = (names.get(baseName(x.path).toLowerCase()) ?? 0) > 1 ? x.path.replace(/\.md$/i, "") : baseName(x.path);
            return {
              label: alias, detail: tr("别名 → {name}", { name: baseName(x.path) }), type: "text", boost: x.mtime / 1e13 - 0.1,
              apply: (view: EditorView, _c: unknown, from: number, to: number) => {
                const close = view.state.sliceDoc(to, to + 2) === "]]";
                const insert = `${name}|${alias}` + (close ? "" : "]]");
                view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + name.length + alias.length + 3 } });
              },
            };
          }))),
          validFor: /^[^\[\]\n|#]*$/,
        };
      };
      /// 「[[笔记#」补全标题，「[[笔记#^」补全段落（选中没有 ID 的段落时给它加上 ^ID）
      const contentCache = new Map<string, { rev: number; content: string }>();
      const targetContent = async (target: string): Promise<{ note: NoteMeta | null; content: string } | null> => {
        if (!target) return { note: null, content: view.state.doc.toString() };
        const n = resolveNoteFast(noteSource(), target, note.path);
        if (!n) return null;
        if (n.id === note.id) return { note: null, content: view.state.doc.toString() };
        const c = contentCache.get(n.id);
        if (c && c.rev === n.rev) return { note: n, content: c.content };
        const r = await data().read(n.id);
        contentCache.set(n.id, { rev: r.note.rev, content: r.content ?? "" });
        return { note: r.note, content: r.content ?? "" };
      };
      // 待办里输入「@明天」「@周五」「@高」「@每周」：补全成 📅 日期、优先级、重复
      const completeTodo = (ctx: CompletionContext): CompletionResult | null => {
        const m = ctx.matchBefore(/(?:^|\s)@[^\s@]*$/);
        if (!m) return null;
        const line = ctx.state.doc.lineAt(ctx.pos);
        if (!TASK_LINE.test(line.text)) return null;
        const at = m.from + m.text.indexOf("@");
        const today = useTodos.getState().loaded ? useTodos.getState().today : localToday();
        const list = todoSuggestions(ctx.state.sliceDoc(at + 1, ctx.pos), today, lang);
        const query = ctx.state.sliceDoc(at + 1, ctx.pos).toLowerCase();
        const members = (current.current?.mentions?.() ?? []).filter(p => (p.label + " " + p.detail).toLowerCase().includes(query));
        if (!list.length && !members.length) return null;
        return {
          from: at, filter: false,
          options: [...members.map(p => ({ ...p, type: "variable", boost: 1 })), ...list.map((x, i) => {
            // 日期的说明按界面语言显示（插入的内容不变）
            const dm = /^(\S+) (\d{4}-\d{2}-\d{2})$/.exec(x.insert);
            return { label: "@" + x.label, detail: dm ? `${dm[1]} ${shortDateLabel(dm[2], today)}` : x.detail, apply: x.insert, boost: -i, type: "keyword" };
          })],
        };
      };
      const completeSub = async (ctx: CompletionContext): Promise<CompletionResult | null> => {
        const m = ctx.matchBefore(/\[\[([^\[\]\n|#]*)#(\^?)([^\[\]\n|]*)$/);
        if (!m) return null;
        const [, target, caret, query] = /\[\[([^\[\]\n|#]*)#(\^?)([^\[\]\n|]*)$/.exec(m.text)!;
        const src = await targetContent(target.trim());
        if (!src) return null;
        const from = ctx.pos - query.length - caret.length;
        const q = query.toLowerCase();
        const close = (v: EditorView, to: number) => v.state.sliceDoc(to, to + 2) === "]]";
        const st = parseStructure(src.content);
        if (!caret) {
          const last = query.split("#").pop()!.toLowerCase();
          return {
            from: ctx.pos - query.split("#").pop()!.length, filter: false,
            options: st.headings.filter((h) => h.text.toLowerCase().includes(last)).map((h) => ({
              label: headingLinkText(h.text), detail: "#".repeat(h.level), type: "keyword",
              apply: (v: EditorView, _c: unknown, f: number, to: number) => {
                const ins = headingLinkText(h.text) + (close(v, to) ? "" : "]]");
                v.dispatch({ changes: { from: f, to, insert: ins }, selection: { anchor: f + headingLinkText(h.text).length + 2 } });
              },
            })),
          };
        }
        const blocks = st.blocks.filter((b) => (!source || !src.note || b.id) && b.text.trim() && (b.text.toLowerCase().includes(q) || b.id?.toLowerCase().includes(q))).slice(0, 80);
        return {
          from, filter: false,
          options: blocks.map((b) => ({
            label: b.text.replace(/\s+/g, " ").slice(0, 80), detail: b.id ? `^${b.id}` : undefined, type: "text",
            apply: (v: EditorView, _c: unknown, f: number, to: number) => {
              const id = b.id ?? newBlockId();
              const ins = `^${id}` + (close(v, to) ? "" : "]]");
              const sel = { anchor: f + id.length + 3 };
              if (b.id) { v.dispatch({ changes: { from: f, to, insert: ins }, selection: sel }); return; }
              if (!src.note) {
                // 当前这篇：同一次修改里在段落末尾加 ID
                const cur = v.state.doc.toString();
                const nb = parseStructure(cur).blocks.find((x) => x.startLine === b.startLine && x.text === b.text);
                if (!nb) return;
                const tail = b.kind === "table" ? `\n\n^${id}` : ` ^${id}`;
                const changes = [{ from: f, to, insert: ins }, { from: nb.to, insert: tail }].sort((x, y) => x.from - y.from);
                v.dispatch({ changes, selection: { anchor: nb.to < f ? f + tail.length + id.length + 3 : sel.anchor } });
                return;
              }
              v.dispatch({ changes: { from: f, to, insert: ins }, selection: sel });
              // 别的笔记：读最新内容加 ID 后保存（服务器会和别处的修改合并）
              const tn = src.note;
              void data().read(tn.id).then(async (r) => {
                const res = ensureBlockId(r.content ?? "", b.startLine, id);
                if (!res || res.text === r.content) return;
                await data().save({ id: tn.id, path: r.note.path, baseRev: r.note.rev, content: res.text });
                contentCache.delete(tn.id);
              }).catch((e) => emitState("error", tr("给「{name}」加段落 ID 失败：{error}", { name: baseName(tn.path), error: errorText(e) })));
            },
          })),
        };
      };
      const livePreviewExt = livePreview({
        nativeCopy,
        reveal: () => prefs.reveal,
        openLink: (target) => cb.current.onOpen(target),
        exists: (target) => {
          const src = noteSource();
          return !!resolveNoteFast(src, target, note.path) || !!findFileFast(src, target);
        },
        host: () => source ? note : useNotes.getState().notes[note.id] ?? note,
        library:source ? {
          table:{index:()=>current.current!.table.index(),subscribe:fn=>current.current!.table.subscribe(fn),load:(spec,offset)=>current.current!.table.load(spec,offset),open:id=>current.current!.table.open(id)},
          list:()=>current.current!.list(),
          read:id=>current.current!.read(id),
        } : undefined,
        imageURL: (target) => {
          const f = fileByTarget(target.replace(/^\.\//, ""));
          return f ? source ? current.current!.image(f) : cachedRaw(f) : null;
        },
        imageKey: (target) => {
          const f = fileByTarget(target.replace(/^\.\//, ""));
          return f ? `${f.id}:${f.rev}:${f.hash}` : `missing:${target}`;
        },
        onImageClick: (url) => setLightboxUrl(url),
      });
      const aiDiffCb = {
        onAccepted: (v: EditorView) => { cb.current.onAiDiffResolved?.("accepted", v); },
        onDismissed: () => { cb.current.onAiDiffResolved?.("dismissed", viewRef.current); },
        onFailed: (reason: "readonly" | "stale") => {
          toast(reason === "readonly" ? tr("当前为只读模式，无法应用建议") : tr("正文已变动，建议已失效"));
        },
      };
      previewExtRef.current = livePreviewExt;
      const sourceModeExt = EditorView.editorAttributes.of({ class: "cm-source-mode" });
      const extensions: Extension[] = [
        editable.current.of(editableExt(readOnlyRef.current)),
        flashField,
        EditorState.changeFilter.of((tr) => {
          if (!tr.docChanged || tr.annotation(fromServer)) return true;
          if (tr.startState.readOnly) return false;
          if (!source) return true;
          return current.current?.allowChange?.(tr.startState.doc.toString(), tr.newDoc.toString()) ?? true;
        }),
        suggestionsExtension({
          accept: (id) => suggestActions.current.accept(id),
          reject: (id) => suggestActions.current.reject(id),
          edit: (id, patch) => suggestActions.current.edit(id, patch),
        }),
        inlineAiDiffExtension(aiDiffCb),
        history(), drawSelection(), highlightActiveLine(), indentUnit.of("  "),
        EditorView.lineWrapping,
        // 代码块按语言高亮（语言包用到时才加载），并关闭普通多行段落等非结构化块的默认折叠
        markdown({ base: markdownLanguage, addKeymap: true, codeLanguages: languages, extensions: [markdownFoldParserExtension] }),
        markdownFoldingExtension(),
        syntaxHighlighting(highlight),
        closeBrackets(),
        autocompletion({
          override: [slashSource(() => ({
            attach: (v) => pickFiles((files) => pasteFiles(files, v)),
            template: cb.current.onTemplate ? () => cb.current.onTemplate?.() : undefined,
            ai: cb.current.onAI ? (v) => cb.current.onAI?.(v) : undefined,
          })), completeTodo, completeSub, complete],
          icons: false,
        }),
        search({ top: true, createPanel: createNoteSearchPanel }),
        placeholder(tr("开始写… 输入「/」插入标题、表格等，[[ 链接其他笔记，# 加标签；⌘J 或「@ai 指令」让 AI 帮你改")),
        uploadField,
        dictationField,
        ...(selectionToolbar ? [selectionBar((v) => cb.current.onAI?.(v), openSpeechFix)] : []),
        previewComp.current.of(sourceModeRef.current ? sourceModeExt : livePreviewExt),
        Prec.high(keymap.of([
          { key: "Mod-b", run: toggleMark("**") },
          { key: "Mod-i", run: toggleMark("*") },
          { key: "Mod-e", run: toggleMark("`") },
          { key: "Mod-Shift-m", run: () => { setSourceMode((v) => !v); return true; } },
          { key: "Mod-Shift-x", run: toggleMark("~~") },
          { key: "Mod-Shift-h", run: toggleMark("==") },
          { key: "Mod-k", run: (v) => { v.dispatch(linkSpec(v.state)); return true; } },
          // ⌘⌥0 正文，⌘⌥1…6 标题
          ...[0, 1, 2, 3, 4, 5, 6].map((n) => ({ key: `Mod-Alt-${n}`, run: setHeading(n) })),
          { key: "Mod-s", run: () => { void save(); return true; } },
          { key: "Mod-j", run: (v) => { if (!cb.current.onAI) return false; cb.current.onAI(v); return true; } },
        ])),
        // 「@ai 指令」回车：去掉这行文字，在这里执行指令
        Prec.highest(keymap.of([{ key: "Enter", run: (v) => {
          const sel = v.state.selection.main;
          if (v.state.readOnly || !cb.current.onAI || !sel.empty) return false;
          const line = v.state.doc.lineAt(sel.head);
          const m = /^\s*[@＠]ai[\s:：]+(.+)$/i.exec(line.text);
          if (!m || sel.head !== line.to) return false;
          v.dispatch({ changes: { from: line.from, to: line.to }, selection: { anchor: line.from } });
          cb.current.onAI(v, m[1].trim());
          return true;
        } }])),
        // 列表项 Tab / Shift+Tab 缩进、删除 / 回车后重新编号（不在列表里时 Tab 照旧）
        listExtensions(),
        blockMoveKeymap(),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        EditorView.updateListener.of((u) => {
          const prevAi = u.startState.field(inlineAiDiffField, false);
          const nextAi = u.state.field(inlineAiDiffField, false);
          if (prevAi?.hunks !== nextAi?.hunks || prevAi?.label !== nextAi?.label) {
            setAiDiffInfo({ count: nextAi?.hunks.length ?? 0, label: nextAi?.label });
            if ((prevAi?.hunks.length ?? 0) > 0 && (nextAi?.hunks.length ?? 0) === 0 && u.docChanged && !u.transactions.some((tr) => tr.isUserEvent("input.ai"))) {
              cb.current.onAiDiffResolved?.("invalidated", u.view);
            }
          }
          if (u.docChanged) {
            reparseOutline(u.view);
            scheduleStats(u.view);
          } else if (u.selectionSet) {
            syncOutlineActive(u.view);
          }
          if (u.selectionSet || u.docChanged) syncSelStats(u.view);
          if (!u.docChanged || u.transactions.every(tr=>tr.annotation(fromServer))) return;
          current.current?.changed?.(u.state.doc.toString());
          if (sinceSave.current) sinceSave.current = sinceSave.current.compose(u.changes);
          if (!checkpoint.current) checkpoint.current = window.setTimeout(() => remember(u.view.state.doc.toString()), 200);
          emitState("dirty");
          if (timer.current) clearTimeout(timer.current);
          timer.current = window.setTimeout(() => void save(), 800);
        }),
        EditorView.domEventHandlers({
          mousedown: (e) => {
            const el = (e.target as HTMLElement | null)?.closest?.(".cm-tag");
            if (!el || !cb.current.onTag || e.button !== 0) return false;
            const t = (el.textContent ?? "").replace(/^#/, "").trim();
            if (!t) return false;
            e.preventDefault();
            cb.current.onTag(t);
            return true;
          },
          copy: (e,view) => (!!copySource && copySelection(e,view,copySource,nativeDocumentCopy)) || nativeSelectionCopy(e,view,nativeCopy),
          cut: (e,view) => nativeSelectionCopy(e,view,nativeCopy,true),
          paste: (e, view) => (!!copySource && pasteDocument(e,view,copySource,cb.current.onUpload,msg=>emitState("error",msg),!!nativeDocumentCopy)) || pasteFiles([...(e.clipboardData?.files ?? [])], view) || pasteUrlOverSelection(e.clipboardData, view, e) || pasteHtml(e.clipboardData, view, e),
        }),
        EditorView.contentAttributes.of({ spellcheck: "false", autocapitalize: "sentences", "aria-label": tr("正文"), "aria-multiline": "true" }),
      ];
      // 起始光标放在属性（开头的 --- 块）之后，不落在属性里
      const view: EditorView = new EditorView({ state: EditorState.create({ doc: initial, extensions, selection: { anchor: bodyStart(initial) } }), parent: host.current });
      viewRef.current = view;
      if (suggestions.current.length) view.dispatch({ effects: setSuggestions.of(suggestions.current) });
      reparseOutline(view, undefined, true);
      scheduleStats(view, true);
      const readHashSub = () => {
        const raw = typeof window !== "undefined" ? window.location.hash.replace(/^#/, "") : "";
        if (!raw) return "";
        try { return decodeURIComponent(raw).trim(); } catch { return raw.trim(); }
      };
      const jumpToSub = (sub: string) => {
        const pos = subpathPos(view.state.doc.toString(), sub);
        if (pos === null) return false;
        scrollToPos(view, pos);
        return true;
      };
      const jumpWithSettle = (sub: string) => {
        requestAnimationFrame(() => {
          if (!view.dom.isConnected) return;
          if (!jumpToSub(sub)) return;
          window.setTimeout(() => {
            if (!view.dom.isConnected) return;
            const p = subpathPos(view.state.doc.toString(), sub);
            if (p !== null) view.dispatch({ effects: EditorView.scrollIntoView(p, { y: "start", yMargin: 80 }) });
          }, 120);
        });
      };
      const ps = source ? undefined : takePendingSub(note.id);
      const initialSub = jumpRef.current?.sub || ps || (!source ? readHashSub() : "");
      if (initialSub) jumpWithSettle(initialSub);
      const replaceAll = (text: string, cursor: number) => {
        const old = view.state.doc.toString();
        // 只替换变了的部分，撤销时更准确
        let a = 0;
        while (a < old.length && a < text.length && old[a] === text[a]) a++;
        let b = 0;
        while (b < old.length - a && b < text.length - a && old[old.length - 1 - b] === text[text.length - 1 - b]) b++;
        view.dispatch({ changes: { from: a, to: old.length - b, insert: text.slice(a, text.length - b) }, selection: { anchor: Math.min(cursor, text.length) }, scrollIntoView: true });
        reparseOutline(view, undefined, true);
        view.focus();
      };
      handle?.({
        view, copySource,
        saveNow: async () => {
          if (timer.current) { clearTimeout(timer.current); timer.current = null; }
          const res = await save();
          return (res.status === "saved" || res.status === "unchanged") && !!viewRef.current && view.state.doc.toString() === saved.current;
        },
        getRev: () => rev.current,
        isDirty: () => viewRef.current === view && view.state.doc.toString() !== saved.current,
        showAiDiff: (before, after, label) => {
          if (view.state.readOnly || view.state.doc.toString() !== before) return 0;
          const hunks = computeDiffHunks(before, after);
          if (!hunks.length) return 0;
          const firstLine = Math.min(Math.max(1, hunks[0].startLine + 1), view.state.doc.lines);
          const pos = view.state.doc.line(firstLine).from;
          view.dispatch({
            effects: [setInlineAiDiff.of({ hunks, label }), EditorView.scrollIntoView(pos, { y: "center" })],
          });
          return hunks.length;
        },
        applyMentionLink: (from, to, expected, replacement) =>
          commitMentionLinkInView(
            view,
            () => viewRef.current === view,
            () => rev.current,
            () => {
              if (timer.current) { clearTimeout(timer.current); timer.current = null; }
              return save();
            },
            from,
            to,
            expected,
            replacement,
          ),
        jumpTo: (pos) => {
          // 大纲跟随跳转，保留选区，也不唤起手机键盘。继续编辑时再跟随光标。
          const target = Math.max(0, Math.min(pos, view.state.doc.length));
          scrollToPos(view, target);
          syncOutlineActive(view, target);
        },
        jumpToSub,
        insert: (text) => { view.dispatch(view.state.replaceSelection(text)); view.focus(); },
        wrap: (a, b) => {
          if (a === b && /^(\*\*?|__?|~~|==|`)$/.test(a)) { view.dispatch(toggleMarkSpec(view.state, a)); view.focus(); }
          else wrapRange(view, a, b);
        },
        insertTable: () => insertTable(view),
        insertCode: () => insertCode(view),
        heading: (level) => { view.dispatch(headingSpec(view.state, level)); view.focus(); },
        upload: (files, append) => { pasteFiles(files, view, append); },
        linePrefix: (prefix) => {
          // 「## 」这样的标题：换级别而不是叠加（App 的键盘工具栏也走这里）
          const hm = /^(#{1,6}) $/.exec(prefix);
          if (hm) { view.dispatch(headingSpec(view.state, hm[1].length)); view.focus(); return; }
          const l = view.state.doc.lineAt(view.state.selection.main.head);
          const has = l.text.startsWith(prefix);
          view.dispatch({ changes: has ? { from: l.from, to: l.from + prefix.length } : { from: l.from, insert: prefix } });
          view.focus();
        },
        list: (kind) => { toggleListCommand(view, kind); view.focus(); },
        setDue: (anchor) => {
          if (view.state.readOnly) return;
          const l = view.state.doc.lineAt(view.state.selection.main.head);
          if (/^\s*#{1,6}\s/.test(l.text)) {
            toast(tr("请先将光标放在待办或正文行上"));
            return;
          }
          const cur = parseTaskLine(l.text)?.due ?? null;
          const lineNo = l.number;
          // 先弹出可见的日期选择浮层，用户真正选中日期后再把普通行转为待办并写入 📅，取消时不改动原文
          pickDate(anchor, cur, (v) => {
            if (view.state.readOnly || !view.dom.isConnected) return;
            const ln = view.state.doc.line(Math.min(lineNo, view.state.doc.lines));
            if (/^\s*#{1,6}\s/.test(ln.text)) return;
            let text = ln.text;
            if (!parseTaskLine(text)) {
              if (!v) return;
              // 普通列表项「- 文字」→「- [ ] 文字」；其他行前面加「- [ ] 」
              const lm = /^(\s*)([-*+]|\d+[.)]) (?!\[.\] )/.exec(text);
              if (lm) {
                text = text.slice(0, lm[0].length) + "[ ] " + text.slice(lm[0].length);
              } else {
                const ws = /^\s*/.exec(text)?.[0] ?? "";
                text = ws + "- [ ] " + text.slice(ws.length);
              }
            }
            const next = setTaskDate(text, "due", v);
            if (next !== ln.text) {
              view.dispatch({ changes: { from: ln.from, to: ln.to, insert: next }, userEvent: "input.task" });
            }
            view.focus();
          });
        },
        replaceAll,
        rebase: (base, next, cursor, revision) => {
          if (revision!==undefined) rev.current=revision;
          const doc = view.state.doc.toString();
          const local = serverChange(base, doc, null);
          // 编辑器里没有还没存的输入：和整篇替换一样，光标放到改动处
          if (!local) { replaceAll(next, cursor ?? view.state.selection.main.head); return; }
          const change = serverChange(base, next, local);
          if (change) view.dispatch({ changes: change });
        },
      });
      const pl = source ? undefined : takePendingLine(note.id);
      if (pl !== undefined && pl < view.state.doc.lines) {
        const l = view.state.doc.line(pl + 1);
        requestAnimationFrame(() => { scrollToPos(view, l.from); view.dispatch({ selection: { anchor: l.to } }); });
      }
      const pc = source ? undefined : takePendingCursor(note.id);
      if (pc !== undefined) { view.dispatch({ selection: { anchor: Math.min(Math.max(pc, bodyStart(view.state.doc.toString())), view.state.doc.length) }, scrollIntoView: true }); view.focus(); }
      // 新建的空笔记直接进入编辑；内容到之前已经点了别处（例如打开了「更多」菜单）就不抢焦点，免得把菜单关掉
      const idle = !document.activeElement || document.activeElement === document.body || view.dom.contains(document.activeElement);
      if (!source && idle && (!saved.current || saved.current.length < 40)) view.focus();
      cb.current.onState(restored ? "dirty" : "saved");
      if (restored) timer.current = window.setTimeout(() => void save(), 800);
      });
    }).catch((e) => { if (!disposed) setLoadError(errorText(e)); });

    // 关页面、切到后台：有没保存的修改就立刻发出去（keepalive 让请求在页面关掉后还能发完）
    const flush = () => {
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      const v = viewRef.current;
      if (v && (saving.current || v.state.doc.toString() !== saved.current)) {
        remember(v.state.doc.toString());
        void save({ keepalive: true });
      }
    };
    const onHidden = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHidden);
    const online = () => { if (draft.read()) void save(); };
    window.addEventListener("online", online);
    const onHashChange = () => {
      if (source || jumpRef.current) return;
      const v = viewRef.current;
      if (!v || !v.dom.isConnected) return;
      const raw = window.location.hash.replace(/^#/, "");
      if (!raw) return;
      let sub = raw;
      try { sub = decodeURIComponent(raw); } catch { /* keep raw */ }
      const pos = subpathPos(v.state.doc.toString(), sub.trim());
      if (pos !== null) scrollToPos(v, pos);
    };
    if (!source) window.addEventListener("hashchange", onHashChange);
    // 设置里改了「露出原文的方式」：重新排版
    const offPrefs = onPrefsChange(() => viewRef.current?.dispatch({ effects: refreshPreview.of(null) }));
    return () => {
      disposed = true;
      openEditors.set(note.id, (openEditors.get(note.id) ?? 1) - 1);
      window.removeEventListener("online", online);
      if (!source) window.removeEventListener("hashchange", onHashChange);
      offPrefs();
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHidden);
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      if (retry.current) { clearTimeout(retry.current); retry.current = null; }
      const v = viewRef.current;
      viewRef.current = null;
      if (!v) return;
      // 切换笔记时把没保存的修改发出去：等正在进行的保存结束（它返回的合并结果会套到 detached 上），用它返回的版本号
      detached.current = v.state.doc.toString();
      const leaving = remember(detached.current);
      const cursor = hadFocus.current ? v.state.selection.main.head : undefined;
      const discard = takeDiscardIfEmpty(note.id, pathOf()) && !current.current;
      v.destroy();
      void trackSave(saveKey, async () => {
        const content = detached.current;
        detached.current = null;
        // 换了排版、编辑器重建时同一篇马上又打开了：不算离开
        if (discard) await new Promise(r => setTimeout(r, 0));
        if (discard && content !== null && content.trim() === "" && !openEditors.get(note.id)) {
          draft.write(undefined);
          try { await NotesAPI.remove({ id: note.id }, rev.current || undefined); } catch { /* 删不掉就留着这篇空笔记 */ }
          return;
        }
        if (content === null || !leaving || !draft.currentAccount() || current.current?.blocked?.()) return;
        if (draft.enabled && draft.read() !== leaving) return;
        const snapshot = remember(content);
        if (!snapshot) return;
        const path = pathOf();
        const body = { id: note.id, path, baseRev: rev.current, content, client: clientRef.current };
        try {
          await data().save(body);
          if (draft.read() === snapshot) draft.write(undefined);
        } catch (e) {
          /* 草稿仍在，重新打开时从原 baseRev 合并 */
          if (!source && e instanceof APIError && e.status === 409) unsaved.set(note.id, { base: saved.current, content, cursor });
        }
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.id]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: editable.current.reconfigure(editableExt(readOnly)) });
  }, [readOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const ext = sourceMode ? EditorView.editorAttributes.of({ class: "cm-source-mode" }) : previewExtRef.current;
    view.dispatch({ effects: previewComp.current.reconfigure(ext) });
  }, [sourceMode]);

  useEffect(() => () => {
    if (statsTimer.current) clearTimeout(statsTimer.current);
    if (outlineTimer.current) clearTimeout(outlineTimer.current);
  }, []);

  // 页面修改建议：打开时、服务器说这一页的建议变了时（新增、处理了、页面内容变了）重新拉
  useEffect(() => {
    if (source) return;
    if (suggestVersion === 0 && suggestCount === 0 && useSuggestions.getState().loaded) return;
    void loadSuggestions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note.id, suggestVersion, suggestCount > 0]);

  // 打开后（或再次点同一篇的链接）跳到指定的标题 / 段落
  const jumpRef = useRef(jump);
  jumpRef.current = jump;
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jump) return;
    const pos = subpathPos(view.state.doc.toString(), jump.sub);
    if (pos !== null) {
      scrollToPos(view, pos);
      const t = window.setTimeout(() => {
        if (!view.dom.isConnected) return;
        const p = subpathPos(view.state.doc.toString(), jump.sub);
        if (p !== null) view.dispatch({ effects: EditorView.scrollIntoView(p, { y: "start", yMargin: 80 }) });
      }, 120);
      return () => clearTimeout(t);
    }
  }, [jump?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  // 别处修改了这篇：没有未保存的修改就重新载入
  useEffect(() => {
    const view = viewRef.current;
    if (source?.transient || !view || !live || live.rev <= rev.current || saving.current) return;
    if (view.state.doc.toString() !== saved.current) return; // 有未保存的修改：下次保存时合并
    data().read(note.id).then(({ note: n, content }) => {
      if (viewRef.current !== view || n.rev <= rev.current || view.state.doc.toString() !== saved.current) return;
      rev.current = n.rev;
      saved.current = content ?? "";
      replaceDoc(view, saved.current, view.state.doc.toString());
      reparseOutline(view, undefined, true);
    }).catch(() => undefined);
  }, [live?.rev, note.id, live]);

  /// 粘贴网页内容（对话里选中复制的回答等）：HTML 转成 Markdown，列表、粗体、标题、链接不丢；在代码里照常粘纯文字
  function pasteHtml(data: DataTransfer | null, view: EditorView, e: ClipboardEvent): boolean {
    if(view.state.readOnly)return false;
    const html = data?.getData("text/html");
    if (!html) return false;
    const pos = view.state.selection.main.from;
    for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(view.state).resolveInner(pos, -1); n; n = n.parent) {
      if (/^(FencedCode|CodeBlock|InlineCode|CodeText)$/.test(n.name)) return false;
    }
    let md: string | null = null;
    try { md = htmlToMarkdown(html); } catch { return false; }
    if (!md) return false;
    e.preventDefault();
    view.dispatch(view.state.replaceSelection(md), { userEvent: "input.paste", scrollIntoView: true });
    return true;
  }

  /// 粘贴、拖进来、「/」菜单选的文件：上传期间显示占位，传完插入 ![[文件名]]（uploads.ts）
  function pasteFiles(files: File[], view: EditorView, append = false): boolean {
    if (!files.length) return false;
    if(view.state.readOnly)return false;
    uploadFiles(view, files, (f) => cb.current.onUpload(f), (msg) => cb.current.onState("error", msg), append);
    return true;
  }

  if (loadError) return <div className="empty">{loadError}</div>;
  // Capture external files across the whole editor, including preview widgets
  // and empty margins. Leave text drags to CodeMirror's native move handler.
  return <>
    {aiDiffInfo.count > 0 && (
      <div className="ai-review-banner" role="region" aria-label={tr("AI 修改审阅")}>
        <span className="ai-review-title">
          {aiDiffInfo.label || tr("AI 建议了 {n} 处改动，可逐块接受或忽略", { n: aiDiffInfo.count })}
        </span>
        <button
          type="button"
          className="btn sm primary"
          disabled={readOnly}
          onClick={() => {
            if (!viewRef.current) return;
            acceptAllAiHunksInView(viewRef.current, {
              onAccepted: (v) => cb.current.onAiDiffResolved?.("accepted", v),
              onFailed: (reason) => toast(reason === "readonly" ? tr("当前为只读模式，无法应用建议") : tr("正文已变动，建议已失效")),
            });
          }}
        >
          {tr("全部接受")}
        </button>
        <button
          type="button"
          className="btn sm ghost"
          onClick={() => {
            viewRef.current?.dispatch({ effects: setInlineAiDiff.of(null) });
            cb.current.onAiDiffResolved?.("dismissed", viewRef.current);
          }}
        >
          {tr("全部放弃")}
        </button>
      </div>
    )}
    <div className="note-editor" ref={host}
      onDragOverCapture={e=>{
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = readOnly ? "none" : "copy";
      }}
      onDropCapture={e=>{
        const files = Array.from(e.dataTransfer.files);
        if (!files.length) return;
        e.preventDefault();
        e.stopPropagation();
        const view = viewRef.current;
        if (!view || view.state.readOnly) return;
        const pos = view.posAtCoords({x:e.clientX,y:e.clientY},false);
        view.dispatch({selection:{anchor:pos}});
        pasteFiles(files,view);
      }}
    />
    <div className="note-status-bar" aria-live="polite">
      <span className="note-status-counts">
        {selWords > 0
          ? tr("已选 {sel} 字 / 共 {total} 字", { sel: selWords.toLocaleString(), total: stats.words.toLocaleString() })
          : stats.readingMin > 0
            ? tr("{total} 字 · 约 {min} 分钟", { total: stats.words.toLocaleString(), min: stats.readingMin })
            : tr("{total} 字", { total: stats.words.toLocaleString() })}
      </span>
      {!readOnly && (
        <button
          type="button"
          className={`note-mode-btn${sourceMode ? " on" : ""}`}
          title={tr("切换实时预览与 Markdown 源码模式（⌘⇧M）")}
          aria-pressed={sourceMode}
          onClick={() => setSourceMode((v) => !v)}
        >
          {sourceMode ? tr("实时预览") : tr("源码")}
        </button>
      )}
    </div>
    {lightboxUrl && createPortal(<Lightbox url={lightboxUrl} onClose={() => setLightboxUrl(null)} />, document.body)}
    {speechFix && createPortal(
      <SpeechFixPopover
        wrong={speechFix.wrong}
        left={speechFix.left}
        top={speechFix.top}
        onClose={() => { setSpeechFix(null); viewRef.current?.focus(); }}
        onSave={async (right) => {
          await API.addSpeechFix(speechFix.wrong, right);
          const view = viewRef.current;
          if (view && view.dom.isConnected && !view.state.readOnly) {
            const current = view.state.sliceDoc(speechFix.from, speechFix.to);
            if (current.trim() === speechFix.wrong) {
              const replacement = speechFix.lead + right + speechFix.trail;
              view.dispatch({
                changes: { from: speechFix.from, to: speechFix.to, insert: replacement },
                selection: { anchor: speechFix.from + replacement.length },
              });
            }
          }
          setSpeechFix(null);
          toast(tr("已加入语音纠错：{wrong} → {right}", { wrong: speechFix.wrong, right }));
          viewRef.current?.focus();
        }}
      />,
      document.body
    )}
  </>;
}

/// 选中错词后的一键语音纠错浮窗：保存至 /api/memory/speech-fixes 并原位替换当前选词
function SpeechFixPopover({ wrong, left, top, onClose, onSave }: {
  wrong: string; left: number; top: number;
  onClose: () => void;
  onSave: (right: string) => Promise<void>;
}) {
  const [right, setRight] = useState(wrong);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(); }
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  const clean = right.trim();
  const canSave = !saving && !!clean && clean !== wrong && clean.length <= 40;
  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    setErr(null);
    try {
      await onSave(clean);
    } catch (e) {
      setErr(errorText(e));
      setSaving(false);
    }
  };

  return (
    <div ref={boxRef} className="speech-fix-pop" style={{ left, top }} role="dialog" aria-label={tr("语音纠错")}>
      <div className="speech-fix-row">
        <span className="speech-fix-wrong" title={wrong}>{wrong}</span>
        <span className="speech-fix-arrow">→</span>
        <input
          ref={inputRef}
          className="speech-fix-input"
          value={right}
          maxLength={40}
          disabled={saving}
          placeholder={tr("正确写法")}
          onChange={(e) => setRight(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <button type="button" className="btn sm primary" disabled={!canSave} onClick={() => void submit()}>
          {saving ? tr("保存中…") : tr("保存")}
        </button>
      </div>
      {err && <div className="speech-fix-err">{err}</div>}
    </div>
  );
}

/// 服务器返回的内容和提交的不一样：把「提交的 → 服务器的」这处差异，映射到保存期间用户又做的修改之后
function serverChange(sent: string, server: string, since: ChangeSet | null): ChangeSet | null {
  if (sent === server) return null;
  let a = 0;
  while (a < sent.length && a < server.length && sent[a] === server[a]) a++;
  let b = 0;
  while (b < sent.length - a && b < server.length - a && sent[sent.length - 1 - b] === server[server.length - 1 - b]) b++;
  const change = ChangeSet.of([{ from: a, to: sent.length - b, insert: server.slice(a, server.length - b) }], sent.length);
  return since ? change.map(since) : change;
}

/// 把编辑器内容换成 next，尽量让光标留在原来的地方（按差异前后缀映射）
function replaceDoc(view: EditorView, next: string, prev: string) {
  if (next === prev) return;
  let a = 0;
  while (a < prev.length && a < next.length && prev[a] === next[a]) a++;
  let b = 0;
  while (b < prev.length - a && b < next.length - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
  view.dispatch({ changes: { from: a, to: prev.length - b, insert: next.slice(a, next.length - b) }, annotations: [fromServer.of(true), Transaction.addToHistory.of(false)] });
}

/// 选文件（可以多选）
function pickFiles(cb: (files: File[]) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.onchange = () => { const list = [...(input.files ?? [])]; if (list.length) cb(list); };
  input.click();
}
