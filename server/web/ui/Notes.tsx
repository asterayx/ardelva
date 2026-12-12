// 笔记页：实时预览编辑器 + 反向链接、大纲、助理侧栏。文件树在侧栏「知识库」下面（ui/notes/Tree.tsx）。
// 没打开笔记时（/notes）是知识库首页：全文搜索、标签、空库说明；手机上文件树在侧栏抽屉里。
import { keys, lang, t } from "../lib/i18n";
import { EditorView } from "@codemirror/view";
import { OPEN_EVENT as PROPS_OPEN_EVENT } from "./notes/Properties";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { formatTools, plainLabel, type Tool, type ToolMenuItem } from "./notes/tools";
import { useLocation } from "wouter";
import {
  ChevronDown, ChevronLeft, ChevronRight, FilePlus, FileText, FileUp, FolderPlus, History, FolderTree,
  Link2, Pencil, BookOpen, Search, Trash2, Download, Hash, X,
  ListTree, Command as CommandIcon, SquarePen, Copy, CalendarDays, Tags, LayoutTemplate, Settings2, Sparkles, ListTodo, CalendarClock, NotebookPen, CornerDownRight, Plus, FolderInput, RotateCcw, FileDown, Loader2,
  RefreshCw, Smile, Mic, Square,
} from "lucide-react";
import { pinMenuItem, usePins } from "../lib/pins";
import { NotesAPI, baseName, cachedRaw, cachedText, normalizePath, openAttachment, parentDir, resolveLink, safeFileName, useNotes, type NoteMeta } from "../lib/notes";
import { HtmlCard, HtmlViewer, isHtmlFile } from "./HtmlPreview";
import { saveBlob } from "../lib/api";
import { PdfExportsAPI, floatTip, usePdfExports, type PdfExport } from "../lib/pdfExports";
import { Modal, TopBar, errorText, formatSize, formatTime, toast, useConfirm } from "./common";
import { NoteEditor, type EditorHandle, type SaveState } from "./notes/NoteEditor";
import { bodyRange, readingSelect } from "./notes/readingSelect";
import { undo } from "@codemirror/commands";
import { anchorLabel, captureAnchor, placeText, resolveAnchor, unwrapAnswer, type NoteAnchor } from "../lib/noteAnchor";
import { MeetingBar, RecordingPill } from "./notes/Meeting";
import { Dictation } from "./notes/dictation";
import { voiceSupported } from "../lib/voice";
import { ConflictBar } from "./notes/ConflictMerge";
import { compactDiff, lineDiff } from "../lib/linediff";
import { MeetingsAPI, meetingOfNote, useMeetings } from "../lib/meetings";
import { useStore } from "../lib/store";
import { useSuggestions } from "../lib/suggestions";
import { HomeTree, RowMenu, revealFolder, treeActions } from "./notes/Tree";
import { RecentDocuments } from "./notes/RecentDocuments";
import { KnowledgeShortcuts } from "./notes/KnowledgeShortcuts";
import { inFolder, useSpecialFolders } from "./notes/special";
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
import { linkKey } from "../../src/notes/paths";
import { DEFAULT_TEMPLATES, DEFAULT_TEMPLATES_EN } from "../../src/notes/template";
import { existsIn, localName } from "../../src/notes/lang";
import { NoteTableLinks } from "./TableLinks";
import {
  TagsPanel, TemplatePicker, insertFromTemplate, notesWithTag, renderFromTemplate, setPendingCursor, setPendingLine,
  templatesIn, todayPath, useNoteSettings,
} from "./notes/Templates";

const OUTLINE_KEY = "ardelva.notes.outline";
const AGENT_KEY = "ardelva.notes.agent";

