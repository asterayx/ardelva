import { canMakeApp, openApps } from "../lib/lightApps";
import { TableActivityPanel, dayFor } from "./notes/TableActivity";
import { isDocument } from "../../src/notes/documentBrief";
import { DocumentPreview } from "./notes/DocumentPreview";
import { AttachmentImage } from "./AttachmentImage";
import { imageType } from "../lib/teamImage";
import {openNoteLink} from "./notes/openNoteLink";
import { DocumentMenu } from "./notes/DocumentMenu";
import { writingSettings } from "../../src/notes/writing";
import { WritingAssistant, pruneWriting } from "./WritingAssistant";
import { CompanyRooms } from "./Enterprise";
import {LibraryMatches} from "./notes/LibrarySearch";
import {NotePage,NoteControls,SaveBadge,useNoteLayout} from "./notes/NotePage";
import { ShareDialog } from "./LinkSharing";
import { BlogPublishDialog } from "./BlogSite";
import { inSiteFolder } from "../../src/siteContent";
import {renderOrganizationTemplate,type OrganizationTemplate} from "./notes/OrganizationTemplates";
// 笔记页：实时预览编辑器 + 反向链接、大纲、助理侧栏。文件树在侧栏「知识库」下面（ui/notes/Tree.tsx）。
// 没打开笔记时（/notes）是知识库首页：全文搜索、标签、空库说明；手机上文件树在侧栏抽屉里。
import { keys, lang, t } from "../lib/i18n";
import { EditorView } from "@codemirror/view";
import { OPEN_EVENT as PROPS_OPEN_EVENT } from "./notes/Properties";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useLocation, useSearch } from "wouter";
import {
  ChevronDown, ChevronLeft, ChevronRight, FilePlus, Table2, FileText, FileUp, FolderPlus, History, FolderTree,
  Link2, Pencil, BookOpen, Search, Trash2, Download, Hash, X,
  ListTree, Command as CommandIcon, SquarePen, Puzzle, ArrowUpRight, Copy, CalendarDays, Tags, LayoutTemplate, Settings2, Sparkles, ListTodo, CalendarClock, NotebookPen, CornerDownRight, Plus, FolderInput, RotateCcw, FileDown, Loader2,
  RefreshCw, Smile, Columns2, Archive, Globe2,
} from "lucide-react";
import { pinMenuItem, usePins } from "../lib/pins";
import { MAX_ATTACHMENT_BYTES, NotesAPI, baseName, buildDisambiguatedWikiLink, cachedRaw, cachedText, normalizePath, openAttachment, parentDir, resolveLink, resolveValidatedMention, safeFileName, useNotes, type NoteMeta, type UnlinkedMentionMatch } from "../lib/notes";
import { rememberTodayJournal, todayJournalId } from "./MobileTabs";
import { HtmlCard, HtmlViewer, isHtmlFile } from "./HtmlPreview";
import { auth, openAppTab, saveBlob, saveBlobUrl } from "../lib/api";
import { isInspiration, newNotePath } from "../lib/personalNote";
import { InspirationTask } from "./notes/InspirationTask";
import { TranslateNote } from "./notes/TranslateNote";
import { LibraryChoice, LibraryNav, PersonalTags, SideTables } from "./notes/LibraryNav";
import { useLibraryTab, useLibrarySelection, newPersonalTable, showPersonal } from "../lib/libraryNavigation";
import { PdfExportsAPI, busyTip, floatTip, usePdfExports, type PdfExport } from "../lib/pdfExports";
import { Modal, TopBar, errorText, formatSize, formatTime, toast, useConfirm } from "./common";
import { NoteSurface } from "./notes/NoteSurface";
import { NoteEditor, carryUnsaved, waitPendingSave, type EditorHandle, type SaveState } from "./notes/NoteEditor";
import { copyDocument } from "./notes/documentCopy";
import { bodyRange } from "./notes/readingSelect";
import { undo } from "@codemirror/commands";
import { applyNoteEdit, anchorLabel, captureAnchor, placeText, resolveAnchor, unwrapAnswer, type NoteAnchor } from "../lib/noteAnchor";
import { MeetingBar, RecordingPill } from "./notes/Meeting";
import { ConflictBar } from "./notes/ConflictMerge";
import { compactDiff, lineDiff } from "../lib/linediff";
import { MeetingsAPI, meetingOfNote, useMeetings } from "../lib/meetings";
import { useStore } from "../lib/store";
import { useSuggestions } from "../lib/suggestions";
import { FileBreadcrumb } from "./notes/FileBreadcrumb";
import { RowMenu, revealFolder, openDirs, treeActions } from "./notes/Tree";
import { LibraryCreateActions, RecentDocuments } from "./notes/RecentDocuments";

import { documentsOnly, inFolder, isSpecial, useSpecialFolders } from "./notes/special";
import { NoteIcon, registerIconEditor } from "./notes/NoteIcon";
import { useSidebar } from "../lib/sidebar";
import type { TaskItem } from "../lib/todo";
import { CommandPalette, QuickSwitcher, touchRecent, type Command } from "./notes/Palette";
import { Outline, type OutlineItem } from "./notes/Outline";
import { AgentPanel } from "./AgentPanel";
import { usePagesSync } from "../lib/pages";
import { useAgentRequest } from "../lib/agentRequest";
import { NewPageDialog, type NewPageInit } from "./notes/NewPage";
import { useNewPageRequest } from "../lib/newPage";
import { parentKey, parentTarget, withParent, type PageEntry } from "../../src/notes/pages";
import { isMarkdown, linkKey, pathKey } from "../../src/notes/paths";
import { DEFAULT_TEMPLATES, DEFAULT_TEMPLATES_EN } from "../../src/notes/template";
import { existsIn, localName } from "../../src/notes/lang";
import { NoteTableLinks } from "./TableLinks";
import {
  TemplatePicker, insertFromTemplate, notesWithTag, renderFromTemplate, setPendingCursor, setPendingLine,
  templatesIn, todayPath, useNoteSettings,
} from "./notes/Templates";


const AGENT_KEY = "ardelva.notes.agent";
/// 最近显示过的笔记和它的路径（页面重新挂载后还在）
let lastSeen: { id: string; path: string } | null = null;

export function NotesPage({ menu, id }: { menu: ReactNode; id?: string }) {
  const [, navigate] = useLocation();
  const search = useSearch();
  useEffect(() => {
    const tab = new URLSearchParams(search).get("tab");
    if (tab === "files" || tab === "tables" || tab === "tags") showPersonal(tab);
  }, [search]);
  const notesMap = useNotes((s) => s.notes);
  const loaded = useNotes((s) => s.loaded);
  const loadError = useNotes((s) => s.error);
  const notes = useMemo(() => Object.values(notesMap), [notesMap]);
  // 删除了的文档，写作助理里它的流程和内容也放掉
  useEffect(() => { if (loaded) pruneWriting((id) => !!notesMap[id] && !notesMap[id].deleted); }, [notesMap, loaded]);
  const note = id ? notesMap[id] : undefined;
  // 两台设备各自新建了同一路径的笔记（最常见的是当天手帐），同步后只留服务器上那篇，内容已经合并进去：
  // 正开着被并掉的那篇时，跟到同一路径现存的那篇，不停在「笔记不存在」
  if (note) lastSeen = { id: note.id, path: note.path };
  const gone = !!id && loaded && !note;
  const kept = gone && lastSeen?.id === id ? notes.find((n) => n.path === lastSeen!.path)?.id : undefined;
  // 只在「开着的这篇还在不在」变化时跑：问今天的手帐会更新清单，依赖清单会反复重来
  useEffect(() => {
    if (!gone) return;
    const journal = id === todayJournalId();
    if (!kept && !journal) return;
    let live = true;
    void (async () => {
      // 这篇还没显示过就被并掉了：重新问今天的手帐是哪篇
      const to = kept ?? (await NotesAPI.today()).id;
      if (!live || to === id) return;
      await carryUnsaved(id!, to).catch(() => {});
      if (!live) return;
      if (journal) rememberTodayJournal(to);
      navigate(`/notes/${to}`, { replace: true });
    })().catch(() => {});
    return () => { live = false; };
  }, [id, gone, kept, navigate]);
  // 模板、技能文件夹不在文件树里：面包屑点它们回到各自的管理页
  const special = useSpecialFolders();
  const openFolder = (dir: string) => (inFolder(dir, special.templates) ? navigate("/templates") : inFolder(dir, special.skills) ? navigate("/skills") : revealFolder(dir));
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{ note: NoteMeta; snippet: string }[] | null>(null);
  const [saveState, setSaveStateRaw] = useState<{ s: SaveState; msg?: string }>({ s: "saved" });
  const setSaveState = useCallback((s: SaveState, msg?: string) => {
    setSaveStateRaw((prev) => (prev.s === s && prev.msg === msg ? prev : { s, msg }));
  }, []);
  /// 笔记里点了网页附件的链接：在全屏网页预览里打开（脚本能运行）
  const [webFile, setWebFile] = useState<{ note: NoteMeta; html: string } | null>(null);
  const [disambiguate, setDisambiguate] = useState<{ target: string; sub: string; candidates: NoteMeta[] } | null>(null);
  const [nset] = useNoteSettings();
  const journalDay = useMemo(() => note?.kind === "md" ? dayFor(note.path, nset) : null, [note?.kind, note?.path, nset]);
  const meetings = useMeetings((s) => s.list);
  const meetingsVersion = useStore((s) => s.meetingsVersion);
  const notesSeq = useNotes((s) => s.seq);
  // 会议列表：别的设备新建了会议、转写有进度时刷新
  useEffect(() => {
    const t = setTimeout(() => void useMeetings.getState().refresh(), 300);
    return () => clearTimeout(t);
  }, [meetingsVersion, notesSeq]);
  const [tag, setTag] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [history, setHistory] = useState<NoteMeta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const editor = useRef<EditorHandle | null>(null);
  // 改这篇的图标时直接改编辑器里的内容
  useEffect(() => {
    if (!note || note.kind !== "md") return;
    registerIconEditor({ id: note.id, view: () => editor.current?.view ?? null });
    return () => registerIconEditor(null);
  }, [note?.id, note?.kind]);
  // 导出 PDF：先保存，再交给服务器在后台生成（不锁笔记，也不用等）；完成后在菜单里下载
  const pdfJob = usePdfExports((st) => (note ? st.byNote[note.id] : undefined));
  useEffect(() => { if (note?.kind === "md" && !auth.localLibrary) void PdfExportsAPI.refresh(note.id); }, [note?.id, note?.kind]);
  const runExport = async (n: NoteMeta, force = false) => {
    try {
      const h = n.id === note?.id ? editor.current : null;
      if (h && !(await h.saveNow())) throw new Error(t("笔记还没保存好，没有导出。请稍后再试"));
      const job = await PdfExportsAPI.submit(n.id, force);
      if (!job) {
        openAppTab(`/print/${n.id}`);
        return;
      }
      if (job.status === "done") void PdfExportsAPI.download(job);
      else if (job.status !== "error") floatTip(t("正在后台生成 PDF，好了会提示；可以继续编辑或者离开"));
    } catch (e) {
      floatTip(t("导出 PDF 失败：{error}", { error: errorText(e) }), undefined, true);
    }
  };
  const confirm = useConfirm();
  const [jump, setJump] = useState<{ id: string; sub: string; n: number } | null>(null);
  const [outline, setOutline] = useState<{ items: OutlineItem[]; active: number }>({ items: [], active: -1 });
  useEffect(() => {
    setSaveStateRaw({ s: "saved" });
    setOutline({ items: [], active: -1 });
  }, [id]);

  // 阅读模式：同一个编辑器，只是不能改（点到哪里都不露出原文）。两种模式都可以连续双击扩大选区：词 → 段 → 全文
  const {showOutline,outlinePop,setOutlinePop,toggleOutline}=useNoteLayout(editor);
  const [reading, setReading] = useState(false);
  const inspiration = note?.kind === "md" && isInspiration(note.path);
  useEffect(() => { if (inspiration) setReading(false); }, [id, inspiration]);
  const [palette, setPalette] = useState<null | "switch" | "command">(null);
  const paletteTargetRef = useRef<"primary" | "secondary">("primary");
  const lastFocusedPaneRef = useRef<"primary" | "secondary">("primary");
  const splitEditor = useRef<EditorHandle | null>(null);
  const [splitNoteId, setSplitNoteId] = useState<string | null>(null);
  const [splitSaveState, setSplitSaveStateRaw] = useState<{ s: SaveState; msg?: string }>({ s: "saved" });
  const setSplitSaveState = useCallback((s: SaveState, msg?: string) => {
    setSplitSaveStateRaw((prev) => (prev.s === s && prev.msg === msg ? prev : { s, msg }));
  }, []);
  const splitOptions = useMemo(() => (
    splitNoteId ? documentsOnly(notes, special).filter((x) => x.kind === "md" && !x.deleted && x.id !== note?.id).sort((a, b) => b.mtime - a.mtime).slice(0, 80) : []
  ), [splitNoteId, notes, special, note?.id]);
  const [wideSplit, setWideSplit] = useState(() => matchMedia("(min-width: 1081px)").matches);
  useEffect(() => {
    const mq = matchMedia("(min-width: 1081px)");
    const on = () => setWideSplit(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const splitNote = wideSplit && splitNoteId && splitNoteId !== note?.id ? notesMap[splitNoteId] : undefined;
  const splitNoteRef = useRef<NoteMeta | undefined>(splitNote);
  splitNoteRef.current = splitNote;
  const [agentPane, setAgentPane] = useState<"primary" | "secondary">("primary");
  const effectiveAgentPane: "primary" | "secondary" = agentPane === "secondary" && splitNote?.kind === "md" ? "secondary" : "primary";
  const agentNote = effectiveAgentPane === "secondary" ? splitNote! : note;
  const agentEditorHandle = () => (effectiveAgentPane === "secondary" ? splitEditor.current : editor.current);
  const openPalette = (mode: "switch" | "command") => {
    const activeEl = document.activeElement;
    if (splitNoteRef.current && splitEditor.current?.view?.dom.contains(activeEl)) {
      paletteTargetRef.current = "secondary";
    } else if (editor.current?.view?.dom.contains(activeEl)) {
      paletteTargetRef.current = "primary";
    } else {
      paletteTargetRef.current = splitNoteRef.current ? lastFocusedPaneRef.current : "primary";
    }
    setPalette(mode);
  };
  const openPaletteRef = useRef(openPalette);
  openPaletteRef.current = openPalette;
  useEffect(() => {
    if (!splitNote) {
      splitEditor.current = null;
      lastFocusedPaneRef.current = "primary";
      setAgentPane("primary");
    }
  }, [splitNote]);
  useEffect(() => {
    if (splitNoteId && (!notesMap[splitNoteId] || notesMap[splitNoteId].deleted || splitNoteId === note?.id)) {
      if (splitNoteId !== note?.id) setSplitNoteId(null);
    }
  }, [splitNoteId, notesMap, note?.id]);
  const closeSplit = () => {
    const h = splitEditor.current;
    if (h) void h.saveNow();
    splitEditor.current = null;
    lastFocusedPaneRef.current = "primary";
    setAgentPane("primary");
    setSplitNoteId(null);
  };
  const toggleSplit = () => {
    if (splitNote) { closeSplit(); return; }
    const other = documentsOnly(notes, special)
      .filter((x) => x.kind === "md" && !x.deleted && x.id !== note?.id)
      .sort((a, b) => b.mtime - a.mtime)[0];
    if (!other) { toast(t("没有其他笔记可用于分屏对照")); return; }
    setSplitNoteId(other.id);
  };
  // 首页：文件 / 标签（和 iOS 一样记住上次选的）
  const [compact, setCompact] = useState(() => matchMedia("(max-width: 820px)").matches);
  useEffect(() => {
    const media = matchMedia("(max-width: 820px)");
    const change = () => setCompact(media.matches);
    media.addEventListener("change", change);
    // The viewport may have crossed the breakpoint between render and subscription.
    change();
    return () => media.removeEventListener("change", change);
  }, []);
  const homeTab=useLibraryTab();
  const { org, loading: loadingLibrary } = useLibrarySelection();
  const libraryId = org?.id;
  const homeScroll = useRef<HTMLDivElement>(null);
  // 手机滚到目录底部也能切换分类，新分类从第一项开始显示。
  useLayoutEffect(() => {
    if (homeScroll.current) homeScroll.current.scrollTop = 0;
  }, [homeTab, compact, libraryId]);
  const [searching, setSearching] = useState(false);
  const searchBox = useRef<HTMLInputElement>(null);

  useEffect(() => { if (id) touchRecent(id); }, [id]);
  // 右侧的助理侧栏（记住开关）；选中的文字跟着编辑器的选区走
  const [writer,setWriter]=useState<{id:string;settings:NonNullable<ReturnType<typeof writingSettings>>}>();
  const [agentOpen, setAgentOpen] = useState(() => localStorage.getItem(AGENT_KEY) === "1");
  const pagesIdx = usePagesSync();
  const pageType = useMemo(() => {
    const t = pagesIdx.pages.find((p) => p.id === note?.id)?.type;
    return t ? pagesIdx.types.find((x) => x.type === t) ?? null : null;
  }, [pagesIdx.pages, pagesIdx.types, note?.id]);
  /// 会议类型的页面（从会议模板新建的等）：有录音条，没有听写
  const isMeetingPage = pageType?.type === "会议" || pageType?.type === "Meeting";
  const toggleAgent = () => setAgentOpen((v) => { localStorage.setItem(AGENT_KEY, v ? "0" : "1"); return !v; });
  /// 点 ✨（⌘J，或单独一行写「@ai 指令」回车）：打开助理侧栏，记下选中的文字或光标位置，回答写回这里
  const [anchor, setAnchor] = useState<NoteAnchor | null>(null);
  const [ask, setAsk] = useState<{ noteId?: string; seq: number; text?: string } | null>(null);
  const openAgent = (instruction?: string, pane: "primary" | "secondary" = "primary") => {
    const targetPane: "primary" | "secondary" = pane === "secondary" && splitNoteRef.current?.kind === "md" ? "secondary" : "primary";
    setAgentPane(targetPane);
    const v = targetPane === "secondary" ? splitEditor.current?.view : editor.current?.view;
    const targetNoteId = targetPane === "secondary" ? splitNoteRef.current?.id : id;
    if (instruction || v?.state.selection.main.empty === false || targetPane === "secondary") setWriter(undefined);
    // 没点过正文（光标还在开头、编辑器没有焦点）时没有「这里」：按普通提问打开，不把回答写到第一行
    const placed = v && (v.hasFocus || !v.state.selection.main.empty || v.state.selection.main.from > 0);
    if (v && !placed && !instruction) { setAnchor(null); setSelection(""); }
    else if (v) {
      const a = captureAnchor(v); setAnchor(a); setSelection(a.text);
      // 手机上助理从底部弹出：把要写的地方滚到上半屏
      setTimeout(() => v.dispatch({ effects: EditorView.scrollIntoView(a.from, { y: "start", yMargin: 90 }) }), 60);
    }
    localStorage.setItem(AGENT_KEY, "1");
    setAgentOpen(true);
    setAsk({ noteId: targetNoteId, seq: Date.now(), text: instruction });
  };
  // 页面里的按钮请助理做事（随手记的「转成页面」等）：打开侧栏
  const agentReq = useAgentRequest((st) => st.req);
  useEffect(() => { if (agentReq) { localStorage.setItem(AGENT_KEY, "1"); setAgentOpen(true); } }, [agentReq]);
  const [newPage, setNewPage] = useState<NewPageInit | null>(null);
  const pageMaps = useMemo(() => {
    const byId = new Map<string, (typeof pagesIdx.pages)[number]>();
    const byPath = new Map<string, (typeof pagesIdx.pages)[number]>();
    const byParent = new Map<string, (typeof pagesIdx.pages)[number][]>();
    const paths: string[] = [];
    for (const p of pagesIdx.pages) {
      byId.set(p.id, p);
      byPath.set(p.path, p);
      paths.push(p.path);
      const pk = parentKey(p);
      if (pk) {
        let arr = byParent.get(pk);
        if (!arr) { arr = []; byParent.set(pk, arr); }
        arr.push(p);
      }
    }
    for (const arr of byParent.values()) {
      arr.sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title, "zh-CN"));
    }
    return { byId, byPath, byParent, paths };
  }, [pagesIdx.pages]);
  // 上级链（面包屑）：顺着属性「上级」往上找，最多 6 层，遇到循环就停
  const parents = useMemo(() => {
    if (!note || note.kind !== "md") return [];
    const { byPath, paths } = pageMaps;
    const out: string[] = [];
    let cur = byPath.get(note.path);
    const seen = new Set([note.path]);
    while (cur && out.length < 6) {
      const t = parentTarget(cur.props);
      const hit = t ? resolveLink(t, paths, cur.path) : null;
      if (!hit || seen.has(hit)) break;
      seen.add(hit);
      out.unshift(hit);
      cur = byPath.get(hit);
    }
    return out;
  }, [note, pageMaps]);
  const children = useMemo(() => {
    if (!note || note.kind !== "md") return [];
    const list = pageMaps.byParent.get(linkKey(note.path));
    return list ? list.filter((p) => p.id !== note.id) : [];
  }, [note, pageMaps]);

  // 这篇引用的附件（助理侧栏里可以勾选为输入）
  const noteFiles = useMemo(() => {
    if (!note || note.kind !== "md") return [];
    const keys = new Set(pageMaps.byId.get(note.id)?.links ?? []);
    return notes.filter((n) => n.kind === "file" && !n.deleted && keys.has(linkKey(n.path))).map((n) => ({ id: n.id, path: n.path, size: n.size }));
  }, [note, pageMaps, notes]);
  const canAgent = note?.kind === "md" || note?.kind === "file";

  const [selection, setSelection] = useState("");
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (splitEditor.current?.view?.dom.contains(target)) lastFocusedPaneRef.current = "secondary";
      else if (editor.current?.view?.dom.contains(target)) lastFocusedPaneRef.current = "primary";
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, []);
  useEffect(() => {
    if (!agentOpen) return;
    let t = 0;
    const read = () => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        const v = effectiveAgentPane === "secondary" ? splitEditor.current?.view : editor.current?.view;
        if (!v || !v.dom.contains(document.activeElement)) return; // 焦点到了侧栏：保持刚才的选区
        const r = v.state.selection.main;
        setSelection(r.empty ? "" : v.state.sliceDoc(r.from, r.to));
      }, 120);
    };
    document.addEventListener("selectionchange", read);
    document.addEventListener("keyup", read);
    return () => { clearTimeout(t); document.removeEventListener("selectionchange", read); document.removeEventListener("keyup", read); };
  }, [agentOpen, effectiveAgentPane]);
  useEffect(() => { setSelection(""); setAnchor(null); setAsk(null); setAgentPane("primary"); }, [id]);

  // ⌘O 快速切换，⌘P 命令面板，⌘L 助理（⌘⇧J 记一笔在侧栏里，哪个页面都能用）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const k = e.key.toLowerCase();
      if (k === "o") { e.preventDefault(); openPaletteRef.current("switch"); }
      else if (k === "p") { e.preventDefault(); openPaletteRef.current("command"); }
      else if (k === "l") { e.preventDefault(); toggleAgent(); }
      else if (k === "j" && !Array.from(document.querySelectorAll(".cm-editor")).some((el) => el.contains(document.activeElement))) { e.preventDefault(); openAgentRef.current(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => { void useNotes.getState().refresh(); void useSuggestions.getState().refresh(); }, []);
  // 侧栏「＋ 新建」或 ⌥N 发来的请求
  const newRequest = useNewPageRequest((s) => s.pending);
  useEffect(() => {
    if (!newRequest) return;
    const where = useNewPageRequest.getState().where;
    useNewPageRequest.getState().take();
    setNewPage(where ? { name: "", dir: where.dir, linkDir: where.linkDir } : { name: "", dir: note ? parentDir(note.path) : "" });
  }, [newRequest]);
  // 全文搜索（打字停 300 毫秒后）；「tag:xx」或「#xx」按标签筛选；笔记同步变化或返回列表页后自动刷新结果
  const tagQuery = /^(?:tag:|#)(\S+)$/i.exec(query.trim())?.[1] ?? null;
  useEffect(() => {
    const q = query.trim();
    if (tagQuery || libraryId || loadingLibrary || id) { if (!q || tagQuery || libraryId || loadingLibrary) setHits(null); return; }
    if (!q) { setHits(null); return; }
    let live = true;
    const t = setTimeout(() => {
      NotesAPI.search(q).then((r) => { if (live) setHits(r); }).catch(() => { if (live) setHits([]); });
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [query, tagQuery, libraryId, loadingLibrary, notesSeq, id]);

  const mdPaths = () => notes.filter((n) => n.kind === "md").map((n) => n.path);
  const open = (n: NoteMeta) => navigate(`/notes/${n.id}`);

  const act = async (f: () => Promise<unknown>) => {
    setError(null);
    try { await f(); } catch (e) { setError(errorText(e)); }
  };

  const createNote = async (dir: string, title: string, content?: string, template?: NoteMeta, parent?: string, shared?:OrganizationTemplate) => {
    const path = newNotePath(dir, title);
    // 重名自动追加序号（如「xxx 2」）时，新建页初始正文一级标题与实际文件名保持一致；后续手动改标题仍与文件名解耦
    const actualTitle = baseName(path);
    let cursor: number | null = null;
    if (template||shared) { const r = shared?await renderOrganizationTemplate(shared,actualTitle):await renderFromTemplate(template!, actualTitle); content = r.text; cursor = r.cursor; }
    else if (content === undefined) { content = `# ${actualTitle}\n\n`; }
    if (parent) {
      const before = content ?? "";
      content = withParent(before, parent, lang);
      if (cursor !== null) cursor += content.length - before.length;
    }
    // 空白页（标题加一个空行）：光标放到标题下面，输完标题回车就能接着写正文（不然停在开头，字打到标题前面）
    if (cursor === null && !template && !shared && content) cursor = content.length;
    const r = await NotesAPI.save({ path, baseRev: 0, content: content ?? "" });
    if (cursor !== null) setPendingCursor(r.note.id, cursor);
    open(r.note);
  };

  /// 今日手帐（今天的日记）：有就打开，没有就用日记模板新建
  const openDaily = () => act(async () => {
    const path = todayPath(nset);
    const hit = notes.find((n) => n.kind === "md" && n.path.toLowerCase() === path.toLowerCase());
    if (hit) { open(hit); return; }
    const tpl = notes.find((n) => n.kind === "md" && n.path.toLowerCase() === `${nset.templateFolder}/${nset.dailyTemplate}.md`.toLowerCase());
    let content = "", cursor: number | null = null;
    if (tpl) { const r = await renderFromTemplate(tpl, baseName(path)); content = r.text; cursor = r.cursor; }
    const r = await NotesAPI.save({ path, baseRev: 0, content });
    if (cursor !== null) setPendingCursor(r.note.id, cursor);
    open(r.note);
  });

  /// 在光标处插入模板（模板的属性合并进当前笔记）
  const applyTemplate = (t: NoteMeta) => act(async () => {
    setPicker(false);
    const v = editor.current?.view;
    if (!v || !note) return;
    const r = await insertFromTemplate(t, v.state.doc.toString(), v.state.selection.main.head, baseName(note.path));
    editor.current?.replaceAll(r.text, r.cursor);
  });

  /// 点了 [[链接]]：按来源笔记路径解析相对/同名链接，存在就打开（带 #标题 / #^块ID 的跳过去），不存在就新建
  const openResolvedNote = (n: NoteMeta, sub: string) => {
    if (sub) setJump((j) => ({ id: n.id, sub, n: (j?.n ?? 0) + 1 }));
    const dest = sub ? `/notes/${n.id}#${encodeURIComponent(sub)}` : `/notes/${n.id}`;
    if (n.id !== id) navigate(dest);
    else if (sub) window.history.replaceState(window.history.state, "", dest);
  };
  const openLinkFrom = (origin: NoteMeta | null | undefined, full: string, originEditor: EditorHandle | null = editor.current) => {
    if (full.startsWith("org:")) { void openNoteLink(full); return; }
    const hash = full.indexOf("#");
    const target = (hash >= 0 ? full.slice(0, hash) : full).trim();
    const sub = hash >= 0 ? full.slice(hash + 1).trim() : "";
    if (!target) {
      if (sub) {
        if (!originEditor?.jumpToSub(sub)) setError(t("这篇里没有「{name}」", { name: sub }));
        else if (origin && origin.id === id) window.history.replaceState(window.history.state, "", `/notes/${origin.id}#${encodeURIComponent(sub)}`);
      }
      return;
    }
    const clean = target.replace(/^\/+/, "");
    const mdNotes = notes.filter((x) => x.kind === "md" && !x.deleted);
    const withExt = isMarkdown(clean) ? clean : `${clean}.md`;
    const exact = mdNotes.find((x) => pathKey(x.path) === pathKey(withExt) || pathKey(x.path) === pathKey(clean));
    if (exact) { openResolvedNote(exact, sub); return; }
    if (!clean.includes("/")) {
      const key = linkKey(clean);
      const matches = mdNotes.filter((x) => linkKey(x.path) === key);
      if (matches.length > 1) {
        const originDir = origin ? parentDir(origin.path) : "";
        const sameDir = matches.filter((x) => parentDir(x.path) === originDir);
        if (sameDir.length === 1) { openResolvedNote(sameDir[0], sub); return; }
        const candidates = (sameDir.length > 1 ? sameDir : matches)
          .slice()
          .sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path, "zh"));
        setDisambiguate({ target: clean, sub, candidates });
        return;
      }
    }
    const hit = resolveLink(target, mdPaths(), origin?.path);
    if (hit) {
      const n = notes.find((x) => x.path === hit);
      if (!n) return;
      openResolvedNote(n, sub);
      return;
    }
    const file = notes.find((x) => x.kind === "file" && (x.path === target || baseName(x.path) === target.split("/").pop()));
    if (file && isHtmlFile(file.path)) {
      // 网页不能直接在新标签页打开原文件：那个地址为了安全不运行脚本（只剩静态文字，3D、图表都是空的）
      void cachedText(file).then((html) => setWebFile({ note: file, html })).catch((e) => setError(t("打不开：{error}", { error: errorText(e) })));
      return;
    }
    if (file && isDocument(file.path)) { open(file); return; }
    if (file) { void busyTip(t("正在下载「{name}」…", { name: baseName(file.path) }), openAttachment(file)).catch((e) => setError(t("打不开：{error}", { error: errorText(e) }))); return; }
    const p = normalizePath(target);
    if (!p) return;
    setNewPage({ name: baseName(p), dir: origin ? parentDir(origin.path) : "", linkDir: parentDir(p) || null, parent: origin?.kind === "md" ? origin : null });
  };
  const openLink = (full: string) => openLinkFrom(note, full, editor.current);

  const uploadFor = async (targetNote: NoteMeta | null | undefined, file: File): Promise<string | null> => {
    const clean = safeFileName(file.name.replace(/\.[^.]+$/, ""), t("图片"));
    const ext = (file.name.match(/\.[^.]+$/)?.[0] ?? (file.type.startsWith("image/") ? `.${file.type.split("/")[1].replace("jpeg", "jpg")}` : "")).toLowerCase();
    let name = `${clean}${ext}`;
    if (Object.values(useNotes.getState().notes).some(n => n.path.split("/").pop()?.toLowerCase() === name.toLowerCase())) name = `${clean}-${crypto.randomUUID().slice(0,10)}${ext}`;
    // 超过上限的不上传：服务器要等整个文件传完才能拒绝（更大的还会被入口或反向代理直接断开）
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setError(t("「{name}」有 {size}，超过单个附件的上限（{limit} MB），没有上传", { name: file.name || name, size: formatSize(file.size), limit: MAX_ATTACHMENT_BYTES / 1024 / 1024 }));
      return null;
    }
    if (!targetNote) return null;
    // 失败时抛出：由 uploadFiles 带上文件名提示（这时可能已经离开了知识库，这个组件的 setError 看不到）
    const folder = localName("attachments",lang,existsIn(notes.filter(n=>!n.deleted).map(n=>n.path)));
    await NotesAPI.upload(`${folder}/${targetNote.id}/${name}`, file);
    return name;
  };
  const upload = (file: File) => uploadFor(note, file);

  /// 这篇是某个默认模板（模板文件夹里同名的那篇）时，它的默认内容
  const defaultTemplateOf = (n: NoteMeta | null) => n?.kind === "md" ? [...DEFAULT_TEMPLATES, ...DEFAULT_TEMPLATES_EN].find((t) => `${nset.templateFolder}/${t.name}.md`.toLowerCase() === n.path.toLowerCase()) ?? null : null;
  /// 恢复成默认模板：替换编辑器里的全文（照常自动保存，⌘Z 或历史版本可以找回）
  const resetTemplate = async (n: NoteMeta) => {
    const tpl = defaultTemplateOf(n);
    if (!tpl) return;
    if (!(await confirm.ask(t("把「{name}」模板恢复成默认？", { name: tpl.name }), { body: t("你对这个模板的修改会被替换成默认内容；之后可以在历史版本里找回。"), confirm: t("恢复默认") }))) return;
    const h = editor.current;
    if (h && n.id === id) h.replaceAll(tpl.content, 0);
    else await NotesAPI.save({ id: n.id, path: n.path, baseRev: n.rev, content: tpl.content });
  };

  const openAgentRef = useRef(openAgent);
  openAgentRef.current = openAgent;
  const handleAiDiffResolved = (kind: "accepted" | "dismissed" | "invalidated", v: EditorView | null) => {
    const activeHandle = agentEditorHandle();
    if (kind === "accepted" && v && activeHandle?.view === v) {
      if (anchor) {
        const nextAnchor = captureAnchor(v);
        if (nextAnchor.text || v.state.selection.main.empty) {
          setAnchor(nextAnchor);
          setSelection(nextAnchor.text);
        } else {
          setAnchor(null);
          setSelection("");
        }
      }
      // 仅当文档仍停留在刚接受 AI 建议时的快照，才允许通过提示条一键撤销（避免连同后续手输一起撤销）
      const acceptedDoc = v.state.doc.toString();
      toast(t("已应用 AI 修改"), () => {
        if ((editor.current?.view === v || splitEditor.current?.view === v) && v.state.doc.toString() === acceptedDoc) {
          undo(v);
        } else {
          toast(t("正文已有新编辑，请用 ⌘Z 撤销"));
        }
      });
    } else if (kind === "invalidated") {
      setAnchor(null);
      setSelection("");
    }
  };
  /// 助理的内容写到记下的位置（没记就写到光标处）：全篇改写与手动插入以文内逐块（Hunk）差异展示供接受/忽略；显式「写到这里」选区替换或 direct=true 直接写入（可撤销）
  const applyText = (raw: string, auto = false, before?: string, direct = false) => {
    const activeHandle = agentEditorHandle();
    const v = activeHandle?.view;
    if (!v || v.state.readOnly) { setError(t("未收到完整的修改结果，笔记未改动")); return; }
    const doc = v.state.doc.toString();
    if (before !== undefined && before !== doc) { toast(t("正文已经改变，未覆盖你的修改")); return; }
    const text = auto && before === undefined ? unwrapAnswer(raw) : raw;
    if (auto && !text.trim()) { setError(t("未收到完整的修改结果，笔记未改动")); return; }
    let at = before !== undefined ? { from: 0, to: doc.length } : anchor ? resolveAnchor(doc, anchor) : null;
    if (!at) {
      if (auto) { setError(t("找不到当时选中的位置了（那段文字可能被改过），请重新选中再点 ✨")); return; }
      const m = v.state.selection.main;
      at = { from: m.from, to: m.to };
    }
    const after = before !== undefined ? text : placeText(doc, at.from, at.to, text);
    if (after === doc) { if (auto) toast(t("回答与原文相同，笔记未改动")); return; }
    // 全篇改写（before !== undefined）与手动插入（!auto）优先展示文内逐块（Hunk）差异；
    // 显式「写到这里」（auto && before === undefined）保持「直接写入，可以撤销」契约
    const useInlineDiff = !direct && (before !== undefined || !auto);
    if (useInlineDiff && activeHandle?.showAiDiff) {
      const n = activeHandle.showAiDiff(doc, after);
      if (n > 0) {
        toast(t("AI 已生成 {n} 处文内修改建议，可逐块接受或忽略", { n }));
        return;
      }
    }
    const done = before !== undefined ? t("助理已更新当前笔记") : at.to > at.from ? t("助理替换了选中的 {n} 个字", { n: at.to - at.from }) : t("助理写到了第 {n} 行", { n: v.state.doc.lineAt(at.from).number });
    // 只换掉变了的那一段
    let a = at.from;
    if (before !== undefined) a = 0;
    while (before !== undefined && a < doc.length && a < after.length && doc[a] === after[a]) a++;
    let b = before !== undefined ? 0 : doc.length - at.to;
    while (before !== undefined && b < doc.length - a && b < after.length - a && doc[doc.length - 1 - b] === after[after.length - 1 - b]) b++;
    const insert = after.slice(a, after.length - b);
    if (!applyNoteEdit(v, doc, a, doc.length - b, insert)) return;
    if (anchor) { const c = captureAnchor(v); setAnchor(c); setSelection(c.text); }
    // 撤销只在内容还是刚写完的样子时做（之后用户又改过的，用 ⌘Z 或历史版本）
    toast(done, () => { if ((editor.current?.view === v || splitEditor.current?.view === v) && v.state.doc.toString() === after) undo(v); });
  };
  /// 待办列表里点了一条：打开那篇笔记，跳到那一行
  const openTask = (t: TaskItem) => {
    const n = notes.find((x) => x.id === t.noteId);
    if (!n) return;
    if (note?.id === n.id && editor.current?.view) {
      const v = editor.current.view;
      if (t.line < v.state.doc.lines) { const l = v.state.doc.line(t.line + 1); editor.current.jumpTo(l.from); v.dispatch({ selection: { anchor: l.to } }); }
      return;
    }
    setPendingLine(n.id, t.line);
    open(n);
  };
  // 复制全文（不含开头的属性），用编辑器里的最新内容
  const copyAll = async () => {
    const view = editor.current?.view;
    if (!view) return;
    const r = bodyRange(view);
    try {
      if (!note) return;
      await copyDocument(view.state.sliceDoc(r.from, r.to).replace(/^\s+/, ""),{id:note.id});
      toast(t("已复制全文"));
    } catch (e) { toast(errorText(e)); }
  };
  const openPropertiesFor = (targetNote: NoteMeta | null | undefined, targetHandle: EditorHandle | null) => {
    if (!targetNote) return;
    setReading(false);
    setTimeout(() => {
      const view = targetHandle?.view;
      if (!view || view.state.readOnly) return;
      if (!view.state.doc.toString().startsWith("---")) view.dispatch({ changes: { from: 0, insert: "---\n---\n" + (view.state.doc.length ? "\n" : "") } });
      view.scrollDOM.scrollTop = 0;
      const scroller = view.dom.closest<HTMLElement>(".notes-scroll, .notes-split-scroll");
      if (scroller) scroller.scrollTop = 0;
      setTimeout(() => window.dispatchEvent(new CustomEvent(PROPS_OPEN_EVENT, { detail: { noteId: targetNote.id } })), 0);
    }, 0);
  };
  const openProperties = () => openPropertiesFor(note, editor.current);
  const commands = (): Command[] => {
    const list: Command[] = [
      { id: "switch", label: t("快速打开笔记"), hint: keys("⌘O"), icon: <Search size={15} />, run: () => openPalette("switch") },
      { id: "new", label: t("新建页面"), icon: <FilePlus size={15} />, run: () => setNewPage({ name: "", dir: note ? parentDir(note.path) : "" }) },
      { id: "new-table", label: t("新建表格"), icon: <Table2 size={15} />, run: () => newPersonalTable(navigate) },
      { id: "folder", label: t("新建文件夹"), icon: <FolderPlus size={15} />, run: () => treeActions.newFolder("") },
      { id: "import", label: t("导入外部库（ZIP、Markdown、Word、Excel、附件）"), icon: <FileUp size={15} />, run: () => treeActions.importDocs(note ? parentDir(note.path) : "") },
      { id: "search", label: t("全文搜索"), icon: <Search size={15} />, run: () => { setSearching(true); if (id) navigate("/notes"); setTimeout(() => searchBox.current?.focus(), 60); } },
      { id: "daily", label: t("打开今日手帐"), icon: <CalendarDays size={15} />, run: () => void openDaily() },
      { id: "todo", label: t("查看待办"), icon: <ListTodo size={15} />, run: () => navigate("/plan/todo") },
      { id: "agenda", label: t("查看日程（会议记笔记）"), icon: <CalendarDays size={15} />, run: () => navigate("/plan") },
      { id: "tags", label: t("浏览标签"), icon: <Tags size={15} />, run: () => { setQuery(""); showPersonal("tags"); setTag(null); if (id) navigate("/notes"); } },
      { id: "settings", label: t("笔记设置（模板、日记）"), icon: <Settings2 size={15} />, run: treeActions.settings },
      { id: "trash", label: t("回收站（恢复删掉的笔记）"), icon: <Trash2 size={15} />, run: treeActions.trash },
    ];
    if (note) {
      if (note.kind === "md") {
        list.push(
          { id: "outline", label: t("显示 / 隐藏大纲"), icon: <ListTree size={15} />, run: () => toggleOutline(!agentOpen) },
          { id: "reading", label: reading ? t("切换到编辑") : t("切换到阅读模式"), icon: reading ? <Pencil size={15} /> : <BookOpen size={15} />, run: () => setReading((r) => !r) },
          { id: "agent", label: t("助理（问这篇、写到选中处或光标处、存成新笔记）"), hint: keys("⌘J"), icon: <Sparkles size={15} />, run: () => setTimeout(() => openAgent(undefined, splitNote && paletteTargetRef.current === "secondary" ? "secondary" : "primary"), 0) },
          { id: "agent-close", label: t("打开 / 关闭助理侧栏"), hint: keys("⌘L"), icon: <Sparkles size={15} />, run: toggleAgent },
          { id: "due", label: t("设置到期日（光标所在的待办）"), icon: <CalendarClock size={15} />, run: () => setTimeout(() => { const b = document.querySelector<HTMLElement>(".format-bar .due-btn"); if (b) editor.current?.setDue(b); }, 0) },
          // 只在会议类型的页面上开会议记录：普通笔记录音会被整理成会议纪要，普通笔记用编辑栏上的听写
          ...(isMeetingPage && !meetingOfNote(meetings, note.id) ? [{ id: "meeting", label: t("开始会议记录（录音、转写、整理笔记）"), icon: <NotebookPen size={15} />, run: () => void act(() => MeetingsAPI.open({ noteId: note.id })) }] : []),
          { id: "template", label: t("插入模板"), icon: <LayoutTemplate size={15} />, run: () => setPicker(true) },
          { id: "props", label: t("添加属性"), icon: <Hash size={15} />, run: () => {
            const inSplit = !!splitNote && paletteTargetRef.current === "secondary";
            openPropertiesFor(inSplit ? splitNote : note, inSplit ? splitEditor.current : editor.current);
          } },
          { id: "copyall", label: t("复制全文"), icon: <Copy size={15} />, run: () => void copyAll() },
          { id: "copylink", label: t("复制这篇的 [[链接]]"), icon: <Copy size={15} />, run: () => void navigator.clipboard?.writeText(`[[${baseName(note.path)}]]`) },
          { id: "history", label: t("历史版本"), icon: <History size={15} />, run: () => setHistory(note) },
          { id: "download", label: t("下载 .md"), icon: <Download size={15} />, run: () => { void NotesAPI.read(note.id).then((r) => saveBlob(new Blob([r.content ?? ""], { type: "text/markdown" }), note.path.split("/").pop()!)); } },
        );
      }
      list.push(
        { id: "rename", label: t("重命名"), icon: <Pencil size={15} />, run: () => treeActions.rename(note) },
        ...(note.kind === "md" ? [{ id: "icon", label: t("图标…"), icon: <Smile size={15} />, run: () => treeActions.setIcon(note) }] : []),
        { id: "move", label: t("移动到文件夹…"), icon: <FolderInput size={15} />, run: () => treeActions.moveTo(note) },
        { id: "delete", label: note.kind === "md" ? t("删除这篇") : t("删除这个附件"), icon: <Trash2 size={15} />, run: () => treeActions.remove(note) },
      );
    }
    return list;
  };

  // 知识库首页（没打开笔记时，和 iOS 一样）：全文搜索、文件 / 标签切换、建议新建的页面、可展开的文件树
  const cancelSearch = () => { setQuery(""); setSearching(false); };
  const searchField = (
      <div className="notes-search notes-home-search">
        <Search size={15} />
        <input ref={searchBox} autoFocus={compact} onKeyDown={e => { if (compact && e.key === "Escape") cancelSearch(); }} placeholder={libraryId ? t("按名字筛选") : t("搜索名称、笔记全文或 #标签")} value={query} onChange={(e) => setQuery(e.target.value)} />
        {query && <button className="icon-btn sm" onClick={() => setQuery("")} aria-label={t("清除")}><X size={14} /></button>}
      </div>
  );
  const mobileHome = compact && !id;
  const shortcutBase = org ? "/spaces?org=" + org.id + "&tab=" : "/";
  const home = (
    <div className="notes-scroll" ref={homeScroll}><div className="notes-home">
      {!compact && searchField}
      {loadingLibrary || (!org && !loaded && !loadError) ? <div className="empty">{t("正在加载…")}</div> : null}
      {!org && loadError && <div className="empty" role="alert">{loadError}{" "}
        <button className="btn sm" onClick={() => void useNotes.getState().refresh()}>{t("重试")}</button>
      </div>}
      {!query.trim() && !loadingLibrary && (compact ? <LibraryNav tag={tag} onTag={setTag}/> : org ?
        <CompanyRooms key={org.id} org={org.id} tab={homeTab} overview/> :
        <h2 className="library-section-title">{homeTab==="tables"?t("表格"):homeTab==="tags"?t("标签"):t("文件")}</h2>)}
      {!!query.trim() && !loadingLibrary && <LibraryMatches key={libraryId ?? ""} org={libraryId} query={query.trim()}/>}
      {org || loadingLibrary ? null : tagQuery ? (
        notesWithTag(notes, tagQuery).length === 0 ? <div className="empty">{t("没有带 #{tag} 的笔记", { tag: tagQuery })}</div> : notesWithTag(notes, tagQuery).map((n) => (
          <button key={n.id} className="notes-hit" onClick={() => open(n)}>
            <b>{n.title || baseName(n.path)}</b>
            <small>{n.path}</small>
            <span>{(n.tags ?? []).map((t) => `#${t}`).join(" ")}</span>
          </button>
        ))
      ) : hits ? (
        hits.length === 0 ? <div className="empty">{t("个人笔记中没有匹配项")}</div> : hits.map((h) => (
          <button key={h.note.id} className="notes-hit" onClick={() => open(h.note)}>
            <b>{h.note.title || baseName(h.note.path)}</b>
            <small>{h.note.path}</small>
            <span>{highlightSnippet(h.snippet, query)}</span>
          </button>
        ))
      ) : query.trim() || !loaded || compact ? null : homeTab==="tables"?<SideTables location="/notes" directory/>:homeTab==="tags"?
        <PersonalTags tag={tag} onTag={setTag}/>: notes.length === 0 ? (
        <div className="notes-home-intro">
          <FileText size={30} strokeWidth={1.4} />
          <h2>{t("还没有笔记")}</h2>
          <p>{auth.localLibrary?"个人知识库仅保存在此浏览器。清除网站数据会删除本机副本，请及时导出重要内容。":t("在这里写的 Markdown 笔记会同步到 iOS，也会成为助理的知识库：对话里可以说「记到笔记里」，消息上也可以点「存为笔记」。")}</p>
          <LibraryCreateActions primary create={() => setNewPage({ name: "", dir: "" })} />
        </div>
      ) : (
        <RecentDocuments notes={notes} open={open} />
      )}
    </div></div>
  );

  return (
    <>
      <NotePage active={!!note} outline={note?.kind==="md"&&showOutline} agentVisible={agentOpen} agent={agentNote && canAgent && (
          writer?.id===agentNote.id && effectiveAgentPane==="primary" ? agentOpen && <WritingAssistant key={agentNote.id} id={agentNote.id} path={agentNote.path} settings={writer.settings}
            close={toggleAgent} standard={()=>setWriter(undefined)} current={()=>editor.current?.view?.state.doc.toString()}
            apply={async(before,after)=>{
              const handle=editor.current;
              if(!handle?.view || handle.view.state.doc.toString()!==before)throw Error("正文已经改变，未覆盖你的修改");
              applyText(after,true,before,true);
              if(!await handle.saveNow())throw Error("已插入编辑器，请检查保存状态");
            }}/> : <AgentPanel journalDay={effectiveAgentPane === "primary" ? journalDay : undefined} visible={agentOpen} key={agentNote.id} subject={{ kind: agentNote.kind === "file" ? "file" : "note", id: agentNote.id, path: agentNote.path, title: baseName(agentNote.path) }} selection={agentNote.kind === "md" ? selection : ""}
            onClose={toggleAgent} onInsert={agentNote.kind === "md" ? (t) => applyText(t) : undefined} pageType={effectiveAgentPane === "primary" && agentNote.kind === "md" ? pageType : null} files={effectiveAgentPane === "primary" ? noteFiles : []}
            anchor={agentNote.kind === "md" ? anchor : null} anchorLabel={anchor ? anchorLabel(anchor) : ""} onClearAnchor={() => setAnchor(null)}
            currentText={()=>agentEditorHandle()?.view?.state.doc.toString()}
            saveCurrent={()=>agentEditorHandle()?.saveNow() ?? Promise.resolve(true)}
            onAnswer={agentNote.kind === "md" ? (t,before) => applyText(t, true,before) : undefined} ask={ask?.noteId === agentNote.id ? ask : null} />
        )} header={
          mobileHome && (searching || query) ? (
            <header className="topbar bordered library-search-bar">
              {searchField}
              <button className="btn ghost" onClick={cancelSearch}>{t("取消")}</button>
            </header>
          ) : <TopBar menu={<>{/* 打开了笔记（二级页面）：手机上和 iOS 一样只有返回 */}{!note && menu}{note && <button className="icon-btn mobile-only" onClick={() => navigate("/notes")} aria-label={t("全部笔记")}><ChevronLeft size={19} /></button>}</>} title={note ? <span className="notes-crumb" title={note.path}>
            <FileBreadcrumb parts={[t("个人知识库"), ...note.path.split("/")]} title={baseName(note.path)}
              icon={note.kind === "md" && <button className="crumb-icon" title={t("图标…")} aria-label={t("图标…")} onClick={() => treeActions.setIcon(note)}><NoteIcon icon={note.icon} size={15} /></button>}
              parents={parents.length ? parents.map(p => {
                const n = notes.find(x=>x.path===p);
                return <span key={p}><button className="crumb-link" onClick={()=>n && open(n)}>{baseName(p)}</button> › </span>;
              }) : undefined}
              reveal={index=>{
                const parts = note.path.split("/");
                const dir = parts.slice(0,Math.min(index,parts.length-1)).join("/");
                showPersonal("files");
                if (isSpecial(dir, special)) { openFolder(dir); return "library"; }
                openDirs(dir);
                return index === parts.length ? note.id : dir ? "dir/"+dir.toLowerCase() : "library";
              }} />
          </span> : mobileHome ? <LibraryChoice /> : <span className="hide-mobile">{t("知识库")}</span>} bordered>
            {/* 附件页面不能编辑内容，保存状态没有意义（大附件在网页上甚至只在服务器上） */}
            {note && note.kind !== "file" && <SaveBadge state={saveState} local={auth.localLibrary || auth.syncedLibrary} />}
            {note && pdfJob && <PdfBadge job={pdfJob} />}
            {inspiration && <InspirationTask key={"plan-" + note.id} editor={editor} />}
            {inspiration && <TranslateNote key={"translate-" + note.id} note={note} editor={editor} open={open} />}
            {note?.kind==="md" && <NoteControls reading={reading} toggleMode={()=>setReading(r=>!r)} toggleOutline={()=>toggleOutline(!agentOpen)}/>}
            {note?.kind === "md" && wideSplit && (
              <button
                className={`icon-btn hide-mobile${splitNote ? " on" : ""}`}
                title={splitNote ? t("关闭分屏对照") : t("分屏对照")}
                aria-label={splitNote ? t("关闭分屏对照") : t("分屏对照")}
                aria-pressed={!!splitNote}
                onClick={toggleSplit}
              >
                <Columns2 size={16} />
              </button>
            )}
            {note?.kind === "file" && <button className={`icon-btn ai-btn ${agentOpen ? "on" : ""}`} title={t("问助理（⌘L）")} aria-label={t("问助理")} aria-pressed={agentOpen} onClick={toggleAgent}><Sparkles size={16} /></button>}
            {mobileHome ? <>
              <button className="icon-btn" title={t("今日手帐")} aria-label={t("今日手帐")} onClick={() => void openDaily()}><CalendarDays size={18} /></button>
              <RowMenu icon={Plus} label={t("新建")} items={[
                { label: t("新建页面"), icon: FilePlus, run: () => setNewPage({ name: "", dir: "" }) },
                { label: t("新建表格"), icon: Table2, run: () => newPersonalTable(navigate) },
              ]} />
            </> : !id && <>
              <button className="icon-btn" title={t("新建页面")} aria-label={t("新建页面")} onClick={() => setNewPage({ name: "", dir: "" })}><SquarePen size={16} /></button>
              <button className="icon-btn" title={t("新建表格")} aria-label={t("新建表格")} onClick={() => newPersonalTable(navigate)}><Table2 size={16} /></button>
            </>}
            {!id && <RowMenu label={t("更多")} items={[
              ...(!org && canMakeApp() ? [{label:t("我的应用"),icon:LayoutTemplate,run:()=>openApps()}] : []),
              ...(mobileHome ? [
                ...(org ? [{ label: t("空间概览"), icon: ArrowUpRight, run: () => navigate("/spaces?org=" + org.id) }] : []),
                { label: t("模板"), icon: LayoutTemplate, run: () => navigate(shortcutBase + "templates") },
                { label: t("技能"), icon: Puzzle, run: () => navigate(shortcutBase + "skills") },
              ] : []),
              { label: t("新建文件夹"), icon: FolderPlus, run: () => treeActions.newFolder("") },
              { label: t("导入文档…"), icon: FileUp, run: () => treeActions.importDocs("") },
              { label: t("最近导入"), icon: History, run: treeActions.recent },
              { label: t("整理历史资料"), icon: FolderPlus, run: treeActions.organizeHistory },
              { label: t("快速打开"), icon: Search, run: () => openPalette("switch") },
              { label: t("打开今日手帐"), icon: CalendarDays, run: () => void openDaily() },
              { label: t("回收站"), icon: Trash2, run: treeActions.trash },
              { label: t("笔记设置"), icon: Settings2, run: treeActions.settings },
            ]} />}
            {mobileHome && <button className="icon-btn" aria-label={t("搜索")} onClick={() => setSearching(true)}><Search size={19} /></button>}
            <button className="icon-btn hide-mobile" title={t("命令（⌘P）")} aria-label={t("命令")} onClick={() => openPalette("command")}><CommandIcon size={15} /></button>
            {note && <NoteMenu key={note.id} note={note} save={() => editor.current?.saveNow() ?? Promise.resolve(true)} pdf={pdfJob} onExport={(force) => void runExport(note, force)}
              onRename={() => treeActions.rename(note)}
              onHistory={() => setHistory(note)} onProperties={openProperties}
              onCopyAll={() => void copyAll()}
              onMove={() => treeActions.moveTo(note)}
              onReset={defaultTemplateOf(note) ? () => void resetTemplate(note) : undefined}
              onDelete={() => treeActions.remove(note)} />}
          </TopBar>
      }>
          <RecordingPill />
          {error && <div className="notes-error">{error}<button className="icon-btn sm" aria-label={t("关闭")} title={t("关闭")} onClick={() => setError(null)}><X size={14} /></button></div>}
          {saveState.s === "error" && saveState.msg && <div className="notes-error" role="alert">{saveState.msg}
            <button className="btn sm" onClick={() => void editor.current?.saveNow()}>{t("重试")}</button></div>}
          {note && note.kind === "md" ? (
            <>
              <NoteSurface
                toolbar={{get:()=>editor.current,onAI:()=>openAgent(),onAttach:()=>pickFile(f=>editor.current?.upload([f])),
                  onError:setError,dictate:!isMeetingPage && !meetingOfNote(meetings,note.id)}}
                before={<>
                  <ConflictBar note={note} editor={() => editor.current} />
                  <MeetingBar key={`meeting-${note.id}`} note={note} editor={() => editor.current} onError={setError} meetingPage={isMeetingPage} />
                </>}
                outline={showOutline && !agentOpen && <aside className="notes-outline"><Outline items={outline.items} active={outline.active} onJump={(p) => editor.current?.jumpTo(p)} /></aside>}
                split={splitNote && splitNote.kind === "md" ? (
                  <aside className="notes-split" aria-label={t("分屏对照")}>
                    <div className="notes-split-head">
                      <select
                        className="notes-split-select"
                        aria-label={t("选择对照笔记")}
                        value={splitNote.id}
                        onChange={(e) => {
                          void splitEditor.current?.saveNow();
                          setSplitNoteId(e.target.value);
                        }}
                      >
                        {splitOptions.map((x) => (
                            <option key={x.id} value={x.id}>{x.title || baseName(x.path)}</option>
                          ))}
                      </select>
                      <SaveBadge state={splitSaveState} local={auth.localLibrary || auth.syncedLibrary} />
                      <button type="button" className="icon-btn sm" title={t("在主视图打开")} aria-label={t("在主视图打开")} onClick={() => { void splitEditor.current?.saveNow(); const next = splitNote; setSplitNoteId(note.id); open(next); }}>
                        <ArrowUpRight size={14} />
                      </button>
                      <button type="button" className="icon-btn sm" title={t("关闭分屏对照")} aria-label={t("关闭分屏对照")} onClick={closeSplit}>
                        <X size={14} />
                      </button>
                    </div>
                    <div className="notes-split-scroll">
                      <div className="notes-page">
                        <NoteEditor
                          key={splitNote.id}
                          note={splitNote}
                          readOnly={reading}
                          onOpen={(target) => openLinkFrom(splitNote, target, splitEditor.current)}
                          onUpload={(file) => uploadFor(splitNote, file)}
                          onAI={(_view, instruction) => openAgent(instruction, "secondary")}
                          onAiDiffResolved={handleAiDiffResolved}
                          onState={setSplitSaveState}
                          handle={(h) => { splitEditor.current = h; }}
                        />
                      </div>
                    </div>
                  </aside>
                ) : undefined}
                note={note} onOpen={openLink} onUpload={upload} readOnly={reading} selectionToolbar onTemplate={() => setPicker(true)}
                    onTag={(t) => { setQuery(""); showPersonal("tags"); setTag(t); navigate("/notes"); }}
                    onAI={(_view, instruction) => openAgent(instruction)}
                    onAiDiffResolved={handleAiDiffResolved}
                    jump={jump?.id === note.id ? jump : undefined}
                    onOutline={(items, active) => setOutline({ items, active })}
                    onState={setSaveState} handle={(h) => {
                      editor.current = h;
                      const settings=writingSettings(h.view?.state.doc.toString()??"");
                      if(settings&&!inFolder(note.path,nset.templateFolder)){
                        setWriter({id:note.id,settings});
                        if(settings.open)setAgentOpen(true);
                      }else setWriter(undefined);
                    }}>
                  <div className="note-foot">
                    <ChildPages note={note} list={children} onOpen={(p) => { const n = notes.find((x) => x.id === p.id); if (n) open(n); }}
                      onNew={() => setNewPage({ name: "", dir: parentDir(note.path), parent: note })} />
                    <Backlinks
                      note={note}
                      onOpen={open}
                      getOpenEditor={(noteId) => (note?.id === noteId ? editor.current : splitNote?.id === noteId ? splitEditor.current : null)}
                    />
                    <TableActivityPanel noteId={note.id} day={journalDay} />
                    {note.kind === "md" && <NoteTableLinks noteId={note.id} />}
                  </div>
              </NoteSurface>
              {outlinePop && (
                <Modal title={t("大纲")} onClose={() => setOutlinePop(false)}>
                  <Outline compact items={outline.items} active={outline.active} onJump={(p) => { setOutlinePop(false); editor.current?.jumpTo(p); }} />
                </Modal>
              )}
            </>
          ) : note?.kind === "file" && isDocument(note.path) ? (
            <DocumentPreview key={note.id+note.hash} note={note} onMove={()=>treeActions.moveTo(note)} ask={()=>setAgentOpen(true)}>
              <div className="file-actions">
                <button className="btn ghost" onClick={()=>downloadFile(note)}><Download size={15}/>{t("下载")}</button>
                <button className="btn ghost" onClick={()=>treeActions.moveTo(note)}>{t("移动到…")}</button>
                <button className="btn ghost danger" onClick={()=>treeActions.remove(note)}>{t("删除")}</button>
              </div>
              <Backlinks note={note} onOpen={open}/>
            </DocumentPreview>
          ) : note && note.kind === "file" ? (
            <FilePreview note={note} onMove={() => treeActions.moveTo(note)} onDelete={() => treeActions.remove(note)} onOpen={open} />
          ) : id && kept ? null : id && loaded ? (
            <div className="welcome"><div><h2>{t("笔记不存在")}</h2><p>{t("它可能已经在其他设备上删除或改名了。")}</p></div></div>
          ) : home}
      </NotePage>
      {newPage && <NewPageDialog init={newPage} notes={notes} settings={nset} types={pagesIdx.types} onClose={() => setNewPage(null)}
        onDaily={() => { setNewPage(null); void openDaily(); }}
        onCreate={(r) => act(async () => { await createNote(r.dir, r.name, undefined, r.template, r.parent,r.shared); setNewPage(null); })} />}
      {history && <HistoryModal note={history} onClose={() => setHistory(null)} onRestore={async (content) => {
        if (editor.current && note?.id === history.id) {
          editor.current.replaceAll(content, 0);
          const ok = await editor.current.saveNow();
          if (!ok) throw new Error(t("保存失败，请重试"));
          return;
        }
        const cur = useNotes.getState().notes[history.id] ?? history;
        await NotesAPI.save({ id: history.id, path: cur.path, baseRev: cur.rev, content });
      }} />}
      {picker && <TemplatePicker notes={notes} settings={nset} onPick={applyTemplate} onClose={() => setPicker(false)} />}
      {palette === "switch" && <QuickSwitcher notes={notes} onOpen={open} onClose={() => setPalette(null)}
        onCreate={(name) => { const p = normalizePath(name); if (p) setNewPage({ name: baseName(p), dir: note ? parentDir(note.path) : "", linkDir: parentDir(p) || null }); }} />}
      {palette === "command" && <CommandPalette onClose={() => setPalette(null)} commands={commands()} />}
      {webFile && <HtmlViewer html={webFile.html} title={webFile.note.path.split("/").pop()!} onClose={() => setWebFile(null)} onDownload={() => downloadFile(webFile.note)} />}
      {disambiguate && (
        <Modal
          title={t("选择要打开的「{name}」", { name: disambiguate.target })}
          onClose={() => setDisambiguate(null)}
          actions={<button className="btn ghost" onClick={() => setDisambiguate(null)}>{t("取消")}</button>}
        >
          <p className="page-sub" style={{ marginTop: 0 }}>{t("知识库中有多篇同名笔记，请选择一篇：")}</p>
          <div className="pick-list">
            {disambiguate.candidates.map((cand) => (
              <button
                key={cand.id}
                type="button"
                onClick={() => {
                  const sub = disambiguate.sub;
                  setDisambiguate(null);
                  openResolvedNote(cand, sub);
                }}
              >
                <b>{cand.title || baseName(cand.path)}</b>
                <small>{cand.path}</small>
              </button>
            ))}
          </div>
        </Modal>
      )}
      {confirm.node}
    </>
  );
}

/// 在全文搜索摘要中高亮匹配的查询词（不区分大小写）
function highlightSnippet(text: string, query: string): ReactNode {
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!terms.length || !text) return text;
  const re = new RegExp(`(${terms.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return text.split(re).map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part));
}

/// 顶栏上的导出状态：生成中；刚生成好、内容没改过时点一下下载
function PdfBadge({ job }: { job: PdfExport }) {
  if (job.status === "pending" || job.status === "running") {
    return <span className="save-badge exporting" role="status"><Loader2 size={13} className="spin" />{t("正在生成 PDF…")}</span>;
  }
  if (job.status === "done" && !job.stale && Date.now() - (job.doneAt ?? 0) < 30 * 60_000) {
    return <button className="save-badge pdf-ready" onClick={() => void PdfExportsAPI.download(job)} title={t("下载 {name}", { name: job.name ?? "PDF" })}><FileDown size={13} />{t("下载 PDF")}</button>;
  }
  return null;
}

function NoteMenu({ note, save, pdf, onExport, onRename, onHistory, onCopyAll, onMove, onReset, onDelete, onProperties }: { note: NoteMeta; save: () => Promise<boolean>; pdf?: PdfExport; onExport: (force?: boolean) => void; onRename: () => void; onHistory: () => void; onCopyAll: () => void; onMove: () => void; onReset?: () => void; onDelete: () => void; onProperties:()=>void }) {
  const md = note.kind === "md";
  const inBlog = md && inSiteFolder(note.path, "blog");
  const pinned = usePins((s) => s.items.some((x) => x.kind === "note" && x.id === note.id));
  const [sharing, setSharing] = useState(false);
  const [blogPublishing, setBlogPublishing] = useState(false);
  const extra = [
    ...(inBlog ? [{
      label: t("个人博客发布"),
      icon: Globe2,
      run: async () => {
        try {
          if (await save()) setBlogPublishing(true);
          else toast(t("请先保存笔记再分享"));
        } catch (e) { toast(errorText(e)); }
      },
    }] : []),
    ...(onReset ? [{ label: t("恢复成默认模板"), icon: RotateCcw, run: onReset }] : []),
  ];
  return <><DocumentMenu markdown={md}
    pinned={pinned} pin={md ? () => pinMenuItem({kind:"note",id:note.id},pinned).run() : undefined}
    rename={onRename} icon={md ? () => treeActions.setIcon(note) : undefined} move={onMove}
    share={md ? async () => { try { if(await save())setSharing(true); else toast(t("请先保存笔记再分享")); } catch(e){toast(errorText(e))} } : undefined}
    copy={md ? onCopyAll : undefined} history={md ? onHistory : undefined} properties={md?onProperties:undefined}
    pdf={md ? [
      ...pdfItems(pdf, onExport),
      {
        label: t("选择品牌并预览 PDF"), icon: LayoutTemplate, run: async () => {
          try {
            if (!await save()) return toast(t("请先保存笔记"));
            const url = "/print/" + encodeURIComponent(note.id);
            openAppTab(url);
          } catch (e) { toast(errorText(e)); }
        },
      },
      {
        label: t("导出 Word (.docx)"), icon: FileText, run: async () => {
          try {
            if (!await save()) return toast(t("请先保存笔记"));
            const blob = await busyTip(t("正在导出 Word…"), NotesAPI.exportDocx(note.id));
            saveBlob(blob, `${baseName(note.path).replace(/\.md$/i, "") || "note"}.docx`);
          } catch (e) { floatTip(t("导出失败：{error}", { error: errorText(e) }), undefined, true); }
        },
      },
      {
        label: t("导出 Markdown 打包 (.zip)"), icon: Archive, run: async () => {
          try {
            if (!await save()) return toast(t("请先保存笔记"));
            const { blob, missing } = await busyTip(t("正在打包 Markdown 与附件…"), NotesAPI.exportZip(note.id));
            saveBlob(blob, `${baseName(note.path).replace(/\.md$/i, "") || "note"}.zip`);
            if (missing.length) {
              toast(t("导出完成，以下附件缺失未打包：{names}", { names: missing.map((p) => baseName(p)).join("、") }));
            }
          } catch (e) { floatTip(t("导出失败：{error}", { error: errorText(e) }), undefined, true); }
        },
      },
    ] : undefined}
    download={md ? () => {void NotesAPI.read(note.id).then(r=>saveBlob(new Blob([r.content??""],{type:"text/markdown"}),note.path.split("/").pop()!))} : () => downloadFile(note)}
    extra={extra.length ? extra : undefined} remove={onDelete}/>
    {sharing && <ShareDialog target={{ kind: "note", source: note.id }} close={() => setSharing(false)} />}
    {blogPublishing && <BlogPublishDialog noteId={note.id} close={() => setBlogPublishing(false)} />}
  </>;
}

/// 菜单里的导出项：生成中；生成好且没改过就是下载；改过了是重新导出，旁边留着下载上次那份
function pdfItems(job: PdfExport | undefined, onExport: (force?: boolean) => void) {
  if (job?.status === "pending" || job?.status === "running") return [{ label: t("正在生成 PDF…"), icon: Loader2, run: () => undefined, disabled: true, busy: true }];
  if (job?.status === "done" && !job.stale) return [
    { label: t("下载 PDF（{time}生成）", { time: formatTime(job.doneAt ?? job.created) }), icon: FileDown, run: () => void PdfExportsAPI.download(job) },
    { label: t("重新生成 PDF"), icon: RefreshCw, run: () => onExport(true) },
  ];
  const items = [{ label: t("导出 PDF"), icon: FileDown, run: () => onExport() }];
  if (job?.status === "done") items.push({ label: t("下载上次的 PDF（{time}，之后改过）", { time: formatTime(job.doneAt ?? job.created) }), icon: Download, run: () => void PdfExportsAPI.download(job) });
  return items;
}

const downloadFile = (note: NoteMeta) => void busyTip(t("正在下载「{name}」…", { name: note.path.split("/").pop()! }), cachedRaw(note)).then((u) => saveBlobUrl(u, note.path.split("/").pop()!), (e) => floatTip(t("打不开：{error}", { error: errorText(e) }), undefined, true));

function pickFile(cb: (f: File) => void) {
  const input = document.createElement("input");
  input.type = "file";
  input.onchange = () => { const f = input.files?.[0]; if (f) cb(f); };
  input.click();
}

/// 子页面：属性「上级」指向这篇的页面（本地链接表示的父子关系，放在哪个文件夹都行）
function ChildPages({ note, list, onOpen, onNew }: { note: NoteMeta; list: PageEntry[]; onOpen: (p: PageEntry) => void; onNew: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [note.path]);
  return (
    <section className={`backlinks child-pages ${open ? "open" : ""}`}>
      <button className="backlinks-toggle" onClick={() => setOpen(!open)} aria-expanded={open} title={open ? t("收起子页面") : t("查看这篇的子页面")}>
        <CornerDownRight size={13} />{t("子页面")} <span>{list.length}</span>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && (
        <>
          {list.length === 0 && <p className="muted">{t("还没有子页面。在这篇里写 [[新页面]] 再点它，或者点下面的「新建子页面」；新页面的属性里会写上「上级: [[{name}]]」。", { name: baseName(note.path) })}</p>}
          {list.map((p) => (
            <button key={p.id} className="backlink child" onClick={() => onOpen(p)}>
              <b>{p.title || baseName(p.path)}{p.type && <em>{t(p.type)}</em>}<small>{p.date}</small></b>
              {p.excerpt && <span>{p.excerpt}</span>}
            </button>
          ))}
          <button className="btn ghost sm" onClick={onNew}><Plus size={14} />{t("新建子页面")}</button>
        </>
      )}
    </section>
  );
}

const mentionWriteQueues = new Map<string, Promise<void>>();
function enqueueMentionWrite(noteId: string, work: () => Promise<void>): Promise<void> {
  const prev = mentionWriteQueues.get(noteId);
  const next = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(work);
  mentionWriteQueues.set(noteId, next);
  void next.finally(() => { if (mentionWriteQueues.get(noteId) === next) mentionWriteQueues.delete(noteId); });
  return next;
}

type MentionItem = { note: NoteMeta; sourceRev: number; targetId: string; matches: UnlinkedMentionMatch[] };

function Backlinks({ note, onOpen, startOpen = false, getOpenEditor }: {
  note: NoteMeta;
  onOpen: (n: NoteMeta) => void;
  startOpen?: boolean;
  getOpenEditor?: (noteId: string) => EditorHandle | null;
}) {
  const [list, setList] = useState<{ note: NoteMeta; lines: string[]; matches?: { line: number; text: string }[] }[] | null>(null);
  const [mentions, setMentions] = useState<MentionItem[] | null>(null);
  const [mentionsTruncated, setMentionsTruncated] = useState(false);
  const [mentionsError, setMentionsError] = useState<string | null>(null);
  const [showMentions, setShowMentions] = useState(false);
  const [linkingKey, setLinkingKey] = useState<string | null>(null);
  const seq = useNotes((s) => s.seq);
  useEffect(() => {
    const t = setTimeout(() => NotesAPI.backlinks(note.path).then(setList).catch(() => setList([])), 400);
    return () => clearTimeout(t);
  }, [note.path, seq]);
  useEffect(() => { setMentions(null); setMentionsTruncated(false); setMentionsError(null); setShowMentions(false); }, [note.path]);
  const loadMentions = async (): Promise<{ items: MentionItem[]; truncated: boolean }> => {
    const res = await NotesAPI.unlinkedMentions(note.path);
    // 兼容旧版返回数组格式
    if (Array.isArray(res)) return { items: res as unknown as MentionItem[], truncated: false };
    return { items: res.items ?? [], truncated: !!res.truncated };
  };
  useEffect(() => {
    if (!showMentions || note.kind !== "md") return;
    let live = true;
    setMentionsError(null);
    loadMentions()
      .then((r) => { if (live) { setMentions(r.items); setMentionsTruncated(r.truncated); } })
      .catch((e) => { if (live) { setMentionsError(errorText(e)); setMentions([]); } });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showMentions, note.path, note.kind, seq]);
  // 默认收起成一个小按钮，点了才展开；换一篇笔记重新收起
  const [open, setOpen] = useState(startOpen);
  const box = useRef<HTMLElement>(null);
  useEffect(() => setOpen(startOpen), [note.path, startOpen]);
  // 展开后滚到能看见列表
  useEffect(() => { if (open && !startOpen) box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [open, startOpen]);

  const jumpToMatch = (target: NoteMeta, line?: number) => {
    if (line !== undefined) setPendingLine(target.id, line);
    onOpen(target);
  };

  const refreshPanels = async () => {
    const [bl, um] = await Promise.all([
      NotesAPI.backlinks(note.path).catch(() => list ?? []),
      loadMentions().catch(() => ({ items: mentions ?? [], truncated: mentionsTruncated })),
    ]);
    setList(bl);
    setMentions(um.items);
    setMentionsTruncated(um.truncated);
  };

  const linkMention = async (item: MentionItem, hit: UnlinkedMentionMatch) => {
    const src = item.note;
    const key = `${src.id}:${hit.from}:${hit.to}`;
    if (linkingKey) return;
    if (item.targetId && item.targetId !== note.id) {
      toast(t("目标笔记已变化，请重新扫描后再转链接"));
      await refreshPanels();
      return;
    }
    setLinkingKey(key);
    try {
      await enqueueMentionWrite(src.id, async () => {
        const allMdNotes = Object.values(useNotes.getState().notes).filter((x) => x.kind === "md" && !x.deleted);
        const makeWiki = (matched: string, sourcePath: string) =>
          buildDisambiguatedWikiLink({ id: item.targetId || note.id, path: note.path }, sourcePath, matched, allMdNotes);

        // 1. 来源笔记当前正打开在本标签页（主栏或分屏）：直接走编辑器事务 + 统一保存队列，避免与自动保存互相覆盖
        const openHandle = getOpenEditor?.(src.id);
        if (openHandle?.view && openHandle.applyMentionLink) {
          if (openHandle.view.state.readOnly) {
            toast(t("来源笔记当前为只读模式，无法转为链接"));
            return;
          }
          const curText = openHandle.view.state.doc.toString();
          const revMatched = openHandle.getRev?.() === item.sourceRev && !(openHandle.isDirty?.());
          const valid = resolveValidatedMention(curText, hit, revMatched);
          if (!valid) {
            toast(t("来源笔记内容已变化，请重新扫描后再转链接"));
            await refreshPanels();
            return;
          }
          const wiki = makeWiki(valid.matched, useNotes.getState().notes[src.id]?.path ?? src.path);
          const outcome = await openHandle.applyMentionLink(valid.from, valid.to, valid.matched, wiki);
          if (outcome === "applied") {
            toast(t("已转为双链：{link}", { link: wiki }));
          } else if (outcome === "readonly") {
            toast(t("来源笔记当前为只读模式，无法转为链接"));
          } else if (outcome === "stale") {
            toast(t("来源笔记内容已变化，请重新扫描后再转链接"));
          } else if (outcome === "conflict") {
            toast(t("来源笔记刚刚被修改，未转为双链，请重新扫描"));
          } else {
            toast(t("保存未确认完成，请检查来源笔记保存状态"));
          }
          await refreshPanels();
          return;
        }

        // 2. 来源笔记未打开：先等待在途卸载保存落库，再以独立操作身份 + 严格版本校验提交，绝不借 TAB_CLIENT 覆盖并发编辑
        await waitPendingSave(src.id);
        const { note: latest, content } = await NotesAPI.read(src.id);
        const text = content ?? "";
        const valid = resolveValidatedMention(text, hit, latest.rev === item.sourceRev);
        if (!valid) {
          toast(t("来源笔记内容已变化，请重新扫描后再转链接"));
          await refreshPanels();
          return;
        }
        const wiki = makeWiki(valid.matched, latest.path);
        const nextContent = text.slice(0, valid.from) + wiki + text.slice(valid.to);
        const res = await NotesAPI.save({
          id: latest.id,
          path: latest.path,
          baseRev: latest.rev,
          content: nextContent,
          client: `mention:${crypto.randomUUID()}`,
          strictRev: true,
        });
        if (res.conflict) {
          toast(t("来源笔记刚刚被修改，未转为双链，请重新扫描"));
          await refreshPanels();
          return;
        }
        toast(t("已转为双链：{link}", { link: wiki }));
        await refreshPanels();
      });
    } catch (e) {
      toast(errorText(e));
      await refreshPanels();
    } finally {
      setLinkingKey(null);
    }
  };

  if (!list) return null;
  return (
    <section ref={box} className={`backlinks ${open ? "open" : ""}`}>
      <button className="backlinks-toggle" onClick={() => setOpen(!open)} aria-expanded={open} title={open ? t("收起反向链接") : note.kind === "file" ? t("查看哪些笔记引用了这个附件") : t("查看哪些笔记链接到这里")}>
        <Link2 size={13} />{t("反向链接")} <span>{list.length}</span>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {!open ? null : (
        <>
          {list.length === 0 ? (
            <p className="muted">{note.kind === "file" ? t("还没有笔记引用这个附件。在笔记里写 [[{name}]] 或 ![[{name}]] 就会出现在这里。", { name: note.path.split("/").pop()! }) : t("还没有其他笔记链接到这里。在别的笔记里写 [[{name}]] 就会出现在这里。", { name: baseName(note.path) })}</p>
          ) : list.map((b) => {
            const matches: { line?: number; text: string }[] = b.matches?.length ? b.matches : b.lines.map((text) => ({ text }));
            return (
              <div key={b.note.id} className="backlink backlink-card">
                <button type="button" className="backlink-title" onClick={() => jumpToMatch(b.note, matches[0]?.line)}>
                  <b>{b.note.title || baseName(b.note.path)}</b>
                  <small>{b.note.path}</small>
                </button>
                <div className="backlink-lines">
                  {matches.map((m, i) => (
                    <button key={`${m.line ?? "x"}-${i}`} type="button" className="backlink-ctx" onClick={() => jumpToMatch(b.note, m.line)} title={m.line !== undefined ? t("跳转到第 {n} 行", { n: m.line + 1 }) : undefined}>
                      {m.line !== undefined && <span className="backlink-ln">L{m.line + 1}</span>}
                      <span className="backlink-txt">{m.text}</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
          {note.kind === "md" && (
            <div className="unlinked-mentions">
              <button type="button" className="backlinks-toggle" onClick={() => setShowMentions((v) => !v)} aria-expanded={showMentions}>
                <Search size={13} />{t("未链接提及")}{mentions ? <span>{mentions.length}{mentionsTruncated ? "+" : ""}</span> : null}{showMentions ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </button>
              {showMentions && (
                mentionsError ? <p className="muted">{t("扫描失败：{error}", { error: mentionsError })}</p>
                  : mentions === null ? <p className="muted">{t("正在扫描…")}</p>
                    : mentions.length === 0 ? <p className="muted">{t("没有发现未链接的提及。")}</p>
                      : <>
                        {mentions.map((m) => (
                          <div key={m.note.id} className="backlink backlink-card">
                            <button type="button" className="backlink-title" onClick={() => jumpToMatch(m.note, m.matches[0]?.line)}>
                              <b>{m.note.title || baseName(m.note.path)}</b>
                              <small>{m.note.path}</small>
                            </button>
                            <div className="backlink-lines">
                              {m.matches.map((hit, i) => (
                                <div key={`${hit.from}-${hit.to}-${i}`} className="backlink-mention-row">
                                  <button type="button" className="backlink-ctx" onClick={() => jumpToMatch(m.note, hit.line)}>
                                    <span className="backlink-ln">L{hit.line + 1}</span>
                                    <span className="backlink-txt">{hit.text}</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn ghost sm"
                                    disabled={linkingKey === `${m.note.id}:${hit.from}:${hit.to}`}
                                    onClick={() => void linkMention(m, hit)}
                                  >
                                    {t("转为链接")}
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                        {mentionsTruncated && <p className="muted">{t("仅展示最近部分笔记的扫描结果。")}</p>}
                      </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

const AUDIO_FORMATS = new Map(Object.entries({
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  webm: "audio/webm",
}));

function audioType(path: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
  return (ext && AUDIO_FORMATS.get(ext)) || null;
}

function AttachmentAudio({ note }: { note: NoteMeta }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    let ownedUrl: string | null = null;
    setUrl(undefined);
    const mime = audioType(note.path);
    void cachedRaw(note)
      .then((rawUrl) => fetch(rawUrl))
      .then((res) => res.blob())
      .then((blob) => {
        const typed = mime && (!blob.type || blob.type === "application/octet-stream")
          ? new Blob([blob], { type: mime })
          : blob;
        const nextUrl = URL.createObjectURL(typed);
        if (!live) {
          URL.revokeObjectURL(nextUrl);
          return;
        }
        ownedUrl = nextUrl;
        setUrl(nextUrl);
      })
      .catch(() => {
        if (live) setUrl(null);
      });
    return () => {
      live = false;
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
  }, [note, retry]);

  if (url === undefined) return <p role="status">{t("正在加载…")}</p>;
  if (!url) return <p role="alert">{t("加载失败")} <button className="btn ghost sm" onClick={() => setRetry((n) => n + 1)}>{t("重试")}</button></p>;
  return <audio controls src={url} className="file-audio" onError={() => setUrl(null)} />;
}

function FilePreview({ note, onMove, onDelete, onOpen }: { note: NoteMeta; onMove: () => void; onDelete: () => void; onOpen: (n: NoteMeta) => void }) {
  return (
    <div className="notes-scroll"><div className="notes-page file-preview">
      <h2>{note.path.split("/").pop()}</h2>
      <p className="muted">{formatSize(note.size)} · {formatTime(note.mtime)}</p>
      {imageType(note.path) && <AttachmentImage key={note.id+":"+note.rev} note={note} />}
      {audioType(note.path) && <AttachmentAudio key={note.id+":"+note.rev} note={note} />}
      {isHtmlFile(note.path) && <div className="file-html"><HtmlCard key={`${note.id}:${note.rev}`} load={() => cachedText(note)} title={baseName(note.path)} /></div>}
      <div className="file-actions">
        <button className="btn" onClick={() => downloadFile(note)}><Download size={15} />{t("下载")}</button>
        <button className="btn ghost" onClick={onMove}><FolderInput size={15} />{t("移动到…")}</button>
        <button className="btn ghost danger" onClick={onDelete}><Trash2 size={15} />{t("删除")}</button>
      </div>
      <Backlinks note={note} onOpen={onOpen} startOpen />
    </div></div>
  );
}

/// 历史版本：选一个版本，看它改了什么（和上一个版本比）、和现在比差在哪，或者看全文；可以恢复
type HistoryMode = "changes" | "current" | "full";

export type HistorySource = {
  revisions(): Promise<{rev:number;mtime:number;device:string|null;size:number;delta?:number|null}[]>;
  revision(rev:number): Promise<{content:string}>;
  restore?: (content:string) => Promise<void>;
};
export function HistoryModal({ note, onClose, source, onRestore }: { note: NoteMeta; onClose: () => void; source?: HistorySource; onRestore?: (content: string) => Promise<void> }) {
  const [revs, setRevs] = useState<{ rev: number; mtime: number; device: string | null; size: number; delta?: number | null }[] | null>(null);
  const [sel, setSel] = useState<{ rev: number; content: string } | null>(null);
  const [mode, setMode] = useState<HistoryMode>("changes");
  /// 比较的对象：上一个版本 / 现在的内容（按需读取）
  const [base, setBase] = useState<{ key: string; content: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  useEffect(() => { (source ? source.revisions() : NotesAPI.revisions(note.id)).then(setRevs).catch((e) => setError(errorText(e))); }, [note.id]);
  // 列表按时间从新到旧：上一个版本是排在它后面的那个
  const prevRev = useMemo(() => {
    if (!sel || !revs) return null;
    const sorted = [...revs].sort((a, b) => b.rev - a.rev);
    return sorted.find((r) => r.rev < sel.rev)?.rev ?? null;
  }, [sel, revs]);
  const latestRev = useMemo(() => (revs?.length ? Math.max(...revs.map((r) => r.rev)) : null), [revs]);
  const baseKey = !sel || mode === "full" ? null : mode === "changes" ? `rev:${prevRev ?? "none"}` : `rev:${latestRev ?? "none"}`;
  useEffect(() => {
    if (!baseKey || base?.key === baseKey) return;
    const rev = Number(baseKey.slice(4));
    if (!Number.isFinite(rev)) { setBase({ key: baseKey, content: "" }); return; }
    let live = true;
    (source ? source.revision(rev) : NotesAPI.revision(note.id, rev)).then((r) => { if (live) setBase({ key: baseKey, content: r.content }); }).catch((e) => setError(errorText(e)));
    return () => { live = false; };
  }, [baseKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const diff = useMemo(() => {
    if (!sel || mode === "full" || !base || base.key !== baseKey || base.content === null) return null;
    // 「这个版本的修改」：上一个版本 → 它；「和现在比」：它 → 现在（恢复会撤掉的那些）
    return mode === "changes" ? compactDiff(lineDiff(base.content, sel.content), 3) : compactDiff(lineDiff(sel.content, base.content), 3);
  }, [sel, base, baseKey, mode]);
  const restore = async () => {
    if (!sel || restoring) return;
    setRestoring(true);
    setError(null);
    try {
      const cur = useNotes.getState().notes[note.id] ?? note;
      if (source) await source.restore?.(sel.content);
      else if (onRestore) await onRestore(sel.content);
      else await NotesAPI.save({ id: note.id, path: cur.path, baseRev: cur.rev, content: sel.content });
      onClose();
    } catch (e) { setError(errorText(e)); }
    finally { setRestoring(false); }
  };
  return (
    <Modal title={t("历史版本")} onClose={onClose} actions={<>
      <button className="btn ghost" disabled={restoring} onClick={onClose}>{t("关闭")}</button>
      <button className="btn primary" disabled={restoring || !sel || sel.rev === note.rev || (!!source && !source.restore)} onClick={restore}>{restoring ? t("正在恢复…") : t("恢复这个版本")}</button>
    </>}>
      {error && <p className="error-text">{error}</p>}
      <div className="history">
        <div className="history-list">
          {revs?.map((r) => (
            <button key={r.rev} className={sel?.rev === r.rev ? "active" : ""} onClick={() => (source ? source.revision(r.rev).then(value=>({...value,rev:r.rev})) : NotesAPI.revision(note.id, r.rev)).then(setSel).catch((e) => setError(errorText(e)))}>
              <b>{formatTime(r.mtime)}{r.rev === note.rev ? t("（当前）") : ""}</b>
              <small>
                {r.device ?? t("未知设备")} · {formatSize(r.size)}
                {typeof r.delta === "number" && r.delta !== 0 ? ` (${r.delta > 0 ? `+${r.delta}` : r.delta})` : ""}
              </small>
            </button>
          ))}
        </div>
        <div className="history-main">
          {sel && (
            <div className="segmented history-modes">
              <button className={mode === "changes" ? "on" : ""} onClick={() => setMode("changes")}>{t("这一版的修改")}</button>
              <button className={mode === "current" ? "on" : ""} onClick={() => setMode("current")}>{t("和现在比")}</button>
              <button className={mode === "full" ? "on" : ""} onClick={() => setMode("full")}>{t("全文")}</button>
            </div>
          )}
          {!sel || mode === "full"
            ? <pre className="history-view">{sel ? sel.content : t("选择左边的一个版本查看")}</pre>
            : !diff ? <div className="history-view muted">{t("正在比较…")}</div>
            : <div className="history-view ai-diff history-diff">
                {diff.every((d) => d.kind === "same" || d.kind === "skip")
                  ? <div className="ai-diff-skip">{mode === "changes" ? t("这一版和上一版内容一样") : t("和现在的内容一样")}</div>
                  : diff.map((d, i) => d.kind === "skip"
                    ? <div key={i} className="ai-diff-skip">⋯ {t("{n} 行没变", { n: d.count })}</div>
                    : <div key={i} className={`ai-diff-line ${d.kind}`}><span>{d.kind === "add" ? "+" : d.kind === "del" ? "−" : " "}</span>{d.text || " "}</div>)}
              </div>}
        </div>
      </div>
    </Modal>
  );
}