export function NotesPage({ menu, id }: { menu: ReactNode; id?: string }) {
  const [, navigate] = useLocation();
  const notesMap = useNotes((s) => s.notes);
  const loaded = useNotes((s) => s.loaded);
  const loadError = useNotes((s) => s.error);
  const notes = useMemo(() => Object.values(notesMap), [notesMap]);
  const note = id ? notesMap[id] : undefined;
  // 模板、技能文件夹不在文件树里：面包屑点它们回到各自的管理页
  const special = useSpecialFolders();
  const openFolder = (dir: string) => (inFolder(dir, special.templates) ? navigate("/templates") : inFolder(dir, special.skills) ? navigate("/skills") : revealFolder(dir));
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{ note: NoteMeta; snippet: string }[] | null>(null);
  const [saveState, setSaveState] = useState<{ s: SaveState; msg?: string }>({ s: "saved" });
  /// 笔记里点了网页附件的链接：在全屏网页预览里打开（脚本能运行）
  const [webFile, setWebFile] = useState<{ note: NoteMeta; html: string } | null>(null);
  const [nset] = useNoteSettings();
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
  useEffect(() => { if (note?.kind === "md") void PdfExportsAPI.refresh(note.id); }, [note?.id, note?.kind]);
  const runExport = async (n: NoteMeta, force = false) => {
    try {
      const h = n.id === note?.id ? editor.current : null;
      if (h && !(await h.saveNow())) throw new Error(t("笔记还没保存好，没有导出。请稍后再试"));
      const job = await PdfExportsAPI.submit(n.id, force);
      if (!job) {
        if (!window.open(`/print/${n.id}`, "_blank")) location.assign(`/print/${n.id}`);
        return;
      }
      if (job.status === "done") void PdfExportsAPI.download(job);
      else floatTip(t("正在后台生成 PDF，好了会提示；可以继续编辑或者离开"));
    } catch (e) {
      floatTip(t("导出 PDF 失败：{error}", { error: errorText(e) }), undefined, true);
    }
  };
  const confirm = useConfirm();
  const [jump, setJump] = useState<{ id: string; sub: string; n: number } | null>(null);
  const [outline, setOutline] = useState<{ items: OutlineItem[]; active: number }>({ items: [], active: -1 });
  const [showOutline, setShowOutline] = useState(() => localStorage.getItem(OUTLINE_KEY) !== "0");
  // 阅读模式：同一个编辑器，只是不能改（点到哪里都不露出原文）。两种模式都可以连续双击扩大选区：词 → 段 → 全文
  const [reading, setReading] = useState(false);
  useEffect(() => {
    const off = readingSelect(() => editor.current?.view ?? null);
    // 只读时编辑器拿不到焦点：⌘A 选正文，⌘C 自己复制选中的部分
    const onKey = (e: KeyboardEvent) => {
      const view = editor.current?.view;
      const key = e.key.toLowerCase();
      if (!view || !view.state.readOnly || !(e.metaKey || e.ctrlKey) || (key !== "c" && key !== "a")) return;
      const active = document.activeElement as HTMLElement | null;
      if ((active && /^(INPUT|TEXTAREA)$/.test(active.tagName)) || (active?.isContentEditable && !view.dom.contains(active))) return;
      if (key === "a") {
        e.preventDefault();
        const r = bodyRange(view);
        view.dispatch({ selection: { anchor: r.from, head: r.to } });
        return;
      }
      const r = view.state.selection.main;
      if (r.empty) return;
      e.preventDefault();
      void navigator.clipboard.writeText(view.state.sliceDoc(r.from, r.to));
    };
    document.addEventListener("keydown", onKey);
    return () => { off(); document.removeEventListener("keydown", onKey); };
  }, []);
  const [outlinePop, setOutlinePop] = useState(false);
  const [palette, setPalette] = useState<null | "switch" | "command">(null);
  // 首页：文件 / 标签（和 iOS 一样记住上次选的）
  const [compact, setCompact] = useState(() => matchMedia("(max-width: 820px)").matches);
  useEffect(() => {
    const media = matchMedia("(max-width: 820px)");
    const change = () => setCompact(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  const [homeTab, setHomeTab] = useState<"files" | "tags">(() => localStorage.getItem("ardelva.notes.homeTab") === "tags" ? "tags" : "files");
  const pickHomeTab = (v: "files" | "tags") => { setHomeTab(v); localStorage.setItem("ardelva.notes.homeTab", v); };
  const searchBox = useRef<HTMLInputElement>(null);

  useEffect(() => { if (id) touchRecent(id); }, [id]);
  const toggleOutline = () => {
    // 宽屏切换右侧栏，窄屏弹出
    if (window.matchMedia("(max-width: 1180px)").matches) { setOutlinePop((v) => !v); return; }
    setShowOutline((v) => { localStorage.setItem(OUTLINE_KEY, v ? "0" : "1"); return !v; });
  };

  // 右侧的助理侧栏（记住开关）；选中的文字跟着编辑器的选区走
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
  const [ask, setAsk] = useState<{ seq: number; text?: string } | null>(null);
  const openAgent = (instruction?: string) => {
    const v = editor.current?.view;
    if (v) {
      const a = captureAnchor(v); setAnchor(a); setSelection(a.text);
      // 手机上助理从底部弹出：把要写的地方滚到上半屏
      setTimeout(() => v.dispatch({ effects: EditorView.scrollIntoView(a.from, { y: "start", yMargin: 90 }) }), 60);
    }
    localStorage.setItem(AGENT_KEY, "1");
    setAgentOpen(true);
    setAsk({ seq: Date.now(), text: instruction });
  };
  // 页面里的按钮请助理做事（随手记的「转成页面」等）：打开侧栏
  const agentReq = useAgentRequest((st) => st.req);
  useEffect(() => { if (agentReq) { localStorage.setItem(AGENT_KEY, "1"); setAgentOpen(true); } }, [agentReq]);
  const [newPage, setNewPage] = useState<NewPageInit | null>(null);
  // 上级链（面包屑）：顺着属性「上级」往上找，最多 6 层，遇到循环就停
  const parents = useMemo(() => {
    if (!note || note.kind !== "md") return [];
    const byPath = new Map(pagesIdx.pages.map((p) => [p.path, p]));
    const paths = pagesIdx.pages.map((p) => p.path);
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
  }, [note, pagesIdx.pages]);
  const children = useMemo(() => {
    if (!note || note.kind !== "md") return [];
    const k = linkKey(note.path);
    return pagesIdx.pages.filter((p) => p.id !== note.id && parentKey(p) === k).sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title, "zh-CN"));
  }, [note, pagesIdx.pages]);

  // 这篇引用的附件（助理侧栏里可以勾选为输入）
  const noteFiles = useMemo(() => {
    if (!note || note.kind !== "md") return [];
    const keys = new Set(pagesIdx.pages.find((p) => p.id === note.id)?.links ?? []);
    return notes.filter((n) => n.kind === "file" && !n.deleted && keys.has(linkKey(n.path))).map((n) => ({ id: n.id, path: n.path, size: n.size }));
  }, [note, pagesIdx.pages, notes]);
  const canAgent = note?.kind === "md" || note?.kind === "file";

  const [selection, setSelection] = useState("");
  useEffect(() => {
    if (!agentOpen) return;
    let t = 0;
    const read = () => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        const v = editor.current?.view;
        if (!v || !v.dom.contains(document.activeElement)) return; // 焦点到了侧栏：保持刚才的选区
        const r = v.state.selection.main;
        setSelection(r.empty ? "" : v.state.sliceDoc(r.from, r.to));
      }, 120);
    };
    document.addEventListener("selectionchange", read);
    document.addEventListener("keyup", read);
    return () => { clearTimeout(t); document.removeEventListener("selectionchange", read); document.removeEventListener("keyup", read); };
  }, [agentOpen]);
  useEffect(() => { setSelection(""); setAnchor(null); }, [id]);

  // ⌘O 快速切换，⌘P 命令面板，⌘L 助理（⌘⇧J 记一笔在侧栏里，哪个页面都能用）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const k = e.key.toLowerCase();
      if (k === "o") { e.preventDefault(); setPalette("switch"); }
      else if (k === "p") { e.preventDefault(); setPalette("command"); }
      else if (k === "l") { e.preventDefault(); toggleAgent(); }
      else if (k === "j" && !document.querySelector(".cm-editor")?.contains(document.activeElement)) { e.preventDefault(); openAgentRef.current(); }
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
  // 第一次用时放进默认模板（服务器记着只放一次）
  useEffect(() => {
    if (!loaded || sessionStorage.getItem("ardelva.notes.seeded")) return;
    sessionStorage.setItem("ardelva.notes.seeded", "1");
    void NotesAPI.seedTemplates().catch(() => undefined);
  }, [loaded]);

  // 全文搜索（打字停 300 毫秒后）；「tag:xx」或「#xx」按标签筛选
  const tagQuery = /^(?:tag:|#)(\S+)$/i.exec(query.trim())?.[1] ?? null;
  useEffect(() => {
    const q = query.trim();
    if (tagQuery) { setHits(null); return; }
    if (q.length < 2) { setHits(null); return; }
    const t = setTimeout(() => NotesAPI.search(q).then(setHits).catch(() => setHits([])), 300);
    return () => clearTimeout(t);
  }, [query, tagQuery]);

  const mdPaths = () => notes.filter((n) => n.kind === "md").map((n) => n.path);
  const open = (n: NoteMeta) => navigate(`/notes/${n.id}`);

  const act = async (f: () => Promise<unknown>) => {
    setError(null);
    try { await f(); } catch (e) { setError(errorText(e)); }
  };

  const createNote = async (dir: string, title: string, content?: string, template?: NoteMeta, parent?: string) => {
    const name = safeFileName(title || t("未命名"));
    let path = dir ? `${dir}/${name}.md` : `${name}.md`;
    for (let i = 2; notes.some((n) => n.path.toLowerCase() === path.toLowerCase()); i++) path = dir ? `${dir}/${name} ${i}.md` : `${name} ${i}.md`;
    let cursor: number | null = null;
    if (template) { const r = await renderFromTemplate(template, title); content = r.text; cursor = r.cursor; }
    if (parent) {
      const before = content ?? "";
      content = withParent(before, parent, lang);
      if (cursor !== null) cursor += content.length - before.length;
    }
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

  /// 点了 [[链接]]：存在就打开（带 #标题 / #^块ID 的跳过去），不存在就新建
  const openLink = (full: string) => {
    const hash = full.indexOf("#");
    const target = (hash >= 0 ? full.slice(0, hash) : full).trim();
    const sub = hash >= 0 ? full.slice(hash + 1).trim() : "";
    if (!target) { if (sub && !editor.current?.jumpToSub(sub)) setError(t("这篇里没有「{name}」", { name: sub })); return; }
    const hit = resolveLink(target, mdPaths(), note?.path);
    if (hit) {
      const n = notes.find((x) => x.path === hit);
      if (!n) return;
      if (sub) setJump((j) => ({ id: n.id, sub, n: (j?.n ?? 0) + 1 }));
      if (n.id !== id) open(n);
      return;
    }
    const file = notes.find((x) => x.kind === "file" && (x.path === target || baseName(x.path) === target.split("/").pop()));
    if (file && isHtmlFile(file.path)) {
      // 网页不能直接在新标签页打开原文件：那个地址为了安全不运行脚本（只剩静态文字，3D、图表都是空的）
      void cachedText(file).then((html) => setWebFile({ note: file, html })).catch((e) => setError(t("打不开：{error}", { error: errorText(e) })));
      return;
    }
    if (file) { void openAttachment(file).catch((e) => setError(t("打不开：{error}", { error: errorText(e) }))); return; }
    const p = normalizePath(target);
    if (!p) return;
    setNewPage({ name: baseName(p), dir: note ? parentDir(note.path) : "", linkDir: parentDir(p) || null, parent: note?.kind === "md" ? note : null });
  };

  const upload = async (file: File): Promise<string | null> => {
    const clean = safeFileName(file.name.replace(/\.[^.]+$/, ""), t("图片"));
    const ext = (file.name.match(/\.[^.]+$/)?.[0] ?? (file.type.startsWith("image/") ? `.${file.type.split("/")[1].replace("jpeg", "jpg")}` : "")).toLowerCase();
    let name = `${clean}${ext}`;
    if (notes.some((n) => n.path.split("/").pop()?.toLowerCase() === name.toLowerCase())) name = `${clean}-${Date.now().toString(36)}${ext}`;
    try {
      await NotesAPI.upload(`${localName("attachments", lang, existsIn(notes.filter((n) => !n.deleted).map((n) => n.path)))}/${name}`, file);
      return name;
    } catch (e) {
      setError(t("上传失败：{error}", { error: errorText(e) }));
      return null;
    }
  };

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
  /// 助理的内容写到记下的位置（没记就写到光标处）：直接写进编辑器，选中写进去的那段，提示里可以撤销（⌘Z 也行）
  const applyText = (raw: string, auto = false) => {
    const v = editor.current?.view;
    if (!v) return;
    const doc = v.state.doc.toString();
    const text = auto ? unwrapAnswer(raw) : raw;
    let at = anchor ? resolveAnchor(doc, anchor) : null;
    if (!at) {
      if (anchor && auto) { setError(t("找不到当时选中的位置了（那段文字可能被改过），请重新选中再点 ✨")); return; }
      const m = v.state.selection.main;
      at = { from: m.from, to: m.to };
    }
    const after = placeText(doc, at.from, at.to, text);
    if (after === doc) return;
    const done = at.to > at.from ? t("助理替换了选中的 {n} 个字", { n: at.to - at.from }) : t("助理写到了第 {n} 行", { n: v.state.doc.lineAt(at.from).number });
    // 只换掉变了的那一段
    let a = 0;
    while (a < doc.length && a < after.length && doc[a] === after[a]) a++;
    let b = 0;
    while (b < doc.length - a && b < after.length - a && doc[doc.length - 1 - b] === after[after.length - 1 - b]) b++;
    const insert = after.slice(a, after.length - b);
    // 选中改过的部分：一眼看到改了哪里，接着在侧栏说「再短一点」也是改这一段
    v.dispatch({
      changes: { from: a, to: doc.length - b, insert },
      selection: { anchor: a, head: a + insert.length },
      scrollIntoView: true, userEvent: "input.ai",
    });
    if (anchor) { const c = captureAnchor(v); setAnchor(c); setSelection(c.text); }
    // 撤销只在内容还是刚写完的样子时做（之后用户又改过的，用 ⌘Z 或历史版本）
    toast(done, () => { if (editor.current?.view === v && v.state.doc.toString() === after) undo(v); });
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
      await navigator.clipboard.writeText(view.state.sliceDoc(r.from, r.to).replace(/^\s+/, ""));
      toast(t("已复制全文"));
    } catch (e) { toast(errorText(e)); }
  };
  const commands = (): Command[] => {
    const list: Command[] = [
      { id: "switch", label: t("快速打开笔记"), hint: keys("⌘O"), icon: <Search size={15} />, run: () => setPalette("switch") },
      { id: "new", label: t("新建页面"), icon: <FilePlus size={15} />, run: () => setNewPage({ name: "", dir: note ? parentDir(note.path) : "" }) },
      { id: "folder", label: t("新建文件夹"), icon: <FolderPlus size={15} />, run: () => treeActions.newFolder("") },
      { id: "import", label: t("导入文档（Markdown、Word、zip）"), icon: <FileUp size={15} />, run: () => treeActions.importDocs(note ? parentDir(note.path) : "") },
      { id: "search", label: t("全文搜索"), icon: <Search size={15} />, run: () => { if (id) navigate("/notes"); setTimeout(() => searchBox.current?.focus(), 60); } },
      { id: "daily", label: t("打开今日手帐"), icon: <CalendarDays size={15} />, run: () => void openDaily() },
      { id: "todo", label: t("查看待办"), icon: <ListTodo size={15} />, run: () => navigate("/plan/todo") },
      { id: "agenda", label: t("查看日程（会议记笔记）"), icon: <CalendarDays size={15} />, run: () => navigate("/plan") },
      { id: "tags", label: t("浏览标签"), icon: <Tags size={15} />, run: () => { setQuery(""); setTag(null); if (id) navigate("/notes"); } },
      { id: "settings", label: t("笔记设置（模板、日记）"), icon: <Settings2 size={15} />, run: treeActions.settings },
      { id: "trash", label: t("回收站（恢复删掉的笔记）"), icon: <Trash2 size={15} />, run: treeActions.trash },
    ];
    if (note) {
      if (note.kind === "md") {
        list.push(
          { id: "outline", label: t("显示 / 隐藏大纲"), icon: <ListTree size={15} />, run: toggleOutline },
          { id: "reading", label: reading ? t("切换到编辑") : t("切换到阅读模式"), icon: reading ? <Pencil size={15} /> : <BookOpen size={15} />, run: () => setReading((r) => !r) },
          { id: "agent", label: t("助理（问这篇、写到选中处或光标处、存成新笔记）"), hint: keys("⌘J"), icon: <Sparkles size={15} />, run: () => setTimeout(() => openAgent(), 0) },
          { id: "agent-close", label: t("打开 / 关闭助理侧栏"), hint: keys("⌘L"), icon: <Sparkles size={15} />, run: toggleAgent },
          { id: "due", label: t("设置到期日（光标所在的待办）"), icon: <CalendarClock size={15} />, run: () => setTimeout(() => { const b = document.querySelector<HTMLElement>(".format-bar .due-btn"); if (b) editor.current?.setDue(b); }, 0) },
          // 只在会议类型的页面上开会议记录：普通笔记录音会被整理成会议纪要，普通笔记用编辑栏上的听写
          ...(isMeetingPage && !meetingOfNote(meetings, note.id) ? [{ id: "meeting", label: t("开始会议记录（录音、转写、整理笔记）"), icon: <NotebookPen size={15} />, run: () => void act(() => MeetingsAPI.open({ noteId: note.id })) }] : []),
          { id: "template", label: t("插入模板"), icon: <LayoutTemplate size={15} />, run: () => setPicker(true) },
          { id: "props", label: t("添加属性"), icon: <Hash size={15} />, run: () => {
            const v = editor.current?.view;
            if (!v) return;
            if (!v.state.doc.toString().startsWith("---")) v.dispatch({ changes: { from: 0, insert: "---\n---\n" + (v.state.doc.length ? "\n" : "") } });
            v.scrollDOM.scrollTop = 0;
            setTimeout(() => window.dispatchEvent(new Event(PROPS_OPEN_EVENT)), 0);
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
  const home = (
    <div className="notes-scroll"><div className="notes-home">
      <div className="notes-search notes-home-search">
        <Search size={15} />
        <input ref={searchBox} placeholder={t("搜索笔记全文，或输入 #标签")} value={query} onChange={(e) => setQuery(e.target.value)} />
        {query && <button className="icon-btn sm" onClick={() => setQuery("")} aria-label={t("清除")}><X size={14} /></button>}
      </div>
      {!loaded && !loadError && <div className="empty">{t("正在加载…")}</div>}
      {loadError && <div className="empty">{loadError}</div>}
      {tagQuery ? (
        notesWithTag(notes, tagQuery).length === 0 ? <div className="empty">{t("没有带 #{tag} 的笔记", { tag: tagQuery })}</div> : notesWithTag(notes, tagQuery).map((n) => (
          <button key={n.id} className="notes-hit" onClick={() => open(n)}>
            <b>{n.title || baseName(n.path)}</b>
            <small>{n.path}</small>
            <span>{(n.tags ?? []).map((t) => `#${t}`).join(" ")}</span>
          </button>
        ))
      ) : hits ? (
        hits.length === 0 ? <div className="empty">{t("没有找到")}</div> : hits.map((h) => (
          <button key={h.note.id} className="notes-hit" onClick={() => open(h.note)}>
            <b>{h.note.title || baseName(h.note.path)}</b>
            <small>{h.note.path}</small>
            <span>{h.snippet}</span>
          </button>
        ))
      ) : query.trim() || !loaded ? null : notes.length === 0 ? (
        <div className="notes-home-intro">
          <FileText size={30} strokeWidth={1.4} />
          <h2>{t("还没有笔记")}</h2>
          <p>{t("在这里写的 Markdown 笔记会同步到 iOS，也会成为助理的知识库：对话里可以说「记到笔记里」，消息上也可以点「存为笔记」。")}</p>
          <div className="notes-home-actions">
            <button className="btn primary sm" onClick={() => setNewPage({ name: "", dir: "" })}><FilePlus size={14} />{t("新建页面")}</button>
          </div>
        </div>
      ) : (
        <>
          {compact && <KnowledgeShortcuts />}
          <div className="segmented notes-home-tabs" role="tablist">
            <button role="tab" aria-selected={homeTab === "files"} className={homeTab === "files" ? "on" : ""} onClick={() => pickHomeTab("files")}>{compact ? t("文件") : t("最近编辑")}</button>
            <button role="tab" aria-selected={homeTab === "tags"} className={homeTab === "tags" ? "on" : ""} onClick={() => pickHomeTab("tags")}>{t("标签")}</button>
          </div>
          {homeTab === "tags" ? <TagsPanel notes={notes} active={tag} onTag={setTag} onOpen={open} activeId={id} />
            : compact ? <HomeTree /> : <RecentDocuments notes={notes} open={open} create={() => setNewPage({ name: "", dir: "" })} />}
        </>
      )}
    </div></div>
  );

  return (
    <>
      <div className={`notes ${note ? "has-note" : ""} ${note?.kind === "md" && showOutline ? "with-outline" : ""} ${canAgent && agentOpen ? "with-agent" : ""}`}>
        <div className="notes-main">
          <TopBar menu={<>{/* 打开了笔记（二级页面）：手机上和 iOS 一样只有返回 */}{!note && menu}{note && <button className="icon-btn mobile-only" onClick={() => navigate("/notes")} aria-label={t("全部笔记")}><ChevronLeft size={19} /></button>}</>} title={note ? <span className="notes-crumb" title={note.path}>{parents.length ? parents.map((p) => {
            const n = notes.find((x) => x.path === p);
            return <span key={p}><button className="crumb-link" onClick={() => n && open(n)}>{baseName(p)}</button> › </span>;
          }) : parentDir(note.path) && parentDir(note.path)!.split("/").map((seg, i, all) => {
            const dir = all.slice(0, i + 1).join("/");
            return <span key={dir}><button className="crumb-link" title={t("在文件树里打开「{name}」", { name: dir })} onClick={() => openFolder(dir)}>{seg}</button> / </span>;
          })}{note.kind === "md" && <button className="crumb-icon" title={t("图标…")} aria-label={t("图标…")} onClick={() => treeActions.setIcon(note)}><NoteIcon icon={note.icon} size={15} /></button>}{baseName(note.path)}</span> : <span className="hide-mobile">{t("知识库")}</span>} capsule={note ? undefined : t("知识库")} bordered>
            {note && <SaveBadge state={saveState} />}
            {note && pdfJob && <PdfBadge job={pdfJob} />}
            {note?.kind === "md" && <button className={`icon-btn ${reading ? "on" : ""}`} title={reading ? t("编辑") : t("阅读")} aria-label={reading ? t("编辑") : t("阅读")} aria-pressed={reading} onClick={() => setReading((r) => !r)}>{reading ? <Pencil size={16} /> : <BookOpen size={16} />}</button>}
            {note?.kind === "md" && <button className="icon-btn" title={t("大纲")} aria-label={t("大纲")} onClick={toggleOutline}><ListTree size={16} /></button>}
            {note?.kind === "file" && <button className={`icon-btn ai-btn ${agentOpen ? "on" : ""}`} title={t("问助理（⌘L）")} aria-label={t("问助理")} aria-pressed={agentOpen} onClick={toggleAgent}><Sparkles size={16} /></button>}
            {!note && <button className="icon-btn" title={t("新建页面")} aria-label={t("新建页面")} onClick={() => setNewPage({ name: "", dir: "" })}><SquarePen size={16} /></button>}
            {!note && <RowMenu label={t("更多")} items={[
              { label: t("新建文件夹"), icon: FolderPlus, run: () => treeActions.newFolder("") },
              { label: t("导入文档…"), icon: FileUp, run: () => treeActions.importDocs("") },
              { label: t("快速打开"), icon: Search, run: () => setPalette("switch") },
              { label: t("打开今日手帐"), icon: CalendarDays, run: () => void openDaily() },
              { label: t("回收站"), icon: Trash2, run: treeActions.trash },
              { label: t("笔记设置"), icon: Settings2, run: treeActions.settings },
            ]} />}
            <button className="icon-btn hide-mobile" title={t("命令（⌘P）")} aria-label={t("命令")} onClick={() => setPalette("command")}><CommandIcon size={15} /></button>
            {note && <NoteMenu note={note} pdf={pdfJob} onExport={(force) => void runExport(note, force)}
              onRename={() => treeActions.rename(note)}
              onHistory={() => setHistory(note)}
              onCopyAll={() => void copyAll()}
              onMove={() => treeActions.moveTo(note)}
              onReset={defaultTemplateOf(note) ? () => void resetTemplate(note) : undefined}
              onDelete={() => treeActions.remove(note)} />}
          </TopBar>
          <RecordingPill />
          {error && <div className="notes-error">{error}<button className="icon-btn sm" onClick={() => setError(null)}><X size={14} /></button></div>}
          {saveState.s === "error" && saveState.msg && <div className="notes-error" role="alert">{saveState.msg}
            <button className="btn sm" onClick={() => void editor.current?.saveNow()}>{t("重试")}</button></div>}
          {note && note.kind === "md" ? (
            <>
              {/* 听写只在不是会议的笔记上有（会议笔记用上面的录音条，录音转写进转写稿） */}
              {!reading && <FormatBar key={`format-${note.id}`} get={() => editor.current} onAI={() => openAgent()} onAttach={() => pickFile((f) => editor.current?.upload([f]))}
                onError={setError} dictate={!isMeetingPage && !meetingOfNote(meetings, note.id)} />}
              <ConflictBar note={note} editor={() => editor.current} />
              <MeetingBar key={`meeting-${note.id}`} note={note} editor={() => editor.current} onError={setError} meetingPage={isMeetingPage} />
              <div className="notes-body">
              <div className="notes-scroll">
                <div className="notes-page">
                  <NoteEditor key={note.id} note={note} onOpen={openLink} onUpload={upload} readOnly={reading} selectionToolbar onTemplate={() => setPicker(true)}
                    onTag={(t) => { setQuery(""); setTag(t); navigate("/notes"); }}
                    onAI={(_view, instruction) => openAgent(instruction)}
                    jump={jump?.id === note.id ? jump : undefined}
                    onOutline={(items, active) => setOutline({ items, active })}
                    onState={(s, msg) => setSaveState({ s, msg })} handle={(h) => { editor.current = h; }} />
                  <div className="note-foot">
                    <ChildPages note={note} list={children} onOpen={(p) => { const n = notes.find((x) => x.id === p.id); if (n) open(n); }}
                      onNew={() => setNewPage({ name: "", dir: parentDir(note.path), parent: note })} />
                    <Backlinks note={note} onOpen={open} />
                    {note.kind === "md" && <NoteTableLinks noteId={note.id} />}
                  </div>
                </div>
              </div>
              {showOutline && !agentOpen && <aside className="notes-outline"><Outline items={outline.items} active={outline.active} onJump={(p) => editor.current?.jumpTo(p)} /></aside>}
              </div>
              {outlinePop && (
                <Modal title={t("大纲")} onClose={() => setOutlinePop(false)}>
                  <Outline compact items={outline.items} active={outline.active} onJump={(p) => { setOutlinePop(false); editor.current?.jumpTo(p); }} />
                </Modal>
              )}
            </>
          ) : note && note.kind === "file" ? (
            <FilePreview note={note} onMove={() => treeActions.moveTo(note)} onDelete={() => treeActions.remove(note)} onOpen={open} />
          ) : id && loaded ? (
            <div className="welcome"><div><h2>{t("笔记不存在")}</h2><p>{t("它可能已经在其他设备上删除或改名了。")}</p></div></div>
          ) : home}
        </div>
        {note && canAgent && agentOpen && (
          <AgentPanel subject={{ kind: note.kind === "file" ? "file" : "note", id: note.id, path: note.path, title: baseName(note.path) }} selection={note.kind === "md" ? selection : ""}
            onClose={toggleAgent} onInsert={note.kind === "md" ? (t) => applyText(t) : undefined} pageType={note.kind === "md" ? pageType : null} files={noteFiles}
            anchor={note.kind === "md" ? anchor : null} anchorLabel={anchor ? anchorLabel(anchor) : ""} onClearAnchor={() => setAnchor(null)}
            onAnswer={note.kind === "md" ? (t) => applyText(t, true) : undefined} ask={ask} />
        )}
      </div>
      {newPage && <NewPageDialog init={newPage} notes={notes} settings={nset} types={pagesIdx.types} onClose={() => setNewPage(null)}
        onDaily={() => { setNewPage(null); void openDaily(); }}
        onCreate={(r) => act(async () => { await createNote(r.dir, r.name, r.template ? undefined : `# ${r.name}\n\n`, r.template, r.parent); setNewPage(null); })} />}
      {history && <HistoryModal note={history} onClose={() => setHistory(null)} />}
      {picker && <TemplatePicker notes={notes} settings={nset} onPick={applyTemplate} onClose={() => setPicker(false)} />}
      {palette === "switch" && <QuickSwitcher notes={notes} onOpen={open} onClose={() => setPalette(null)}
        onCreate={(name) => { const p = normalizePath(name); if (p) setNewPage({ name: baseName(p), dir: note ? parentDir(note.path) : "", linkDir: parentDir(p) || null }); }} />}
      {palette === "command" && <CommandPalette onClose={() => setPalette(null)} commands={commands()} />}
      {webFile && <HtmlViewer html={webFile.html} title={webFile.note.path.split("/").pop()!} onClose={() => setWebFile(null)} onDownload={() => downloadFile(webFile.note)} />}
      {confirm.node}
    </>
  );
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

function NoteMenu({ note, pdf, onExport, onRename, onHistory, onCopyAll, onMove, onReset, onDelete }: { note: NoteMeta; pdf?: PdfExport; onExport: (force?: boolean) => void; onRename: () => void; onHistory: () => void; onCopyAll: () => void; onMove: () => void; onReset?: () => void; onDelete: () => void }) {
  const md = note.kind === "md";
  const pinned = usePins((s) => s.items.some((x) => x.kind === "note" && x.id === note.id));
  return <RowMenu items={[
    ...(md ? [pinMenuItem({ kind: "note", id: note.id }, pinned)] : []),
    { label: t("重命名"), icon: Pencil, run: onRename },
    ...(md ? [{ label: t("图标…"), icon: Smile, run: () => treeActions.setIcon(note) }] : []),
    { label: t("移动到…"), icon: FolderInput, run: onMove },
    ...(md ? [
      { label: t("复制全文"), icon: Copy, run: onCopyAll },
      { label: t("历史版本"), icon: History, run: onHistory },
      ...(onReset ? [{ label: t("恢复成默认模板"), icon: RotateCcw, run: onReset }] : []),
      ...pdfItems(pdf, onExport),
      { label: t("下载 .md"), icon: Download, run: () => { void NotesAPI.read(note.id).then((r) => saveBlob(new Blob([r.content ?? ""], { type: "text/markdown" }), note.path.split("/").pop()!)); } },
    ] : [
      { label: t("下载"), icon: Download, run: () => downloadFile(note) },
    ]),
    { label: md ? t("删除") : t("删除附件"), icon: Trash2, run: onDelete, danger: true },
  ]} />;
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

const downloadFile = (note: NoteMeta) => void cachedRaw(note).then((u) => { const a = document.createElement("a"); a.href = u; a.download = note.path.split("/").pop()!; a.click(); });

function SaveBadge({ state }: { state: { s: SaveState; msg?: string } }) {
  const text = { saved: t("已同步"), dirty: t("编辑中"), saving: t("正在保存…"), error: t("未保存") }[state.s];
  return <span className={`save-badge ${state.s}`} title={state.msg}>{text}</span>;
}

/// 编辑栏：按钮在 notes/tools.ts（App 键盘上方的工具栏也用那一份）。左边一组，右边撤销 / 助理 / 重做；缩进两个只在触屏上有
function FormatBar({ get, onAttach, onAI, onError, dictate }: {
  get: () => EditorHandle | null; onAttach: () => void; onAI: () => void;
  onError: (msg: string | null) => void;
  /// 显示听写按钮（不是会议的笔记）
  dictate?: boolean;
}) {
  const tools = useMemo(formatTools, []);
  const [dict, setDict] = useState<Dictation | null>(null);
  /// 点了停止、还在识别整理：按钮灰着不能点
  const [stopping, setStopping] = useState(false);
  // 换笔记、关掉编辑栏时停掉；Esc 结束
  useEffect(() => () => dict?.cancel(), [dict]);
  useEffect(() => {
    if (!dict) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") dict.stop(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [dict]);
  const toggleDictation = async () => {
    if (dict) { dict.stop(); return; }
    const view = get()?.view;
    if (!view) return;
    onError(null);
    const d: Dictation = new Dictation(view, (msg) => onError(msg), () => { setDict((cur) => (cur === d ? null : cur)); setStopping(false); },
      { onStopped: () => setStopping(true) });
    try { await d.start(); } catch (e) { onError(errorText(e)); return; }
    view.focus();
    setDict(d);
  };
  const run = (tool: Tool | ToolMenuItem, anchor?: HTMLElement) => { const h = get(); if (h) tool.run?.({ h, anchor, attach: onAttach, ai: onAI }); };
  const group = (g: Tool["group"]) => {
    const list = tools.filter((x) => x.group === g);
    return (
      <div className={`fb-group ${g === "hist" ? "fb-hist" : ""}`} style={{ "--n": list.length } as CSSProperties}>
        {list.map((tool) => tool.menu
          ? <ToolMenu key={tool.id} tool={tool} run={run} />
          : <button key={tool.id} className={`icon-btn sm ${tool.id === "ai" ? "ai-btn" : ""} ${tool.id === "due" ? "due-btn" : ""} ${tool.touch ? "touch-only" : ""}`} title={tool.label} aria-label={plainLabel(tool.label)}
              onMouseDown={(e) => e.preventDefault()} onClick={(e) => run(tool, e.currentTarget)}><tool.icon size={15} /></button>)}
      </div>
    );
  };
  const dictButton = dictate && voiceSupported() && (
    <div className="fb-group" style={{ "--n": 1 } as CSSProperties}>
      <button className={`icon-btn sm ${dict && !stopping ? "dictate-on" : ""}`} onMouseDown={(e) => e.preventDefault()} onClick={() => void toggleDictation()}
        disabled={stopping}
        title={stopping ? t("正在识别和整理…") : dict ? t("结束听写（Esc）") : t("听写：从光标处开始，说的话转成文字插进来")}
        aria-label={stopping ? t("正在识别和整理…") : dict ? t("结束听写") : t("听写")}>
        {dict && !stopping ? <Square size={13} fill="currentColor" /> : <Mic size={15} />}
      </button>
    </div>
  );
  return <div className="format-bar">{group("main")}{dictButton}{group("hist")}</div>;
}

/// 编辑栏上点了弹出小菜单的按钮（标题：正文 / 一到三级标题）
function ToolMenu({ tool, run }: { tool: Tool; run: (item: ToolMenuItem) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div className="fb-menu-wrap" ref={box}>
      <button className={`icon-btn sm ${open ? "on" : ""}`} title={tool.label} aria-label={tool.label} aria-haspopup="menu" aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen((v) => !v)}><tool.icon size={15} /></button>
      {open && (
        <div className="fb-menu" role="menu">
          {tool.menu!.map((m) => (
            <button key={m.label} role="menuitem" className={`fb-menu-item ${m.cls ?? ""}`} onMouseDown={(e) => e.preventDefault()}
              onClick={() => { run(m); setOpen(false); }}>
              <span>{m.label}</span>{m.keys && <kbd>{m.keys}</kbd>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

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

function Backlinks({ note, onOpen, startOpen = false }: { note: NoteMeta; onOpen: (n: NoteMeta) => void; startOpen?: boolean }) {
  const [list, setList] = useState<{ note: NoteMeta; lines: string[] }[] | null>(null);
  const seq = useNotes((s) => s.seq);
  useEffect(() => {
    const t = setTimeout(() => NotesAPI.backlinks(note.path).then(setList).catch(() => setList([])), 400);
    return () => clearTimeout(t);
  }, [note.path, seq]);
  // 默认收起成一个小按钮，点了才展开；换一篇笔记重新收起
  const [open, setOpen] = useState(startOpen);
  const box = useRef<HTMLElement>(null);
  useEffect(() => setOpen(startOpen), [note.path, startOpen]);
  // 展开后滚到能看见列表
  useEffect(() => { if (open && !startOpen) box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [open, startOpen]);
  if (!list) return null;
  return (
    <section ref={box} className={`backlinks ${open ? "open" : ""}`}>
      <button className="backlinks-toggle" onClick={() => setOpen(!open)} aria-expanded={open} title={open ? t("收起反向链接") : note.kind === "file" ? t("查看哪些笔记引用了这个附件") : t("查看哪些笔记链接到这里")}>
        <Link2 size={13} />{t("反向链接")} <span>{list.length}</span>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {!open ? null : list.length === 0 ? <p className="muted">{note.kind === "file" ? t("还没有笔记引用这个附件。在笔记里写 [[{name}]] 或 ![[{name}]] 就会出现在这里。", { name: note.path.split("/").pop()! }) : t("还没有其他笔记链接到这里。在别的笔记里写 [[{name}]] 就会出现在这里。", { name: baseName(note.path) })}</p> : list.map((b) => (
        <button key={b.note.id} className="backlink" onClick={() => onOpen(b.note)}>
          <b>{b.note.title || baseName(b.note.path)}</b>
          {b.lines.map((l, i) => <span key={i}>{l}</span>)}
        </button>
      ))}
    </section>
  );
}

function FilePreview({ note, onMove, onDelete, onOpen }: { note: NoteMeta; onMove: () => void; onDelete: () => void; onOpen: (n: NoteMeta) => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const image = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(note.path);
  useEffect(() => { if (image) void cachedRaw(note).then(setUrl).catch(() => undefined); }, [note, image]);
  return (
    <div className="notes-scroll"><div className="notes-page file-preview">
      <h2>{note.path.split("/").pop()}</h2>
      <p className="muted">{formatSize(note.size)} · {formatTime(note.mtime)}</p>
      {image && url && <img src={url} alt="" />}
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

function HistoryModal({ note, onClose }: { note: NoteMeta; onClose: () => void }) {
  const [revs, setRevs] = useState<{ rev: number; mtime: number; device: string | null; size: number }[] | null>(null);
  const [sel, setSel] = useState<{ rev: number; content: string } | null>(null);
  const [mode, setMode] = useState<HistoryMode>("changes");
  /// 比较的对象：上一个版本 / 现在的内容（按需读取）
  const [base, setBase] = useState<{ key: string; content: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { NotesAPI.revisions(note.id).then(setRevs).catch((e) => setError(errorText(e))); }, [note.id]);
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
    NotesAPI.revision(note.id, rev).then((r) => { if (live) setBase({ key: baseKey, content: r.content }); }).catch((e) => setError(errorText(e)));
    return () => { live = false; };
  }, [baseKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const diff = useMemo(() => {
    if (!sel || mode === "full" || !base || base.key !== baseKey || base.content === null) return null;
    // 「这个版本的修改」：上一个版本 → 它；「和现在比」：它 → 现在（恢复会撤掉的那些）
    return mode === "changes" ? compactDiff(lineDiff(base.content, sel.content), 3) : compactDiff(lineDiff(sel.content, base.content), 3);
  }, [sel, base, baseKey, mode]);
  const restore = async () => {
    if (!sel) return;
    try {
      const cur = useNotes.getState().notes[note.id] ?? note;
      await NotesAPI.save({ id: note.id, path: cur.path, baseRev: cur.rev, content: sel.content });
      onClose();
    } catch (e) { setError(errorText(e)); }
  };
  return (
    <Modal title={t("历史版本")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("关闭")}</button>
      <button className="btn primary" disabled={!sel || sel.rev === note.rev} onClick={restore}>{t("恢复这个版本")}</button>
    </>}>
      {error && <p className="error-text">{error}</p>}
      <div className="history">
        <div className="history-list">
          {revs?.map((r) => (
            <button key={r.rev} className={sel?.rev === r.rev ? "active" : ""} onClick={() => NotesAPI.revision(note.id, r.rev).then(setSel).catch((e) => setError(errorText(e)))}>
              <b>{formatTime(r.mtime)}{r.rev === note.rev ? t("（当前）") : ""}</b>
              <small>{r.device ?? t("未知设备")} · {formatSize(r.size)}</small>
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
