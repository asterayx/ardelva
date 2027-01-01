import { isDocument, isInboxDir, importFolder } from "../../../src/notes/documentBrief";
import { afterImport, recent, autoArchive, useBriefs, briefKey, archive, currentInbox } from "../../lib/documentImports";
import {DirectoryBack,useDirectoryOrder} from "../Directory";
import { compareTreeNodes, isReadme } from "../../lib/libraryOrder";
import { LibraryMatches } from "./LibrarySearch";
import { Fragment } from "react";
import { showPersonal } from "../../lib/libraryNavigation";
import type { ShareMeta, ShareOptions } from "../../../src/shareContent";
import { api } from "../../lib/api";
import { accountKey } from "../../lib/account";
// 知识库文件树：放在侧栏「知识库」下面（展开时），哪个页面都能用。
// 按名字筛选；文件夹展开状态记在 localStorage；拖动移动；右键或「⋯」菜单（新建、重命名、移动、删除）；打开的笔记高亮，面包屑可定位到目录。
// 重命名、新建文件夹、移动、删除确认、回收站、笔记设置这些对话框由 TreeDialogs（侧栏里一直挂着）统一显示，
// 笔记页的菜单和命令面板也通过 treeActions 打开同一套。新建页面发给笔记页（useNewPageRequest），那里有模板和类型。
// 这个文件跟着侧栏一起加载，不要引入编辑器（CodeMirror）等大的模块。
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { navigate } from "wouter/use-browser-location";
import {
  Sparkles, ExternalLink, ChevronDown, ChevronRight, FilePlus, FileText, FileUp, Loader2, Folder, FolderInput, FolderOpen, FolderPlus, Image as ImageIcon, MoreHorizontal, Paperclip, Pencil, Smile, Trash2,
} from "lucide-react";
import { lang, t } from "../../lib/i18n";
import { MAX_ATTACHMENT_BYTES, MAX_IMPORT_BYTES, MAX_NOTE_BYTES, NotesAPI, isMarkdown, markdownTooLarge, baseName, importSizeLimit, normalizePath, parentDir, safeFileName, useNotes, type ImportResult, type NoteMeta } from "../../lib/notes";
import { pinMenuItem, usePins } from "../../lib/pins";
import { SuggestionsAPI, useSuggestions } from "../../lib/suggestions";
import { useAgentRequest } from "../../lib/agentRequest";
import { useNewPageRequest } from "../../lib/newPage";
import { useSidebar } from "../../lib/sidebar";
import { Modal, toast, errorText, formatTime, formatSize, useConfirm, useEscape } from "../common";
import { MoveToDialog } from "./MoveTo";
import { NoteIcon, NoteIconPicker } from "./NoteIcon";
import { TrashModal } from "./Trash";
import { NoteSettingsModal, useNoteSettings } from "./Templates";
import { parseFrontmatterEntries, setFrontmatterEntries, splitFrontmatterBlock } from "../../../src/notes/properties";
import { documentsOnly, inFolder, useSpecialFolders } from "./special";

export interface TreeNode { name: string; path: string; dir: boolean; note?: NoteMeta; children: TreeNode[] }
type Target = NoteMeta | string;

const TREE_PAGE = 150;
export function buildTree(notes: NoteMeta[]): TreeNode {
  const root: TreeNode = { name: "", path: "", dir: true, children: [] };
  const dirs = new Map<string, TreeNode>([["", root]]);
  const dirOf = (p: string): TreeNode => {
    const k = p.toLowerCase();
    let d = dirs.get(k);
    if (d) return d;
    const parent = dirOf(parentDir(p));
    d = { name: p.split("/").pop()!, path: p, dir: true, children: [] };
    parent.children.push(d);
    dirs.set(k, d);
    return d;
  };
  for (const n of notes) {
    if (n.kind === "dir") { dirOf(n.path).note = n; continue; }
    dirOf(parentDir(n.path)).children.push({ name: n.path.split("/").pop()!, path: n.path, dir: false, note: n, children: [] });
  }
  const sort = (d: TreeNode) => {
    d.children.sort(compareTreeNodes);
    d.children.forEach((c) => c.dir && sort(c));
  };
  sort(root);
  return root;
}

// MARK: 操作（对话框）

const FolderAgentPanel = lazy(() => import("../AgentPanel").then((m) => ({ default: m.AgentPanel })));

const DocumentOrganizer=lazy(()=>import("./DocumentOrganizer").then(m=>({default:m.DocumentOrganizer})));
interface TreeUI {
  organizer?:boolean;
  recent?: boolean;
  notice?: {count:number};
  folderAgent: NoteMeta | null;
  dialog: null | { kind: "folder" | "rename"; dir?: string; target?: Target; value: string };
  moving: Target | null;
  deleting: Target | null;
  trash: boolean;
  settings: boolean;
  /// 选图标的笔记或文件夹
  icon: NoteMeta | { folder: string; icon?: string } | null;
  error: string | null;
  /// 导入文档：正在上传 / 导入的文件，做完后的结果
  importing: null | { name: string; index: number; count: number; pct: number };
  imported: null | { dir: string; results: (ImportResult & { name: string })[]; errors: { name: string; error: string }[] };
}
const useTreeUI = create<TreeUI>(() => ({ folderAgent: null, dialog: null, moving: null, deleting: null, trash: false, settings: false, icon: null, error: null, importing: null, imported: null }));

function importBusy() {
  if (!useTreeUI.getState().importing) return false;
  toast(t("上一批文档仍在导入，请完成后再试"));
  return true;
}

/// 逐个上传，读取或上传失败只影响当前文件。
async function importDocs(dir: string, files: File[]) {
  if (importBusy()) return;
  useTreeUI.setState({notice:undefined});
  const root = !dir;
  if (!dir) {
    const paths = Object.values(useNotes.getState().notes).map((n) => n.path);
    dir = importFolder(new Date(), (d) => paths.some((p) => p === d || p.startsWith(d + "/")));
  }
  const results: (ImportResult & { name: string })[] = [];
  const errors: { name: string; error: string }[] = [];
  for (const [i, f] of files.entries()) {
    useTreeUI.setState({ importing: { name: f.name, index: i, count: files.length, pct: 0 } });
    try {
      // 超过上限的不上传，直接说明上限（服务器的上限和这里是同一个）
      if (f.size > importSizeLimit(f.name)) {
        errors.push({ name: f.name, error: t("文件有 {size}，超过上限（单个文档最多 {doc} MB，.zip 最多 {zip} MB）", { size: formatSize(f.size), doc: MAX_ATTACHMENT_BYTES / 1024 / 1024, zip: MAX_IMPORT_BYTES / 1024 / 1024 }) });
        continue;
      }
      // Markdown 导入后就是一篇笔记：原文一定超过单篇笔记上限的也不上传（转换后的正文仍由服务器检查）
      if (f.size > MAX_NOTE_BYTES && isMarkdown(f.name) && markdownTooLarge(f.name, f.size, new Uint8Array(await f.slice(0, 2).arrayBuffer()))) {
        errors.push({ name: f.name, error: t("文件有 {size}，超过单篇笔记的上限（{limit} MB），请拆成几篇再导入", { size: formatSize(f.size), limit: MAX_NOTE_BYTES / 1024 / 1024 }) });
        continue;
      }
      const direct = isDocument(f.name);
      const r = await NotesAPI.importFile(f, direct && root ? currentInbox() : dir, (done, total) => useTreeUI.setState({ importing: { name: f.name, index: i, count: files.length, pct: total ? done / total : 0 } }), direct);
      if (r.document) {
        useNotes.getState().apply([r.document]);
        afterImport(r.document,root,toast);
      }
      results.push({ ...r, name: f.name });
    } catch (e) { errors.push({ name: f.name, error: errorText(e) }); }
  }
  if (!errors.length && results.length && results.every(r=>r.document)) {
    const notice={count:results.length};
    useTreeUI.setState({ importing:null, notice });
    setTimeout(()=>{
      if(useTreeUI.getState().notice===notice) useTreeUI.setState({notice:undefined});
    },10000);
  } else useTreeUI.setState({ importing: null, imported: { dir, results, errors } });
  void useNotes.getState().refresh();
}
const fail = (e: unknown) => useTreeUI.setState({ error: errorText(e) });

/// 打开着的笔记（地址 /notes/:id）
const currentNoteId = () => /^\/notes\/([^/]+)/.exec(window.location.pathname)?.[1]?.toUpperCase();

export const treeActions = {
  organizeHistory:()=>useTreeUI.setState({organizer:true,recent:false,notice:undefined}),
  recent: () => useTreeUI.setState({recent:true,notice:undefined}),
  async organizeFolder(path: string) {
    try {
      // 隐含目录补一个目录节点，以稳定 ID 关联对话，移动或改名后仍能找到。
      const folder = await NotesAPI.mkdir(path);
      useTreeUI.setState({ folderAgent: folder });
    } catch (e) { fail(e); }
  },
  /// 新建页面：交给笔记页（不在笔记页时先过去）
  newPage(dir?: string) {
    useNewPageRequest.getState().request(dir === undefined ? undefined : { dir, linkDir: dir || null });
    if (!window.location.pathname.startsWith("/notes")) navigate("/notes");
  },
  newFolder: (dir = "") => useTreeUI.setState({ dialog: { kind: "folder", dir, value: "" } }),
  rename: (target: Target) => useTreeUI.setState({ dialog: { kind: "rename", target, value: typeof target === "string" ? target.split("/").pop()! : baseName(target.path) } }),
  moveTo: (target: Target) => useTreeUI.setState({ moving: target }),
  remove: (target: Target) => useTreeUI.setState({ deleting: target }),
  trash: () => useTreeUI.setState({ trash: true }),
  /// 选图标（emoji 或内置图标，写进笔记的 icon 属性）
  setIcon: (n: NoteMeta) => useTreeUI.setState({ icon: n }),
  /// 文件夹图标（存在服务器上这个文件夹的那一行，改名、移动时跟着走）
  setFolderIcon: (folder: string, icon?: string) => useTreeUI.setState({ icon: { folder, icon } }),
  settings: () => useTreeUI.setState({ settings: true }),
  /// 导入文档：选文件（可以多选）后导入到 dir
  importDocs(dir = "") {
    if (importBusy()) return;
    // 选取期间保持控件挂载，重复选择同一文件也会触发 change。
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    document.querySelector("input[data-document-picker]")?.remove();
    input.dataset.documentPicker = "";
    input.tabIndex=-1;
    input.style.cssText="position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
    input.oncancel = () => input.remove();
    input.onchange = () => {
      const files = [...(input.files ?? [])];
      input.remove();
      if (files.length) void importDocs(dir, files).catch(fail);
    };
    document.body.append(input);
    try {
      input.click();
    } catch (e) {
      input.remove();
      fail(e);
    }
  },
  async move(from: Target, toDir: string) {
    const path = typeof from === "string" ? from : from.path;
    const name = path.split("/").pop()!;
    const to = toDir ? `${toDir}/${name}` : name;
    if (to === path || toDir.toLowerCase().startsWith(path.toLowerCase() + "/")) return;
    try { await NotesAPI.move(typeof from === "string" ? { from } : { id: from.id }, to); } catch (e) { fail(e); }
  },
};

/// 树的对话框和出错提示：侧栏里挂一份（哪个页面都在）
export function TreeDialogs() {
  const ui = useTreeUI();
  const notesMap = useNotes((s) => s.notes);
  const notes = useMemo(() => Object.values(notesMap), [notesMap]);
  const special = useSpecialFolders();
  const [nset] = useNoteSettings();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  // 删除：先确认
  useEffect(() => {
    const target = ui.deleting;
    if (!target) return;
    useTreeUI.setState({ deleting: null });
    void (async () => {
      const question = typeof target === "string" ? t("删除文件夹「{name}」和里面的全部内容？", { name: target }) : t("删除「{name}」？", { name: baseName(target.path) });
      const refNote = typeof target !== "string" && target.kind === "file" ? t("引用它的笔记里会显示成找不到。") : "";
      const body = nset.trashDays < 0 ? t("各设备上都会删除。删掉的内容放进回收站，随时可以恢复。") : t("各设备上都会删除。删掉的内容放进回收站，{n} 天内可以恢复。", { n: nset.trashDays });
      const ids = new Set(typeof target === "string"
        ? notes.filter(n => n.kind === "md" && n.path.toLowerCase().startsWith(target.toLowerCase() + "/")).map(n => n.id)
        : target.kind === "md" ? [target.id] : []);
      let snapshots: ShareMeta[] = [];
      let unavailable = false;
      if (ids.size) {
        try {
          const { links } = await api<ShareOptions>("GET", "/links", undefined, { signal: AbortSignal.timeout(3000) });
          snapshots = links.filter(l => l.kind === "note" && ids.has(l.source) && l.mode !== "live" &&
            !l.inactive && (!l.expires || l.expires > Date.now()));
        } catch { unavailable = true; }
      }
      const revoke = new Set<string>();
      const details = <>
        {[refNote, body].filter(Boolean).join(lang === "en" ? " " : "")}
        {unavailable && <p>{t("暂时无法检查分享链接。删除原文不会撤销快照，请在「我的分享」中核对。")}</p>}
        {snapshots.length > 0 && <>
          <p>{t("以下快照在删除原文后仍可访问。勾选要同时撤销的链接。")}</p>
          {snapshots.map(link => <label key={link.id} style={{ display: "block", overflowWrap: "anywhere" }}>
            <input type="checkbox" onChange={e => {
              if (e.target.checked) revoke.add(link.id); else revoke.delete(link.id);
            }} /> {link.title} · {link.public ? t("公开") : t("组织内")} · {new Date(link.updated).toLocaleString(lang)}
          </label>)}
        </>}
      </>;
      if (!(await confirm.ask(question, { body: details, confirm: t("删除"), danger: true }))) return;
      const cur = currentNoteId();
      const curNote = cur ? useNotes.getState().notes[cur] : undefined;
      try {
        // Stop before deleting the source if a requested revocation fails.
        for (const id of revoke) await api("DELETE", "/links/" + id);
        await NotesAPI.remove(typeof target === "string" ? { path: target } : { id: target.id });
        const gone = typeof target !== "string" ? target.id === cur : !!curNote && curNote.path.toLowerCase().startsWith(target.toLowerCase() + "/");
        if (gone) navigate("/notes", { replace: true });
      } catch (e) { fail(e); }
    })();
  }, [ui.deleting]);

  // 出错提示几秒后自动消失
  useEffect(() => {
    if (!ui.error) return;
    const timer = setTimeout(() => useTreeUI.setState({ error: null }), 6000);
    return () => clearTimeout(timer);
  }, [ui.error]);

  const dialog = ui.dialog;
  useEffect(() => { setDialogError(null); }, [dialog?.kind, dialog?.dir, dialog?.target]);
  const close = () => { setDialogError(null); useTreeUI.setState({ dialog: null }); };
  const submit = async () => {
    if (!dialog || busy) return;
    const v = dialog.value.trim();
    if (!v) return;
    setBusy(true);
    setDialogError(null);
    try {
      if (dialog.kind === "folder") {
        const p = normalizePath(dialog.dir ? `${dialog.dir}/${v}` : v);
        if (!p) throw new Error(t("文件夹名不合法"));
        const low = p.toLowerCase();
        const exists = notes.some((n) => !n.deleted && (
          (n.kind === "dir" && n.path.toLowerCase() === low) ||
          n.path.toLowerCase().startsWith(low + "/")
        ));
        if (exists) {
          const msg = t("「{name}」已经存在", { name: v });
          setDialogError(msg);
          fail(new Error(msg));
          return;
        }
        await NotesAPI.mkdir(p);
      } else if (dialog.target) {
        const target = dialog.target;
        const from = typeof target === "string" ? target : target.path;
        const isMd = typeof target !== "string" && target.kind === "md";
        const ext = typeof target !== "string" && target.kind === "file" ? (from.match(/\.[^./]+$/)?.[0] ?? "") : "";
        const name = safeFileName(v.replace(/\.md$/i, ""));
        const to = (parentDir(from) ? parentDir(from) + "/" : "") + name + (isMd ? ".md" : ext && !name.toLowerCase().endsWith(ext) ? ext : "");
        if (to !== from) {
          await NotesAPI.move(typeof target === "string" ? { from: target } : { id: target.id }, to);
          if (isMd && inFolder(from, special.templates)) {
            const oldBase = baseName(from);
            const newBase = baseName(to);
            if (oldBase && newBase && oldBase !== newBase) {
              try {
                const latest = await NotesAPI.read(target.id);
                const content = latest.content ?? "";
                const fm = splitFrontmatterBlock(content);
                if (fm) {
                  const entries = parseFrontmatterEntries(fm.fm);
                  let updated = false;
                  const nextEntries = entries.map((entry) => {
                    if (entry.kind === "prop" && entry.prop.key === "type" && typeof entry.prop.value === "string" && entry.prop.value.trim() === oldBase) {
                      updated = true;
                      return { kind: "prop" as const, prop: { ...entry.prop, value: newBase, raw: undefined } };
                    }
                    return entry;
                  });
                  if (updated) {
                    const nextContent = setFrontmatterEntries(content, nextEntries);
                    await NotesAPI.save({ id: latest.note.id, path: latest.note.path, baseRev: latest.note.rev, content: nextContent });
                  }
                }
              } catch { /* 重命名已成功，type 同步失败不阻塞关闭 */ }
            }
          }
        }
      }
      close();
    } catch (e) { setDialogError(errorText(e)); fail(e); } finally { setBusy(false); }
  };

  return <>
    {dialog && (
      <Modal title={dialog.kind === "folder" ? (dialog.dir ? t("新建子文件夹") : t("新建文件夹")) : t("重命名")} onClose={close} actions={<>
        <button className="btn ghost" onClick={close}>{t("取消")}</button>
        <button className="btn primary" disabled={!dialog.value.trim() || busy} onClick={submit}>{dialog.kind === "rename" ? t("保存") : t("新建")}</button>
      </>}>
        {dialog.dir && <p className="page-sub" style={{ margin: "0 0 8px" }}>{t("位置：{path}", { path: dialog.dir })}</p>}
        <input className="input" autoFocus value={dialog.value} placeholder={dialog.kind === "folder" ? t("文件夹名") : t("标题")}
          onChange={(e) => { setDialogError(null); useTreeUI.setState({ dialog: { ...dialog, value: e.target.value } }); }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
        {dialogError && <p className="error-text" role="alert" style={{ margin: "8px 0 0" }}>{dialogError}</p>}
        {dialog.kind === "rename" && typeof dialog.target !== "string" && dialog.target?.kind === "md" && <p className="page-sub" style={{ margin: "8px 0 0" }}>{t("其他笔记里指向它的 [[链接]] 会自动更新。")}</p>}
      </Modal>
    )}
    {ui.folderAgent && <FolderAgent folder={ui.folderAgent} onClose={() => useTreeUI.setState({ folderAgent: null })} />}
    {ui.icon && <NoteIconPicker target={ui.icon} onClose={() => useTreeUI.setState({ icon: null })} onError={fail} />}
    {ui.moving && <MoveToDialog target={ui.moving} notes={notes} onClose={() => useTreeUI.setState({ moving: null })}
      onMove={(dir) => { const m = ui.moving!; useTreeUI.setState({ moving: null }); void treeActions.move(m, dir); }} />}
    {ui.trash && <TrashModal onClose={() => useTreeUI.setState({ trash: false })} onOpen={(nid) => navigate(`/notes/${nid}`)} />}
    {ui.settings && <NoteSettingsModal onClose={() => useTreeUI.setState({ settings: false })} />}
    {ui.importing && createPortal(
      <div className="float-tip" role="status">
        <Loader2 size={13} className="spin" /> {ui.importing.count > 1 ? `${ui.importing.index + 1}/${ui.importing.count} · ` : ""}
        {ui.importing.pct < 1 ? t("正在上传「{name}」{pct}%", { name: ui.importing.name, pct: Math.round(ui.importing.pct * 100) }) : t("正在导入「{name}」…", { name: ui.importing.name })}
      </div>,
      document.body,
    )}
    {ui.notice && createPortal(<div role="status" className="float-tip doc-notice">
      <span>{t("已导入 {n} 个文件",{n:ui.notice.count})}</span>
      <button className="float-tip-action" onClick={treeActions.recent}>{t("查看结果")}</button>
      <button className="float-tip-action" onClick={()=>treeActions.importDocs()}>{t("继续导入")}</button>
    </div>, document.body)}
    {ui.organizer && <Suspense fallback={null}><DocumentOrganizer onClose={()=>useTreeUI.setState({organizer:false})}/></Suspense>}
    {ui.recent && <RecentDocuments onClose={()=>useTreeUI.setState({recent:false})} />}
    {ui.imported && <ImportResultModal r={ui.imported} onClose={() => useTreeUI.setState({ imported: null })} />}
    {ui.error && createPortal(<div className="float-tip error" role="alert" onClick={() => useTreeUI.setState({ error: null })}>{ui.error}</div>, document.body)}
    {confirm.node}
  </>;
}

function FolderAgent({ folder, onClose }: { folder: NoteMeta; onClose: () => void }) {
  const current = useNotes((s) => s.notes[folder.id]);
  useEscape(onClose);
  return createPortal(<div className="folder-agent-host" role="region" aria-label={t("文件夹助理")}>
    {!current || current.deleted ? <div className="folder-agent-scope"><p>{t("工作文件夹已不存在，请重新选择文件夹。")}</p><button className="btn" onClick={onClose}>{t("关闭")}</button></div> :
      <Suspense fallback={<div className="folder-agent-scope"><Loader2 className="spin" size={18} /><button className="btn ghost" onClick={onClose}>{t("关闭")}</button></div>}>
        <FolderAgentPanel key={current.id} subject={{ kind: "folder", id: current.id, path: current.path, title: baseName(current.path) }} selection="" onClose={onClose} />
      </Suspense>}
  </div>, document.body);
}

function RecentDocuments({onClose}:{onClose:()=>void}) {
  const notes=useNotes(s=>s.notes);
  const briefs=useBriefs();
  const [enabled,setEnabled]=useState(()=>autoArchive());
  const items=recent().filter(h=>notes[h.id]);
  return <Modal title={t("最近导入")} onClose={onClose} actions={<>
    <button className="btn ghost" onClick={onClose}>{t("关闭")}</button>
    <button className="btn primary" onClick={()=>{onClose();treeActions.importDocs();}}>{t("继续导入")}</button>
  </>}>
    <label><input type="checkbox" checked={enabled} onChange={e=>setEnabled(autoArchive(e.target.checked))}/> {t("自动生成摘要并归档新导入的 PDF 和演示文稿")}</label>
    <p className="muted">{t("仅匹配已有目录。无法确定时保留在「{dir}」，指定目录优先。", { dir: currentInbox() })}</p>
    {!items.length && <p>{t("此设备暂无导入记录")}</p>}
    {items.map(h=>{
      const n=notes[h.id], state=briefs[briefKey(n)];
      const dir=parentDir(n.path);
      const inboxFolder = currentInbox();
      const target=h.movedRev===n.rev ? inboxFolder : isInboxDir(dir) ? state?.data?.folder : undefined;
      return <div key={h.id} style={{paddingBlock:10,borderTop:"1px solid var(--hairline)",overflowWrap:"anywhere"}}>
        <button className="row-button" onClick={()=>{onClose();useSidebar.getState().setDrawer(false);navigate("/notes/"+n.id);}}>{baseName(n.path)}
          <div className="muted">{dir} {state?.busy?t("正在分析文档…"):state?.error}</div>
        </button>
        {target && <button className="btn ghost" onClick={()=>void archive(n,target).catch(fail)}>{isInboxDir(target)?t("撤销归档"):t("归档至「{dir}」",{dir:target})}</button>}
        <button className="btn ghost" onClick={()=>{onClose();treeActions.moveTo(n);}}>{t("移动到…")}</button>
      </div>;
    })}
  </Modal>;
}

function ImportResultModal({ r, onClose }: { r: NonNullable<TreeUI["imported"]>; onClose: () => void }) {
  const [organizing, setOrganizing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const notes = r.results.reduce((a, x) => a + x.notes.length, 0);
  const tables = r.results.reduce((a, x) => a + (x.tables?.length ?? 0), 0);
  const warnings = r.results.flatMap((x) => x.warnings ?? []);
  const organize = async () => {
    if (organizing) return;
    setOrganizing(true); setError(null);
    try {
      await useNotes.getState().refresh();
      const folder = await NotesAPI.mkdir(r.dir);
      useTreeUI.setState({ folderAgent: folder });
      useAgentRequest.getState().send({ noteId: folder.id, prompt: t("请先读取此文件夹中的导入记录，只整理清单中成功导入的资料。读取相关文档后提出分类和命名建议，保留原文、原始附件和表格；移动、改写、合并或删除前说明影响，与我讨论后再执行。") });
      onClose();
      revealFolder(folder.path);
    } catch (e) { setError(errorText(e)); }
    finally { setOrganizing(false); }
  };
  const files = r.results.reduce((a, x) => a + x.files.length, 0);
  const skipped = r.results.flatMap((x) => x.skipped);
  const open = () => {
    onClose();
    const first = r.results[0];
    if (!first) return;
    const note = first.document || Object.values(useNotes.getState().notes).find((x) => x.path === first.root);
    if (note) navigate(`/notes/${note.id}`);
    else revealFolder(first.root || r.dir);
  };
  return (
    <Modal title={t("导入文档")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("关闭")}</button>
      {r.results.length > 0 && <>
        <button className="btn ghost" disabled={organizing} onClick={open}>{t("打开")}</button>
        {r.results.every(x=>!x.document) && <button className="btn primary" disabled={organizing} onClick={() => void organize()}>{organizing ? t("正在整理…") : t("AI 整理")}</button>}
      </>}
    </>}>
      {r.results.length > 0 && <p style={{ marginTop: 0 }}>{t("导入了 {notes} 篇笔记、{tables} 张表格、{files} 个附件", { notes, tables, files })}{r.dir && !r.results.some(x=>x.document) ? t("，在「{dir}」里", { dir: r.dir }) : ""}。</p>}
      <p className="muted">{t("Markdown 保留原文，Word 转为笔记，Excel / CSV 按工作表转为表格，PDF、PPTX 和其他文件保留为附件。导入清单保存在知识库，可随时继续与 AI 整理分类、命名和内容。")}</p>
      {warnings.length > 0 && <details><summary>{t("转换说明（{n}）", { n: warnings.length })}</summary><ul className="import-list">{warnings.map((x, i) => <li key={i}>{x.name}：{x.reason}</li>)}</ul></details>}
      {r.results.filter((x) => x.report).map((x, i) => <button key={i} className="btn ghost" onClick={async () => {
        await useNotes.getState().refresh();
        const n = Object.values(useNotes.getState().notes).find((n) => n.path === x.report);
        if (n) { onClose(); navigate(`/notes/${n.id}`); }
      }}>{t("查看导入清单")} · {x.name}</button>)}
      {error && <div className="todo-err" role="alert">{error}</div>}
      {r.results.length > 1 && <ul className="import-list">{r.results.map((x) => <li key={x.name}>{x.name} → {x.root}</li>)}</ul>}
      {skipped.length > 0 && <>
        <p className="muted">{t("跳过了 {n} 个：", { n: skipped.length })}</p>
        <ul className="import-list">{skipped.slice(0, 20).map((x, i) => <li key={i}>{x.name}（{x.reason}）</li>)}{skipped.length > 20 && <li>…</li>}</ul>
      </>}
      {r.errors.map((e) => <div key={e.name} className="todo-err">{e.name}：{e.error}</div>)}
    </Modal>
  );
}

// MARK: 展开状态

const OPEN_KEY = "ardelva.notes.open";
const OPEN_EVENT = "ardelva:notes-open-dirs";
let revealTarget: string | null = null;
const temporary = new Map<string,Set<string>>();
const readOpen = () => {
  const key=accountKey(OPEN_KEY);
  if(temporary.has(key))return new Set(temporary.get(key));
  try { return new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]); } catch { return new Set<string>(); }
};
function saveOpen(value:Set<string>){
  const key=accountKey(OPEN_KEY);
  try { localStorage.setItem(key,JSON.stringify([...value]));temporary.delete(key); }
  catch { temporary.set(key,value); }
  window.dispatchEvent(new Event(OPEN_EVENT));
}

/// 展开 dir 和上面各层（返回是否有变化）
export function openDirs(dir: string): boolean {
  if (!dir) return false;
  const n = readOpen();
  const before = n.size;
  const parts = dir.split("/");
  parts.forEach((_, i) => n.add(parts.slice(0, i + 1).join("/").toLowerCase()));
  if (n.size === before) return false;
  saveOpen(n);
  return true;
}

/// 面包屑里点文件夹：展开侧栏的知识库和这个文件夹（连同上面各层），滚到它那里并闪一下；手机上打开侧栏
export function revealFolder(dir: string) {
  showPersonal("files");
  revealTarget = dir.toLowerCase();
  openDirs(dir);
  const sb = useSidebar.getState();
  sb.expand("notes");
  if (window.matchMedia("(max-width: 820px)").matches) sb.setTree(true);
  window.dispatchEvent(new Event(OPEN_EVENT));
}

function useOpenDirs(): [Set<string>, (p: string) => void] {
  const [s, set] = useState<Set<string>>(readOpen);
  useEffect(() => {
    const reload = () => set(readOpen());
    window.addEventListener(OPEN_EVENT, reload);
    return () => window.removeEventListener(OPEN_EVENT, reload);
  }, []);
  return [s, (p) => {
    const n = readOpen();
    if (n.has(p)) n.delete(p); else n.add(p);
    saveOpen(n);
  }];
}

export function onDropTo(e: DragEvent, dir: string, notes: NoteMeta[], move: (from: Target, toDir: string) => void) {
  const raw = e.dataTransfer.getData("application/x-note");
  if (!raw) return;
  e.preventDefault();
  e.stopPropagation();
  const n = notes.find((x) => x.id === raw);
  move(n && n.kind !== "dir" ? n : raw.startsWith("dir:") ? raw.slice(4) : (n?.path ?? raw), dir);
}

function matches(n: TreeNode, f: string): boolean {
  if (!f) return true;
  return n.name.toLowerCase().includes(f) || (!!n.note?.title && n.note.title.toLowerCase().includes(f)) || n.children.some((c) => matches(c, f));
}

// MARK: 树

/// 侧栏「知识库」下面的内容：筛选框、建议新建的页面、文件树
export function KnowledgeTree({ activeId, query="" }: { activeId?: string;query?:string }) {
  const notesMap = useNotes((s) => s.notes);
  const loaded = useNotes((s) => s.loaded);
  const loadError = useNotes((s) => s.error);
  const special = useSpecialFolders();
  const notes = useMemo(() => documentsOnly(Object.values(notesMap), special), [notesMap, special]);
  const tree = useMemo(() => buildTree(notes), [notes]);
  const filter = query.trim().toLowerCase();
  const [rootOver, setRootOver] = useState(false);
  useEffect(() => { if (!useSuggestions.getState().loaded) void useSuggestions.getState().refresh(); }, []);

  // Only an explicit breadcrumb reveal overrides a manually closed folder.
  const open = (n: NoteMeta | string) => {
    useSidebar.getState().setDrawer(false);
    navigate(`/notes/${typeof n === "string" ? n : n.id}`);
  };

  return (
    <div
      className={`side-tree${rootOver ? " drop-root" : ""}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("application/x-note")) return;
        e.preventDefault();
        setRootOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setRootOver(false);
      }}
      onDrop={(e) => {
        setRootOver(false);
        onDropTo(e, "", notes, treeActions.move);
      }}
    >
      {!loaded && !loadError && <div className="side-empty">{t("正在加载…")}</div>}
      {loadError && <div className="side-empty">{loadError}</div>}
      {loaded && !filter && notes.length === 0 && <div className="side-empty">{t("笔记库还是空的。")}</div>}
      {!filter && <NewPageSuggestions onOpen={open} />}
      <TreeView node={tree} depth={0} activeId={activeId} filter={filter} notes={notes} onOpen={open} />
      {rootOver && <div className="tree-root-drop">{t("松开以移动到根目录")}</div>}
      {filter && <LibraryMatches query={filter} noNotes={loaded && !loadError && !tree.children.some(c => matches(c, filter))} />}
    </div>
  );
}

export function HomeTree({ notes,compact=false }: { notes: NoteMeta[];compact?:boolean }) {
  const [folder,go]=useState("");
  const {compare,header}=useDirectoryOrder();
  const tree = useMemo(() => buildTree(notes.filter(n=>!n.deleted)), [notes]);
  let current=tree;
  for (const part of folder.split("/").filter(Boolean)) {
    const next=current.children.find(c=>c.dir && c.name===part);
    if (!next) break;
    current=next;
  }
  const order = useCallback((a: TreeNode, b: TreeNode) => compare(
    { name: a.name, dir: a.dir, mtime: a.note?.mtime ?? 0, size: a.note?.size ?? 0 },
    { name: b.name, dir: b.dir, mtime: b.note?.mtime ?? 0, size: b.note?.size ?? 0 },
  ), [compare]);
  useEffect(() => { if (!useSuggestions.getState().loaded) void useSuggestions.getState().refresh(); }, []);
  const open = useCallback((n: NoteMeta | string) => navigate(`/notes/${typeof n === "string" ? n : n.id}`), []);
  return (
    <div className="home-tree file-directory" onDragOver={(e) => e.preventDefault()} onDrop={(e) => onDropTo(e, current.path, notes, treeActions.move)}>
      {!current.path && <NewPageSuggestions onOpen={open} />}
      <DirectoryBack path={current.path} go={go}/>
      {header()}
      <TreeView key={current.path} enter={go} order={order} node={current} depth={0} groupLooseFiles={compact&&!current.path} filter="" notes={notes} onOpen={open} />
    </div>
  );
}

function FileDetails({node}:{node:TreeNode}){
  if(node.dir && !node.note?.mtime) return null;
  return <><span className="file-date">{node.note?.mtime?formatTime(node.note.mtime):"—"}</span>
    <span className="file-size">{node.dir || !node.note?null:formatSize(node.note.size)}</span></>;
}

export function UnfiledTree({notes,activeId}:{notes:NoteMeta[];activeId?:string}){
  const node=useMemo(()=>buildTree(notes),[notes]);
  const open=useCallback((n:NoteMeta)=>{
    useSidebar.getState().setDrawer(false);
    navigate("/notes/"+n.id);
  },[]);
  return <TreeView node={node} notes={notes} activeId={activeId} depth={0} filter="" onOpen={open}/>;
}

type TreeProps = { order?:(a:TreeNode,b:TreeNode)=>number; enter?:(folder:string)=>void; groupLooseFiles?:boolean; node: TreeNode; depth: number; activeId?: string; filter: string; notes: NoteMeta[]; onOpen: (n: NoteMeta) => void };

function TreeView(p: TreeProps) {
  const [openDirs, toggle] = useOpenDirs();
  return <TreeLevel {...p} openDirs={openDirs} toggle={toggle} />;
}

type TreeLevelProps = TreeProps & { openDirs: Set<string>; toggle: (p: string) => void };

function TreeLevel(p: TreeLevelProps) {
  const [page, setPage] = useState({ filter: "", limit: TREE_PAGE });
  const limit = p.filter === page.filter ? page.limit : TREE_PAGE;
  const children = useMemo(()=>{
    const items = p.filter ? p.node.children.filter(c => matches(c, p.filter))
      : p.depth===0 && p.groupLooseFiles ? p.node.children.filter(c=>c.dir || isReadme(c.name)) : p.node.children;
    return p.order ? items.slice().sort(p.order) : items;
  },[p.node,p.depth,p.filter,p.groupLooseFiles,p.order]);
  // 只渲染前几批，但筛选仍查全量。深链接和面包屑定位的目标即使在后面也要挂载。
  const active = useNotes(s => p.activeId ? s.notes[p.activeId]?.path.toLowerCase() : undefined);
  const visible = children.slice(0, limit);
  if (children.length > limit && (active || revealTarget)) {
    for (let i = limit; i < children.length; i++) {
      const node = children[i], path = node.path.toLowerCase();
      if (path === active || (node.dir && (path === revealTarget || active?.startsWith(path + "/") || revealTarget?.startsWith(path + "/")))) visible.push(node);
    }
  }
  return <>
    {visible.map(c => <TreeRow key={c.path} {...p} node={c} />)}
    {visible.length < children.length && <button className="more-rows" onClick={() => setPage({ filter: p.filter, limit: limit + TREE_PAGE })}>
      {t("显示更多（剩余 {n} 项）", { n: children.length - visible.length })}
    </button>}
  </>;
}

const TreeRow = memo(function TreeRow(p: TreeLevelProps) {
  const { node, depth } = p;
  // 这一页上有待确认的页面修改建议：名字后面一个小圆点
  const suggested = useSuggestions((s) => (node.note ? s.counts[node.note.id] ?? 0 : 0));
  const [over, setOver] = useState(false);
  const [menu, setMenu] = useState(false);
  const isOpen = !!p.filter || p.openDirs.has(node.path.toLowerCase());
  const pad = { paddingLeft: 6 + depth * 14 };
  const rowRef = useRef<HTMLDivElement>(null);
  const reveal = node.dir && revealTarget === node.path.toLowerCase();
  useEffect(() => {
    const el = rowRef.current;
    if (!reveal || !el) return;
    revealTarget = null;
    el.scrollIntoView({ block: "center" });
    el.classList.add("flash");
    const timer = setTimeout(() => el.classList.remove("flash"), 1600);
    return () => clearTimeout(timer);
  }, [reveal]);
  const active = !node.dir && node.note!.id === p.activeId;
  // 打开的笔记滚到看得见的地方
  useEffect(() => { if (active) rowRef.current?.scrollIntoView({ block: "nearest" }); }, [active]);
  const hold = useRef<{timer: number; x: number; y: number} | null>(null);
  const held = useRef(false);
  function cancelHold() {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  }
  useEffect(() => cancelHold, []);
  const rowEvents = {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      cancelHold();
      held.current = false;
      if (e.pointerType === "mouse" || !e.isPrimary || !e.currentTarget.closest(".notes-home, .sidebar") ||
          (e.target as Element).closest(".row-menu")) return;
      hold.current = { x: e.clientX, y: e.clientY, timer: window.setTimeout(() => {
        held.current = true;
        setMenu(true);
      }, 500) };
    },
    onPointerMove: (e: React.PointerEvent) => {
      const start = hold.current;
      if (start && Math.hypot(start.x - e.clientX, start.y - e.clientY) > 10) cancelHold();
    },
    onPointerUp: cancelHold,
    onPointerCancel: cancelHold,
    onClickCapture: (e: React.MouseEvent) => {
      if (held.current && e.detail && !(e.target as Element).closest(".row-menu")) {
        held.current = false;
        e.stopPropagation();
        e.preventDefault();
      }
    },
  };
  // 键盘焦点和读屏放在名字上，不放整行：行里还有「更多」菜单按钮，按钮里不能再套按钮。
  // 名字上按 Enter 等于点这一行（点击冒泡到行上）。
  const nameProps = {
    tabIndex: 0, role: "button", "aria-label": node.name,
    onKeyDown: (e: React.KeyboardEvent<HTMLSpanElement>) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.currentTarget.click();
      } else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        e.preventDefault();
        setMenu(true);
      }
    },
  };
  if (node.dir) {
    const icons = <>
      <ChevronRight size={13} className="chev" />
      {node.note?.icon
        ? <NoteIcon icon={node.note.icon} className="folder-ico custom" />
        : isOpen ? <FolderOpen size={15} className="folder-ico" /> : <Folder size={15} className="folder-ico" />}
    </>;
    return (
      <div>
        <div ref={rowRef} data-tree-key={"dir/"+node.path.toLowerCase()} {...rowEvents} className={`tree-row dir ${isOpen ? "open" : ""} ${over ? "drop" : ""}`} style={pad} draggable
          onDragStart={(e) => e.dataTransfer.setData("application/x-note", `dir:${node.path}`)}
          onDragOver={(e) => { if (!e.dataTransfer.types.includes("application/x-note")) return; e.preventDefault(); e.stopPropagation(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(e) => { setOver(false); onDropTo(e, node.path, p.notes, treeActions.move); }}
          onContextMenu={(e) => { e.preventDefault(); setMenu(true); }}
          onClick={() => p.enter ? p.enter(node.path) : p.toggle(node.path.toLowerCase())}>
          {p.enter ? (
            <button type="button" className="folder-toggle" aria-expanded={isOpen}
              aria-label={`${isOpen ? t("收起") : t("展开")} ${node.name}`}
              onClick={e=>{ e.stopPropagation(); p.toggle(node.path.toLowerCase()); }}>
              {icons}
            </button>
          ) : icons}
          <span className="name" {...nameProps} aria-expanded={p.enter?undefined:isOpen}>{node.name}</span>
          {p.enter && <FileDetails node={node}/>}
          <RowMenu open={menu} setOpen={setMenu} items={[
            { label: t("新建笔记"), icon: FilePlus, run: () => treeActions.newPage(node.path) },
            { label: t("新建子文件夹"), icon: FolderPlus, run: () => treeActions.newFolder(node.path) },
            { label: t("导入文档…"), icon: FileUp, run: () => treeActions.importDocs(node.path) },
            { label: t("用 AI 整理"), icon: Sparkles, run: () => void treeActions.organizeFolder(node.path) },
            { label: t("重命名"), icon: Pencil, run: () => treeActions.rename(node.path) },
            { label: t("图标…"), icon: Smile, run: () => treeActions.setFolderIcon(node.path, node.note?.icon) },
            { label: t("移动到…"), icon: FolderInput, run: () => treeActions.moveTo(node.path) },
            { label: t("删除"), icon: Trash2, run: () => treeActions.remove(node.path), danger: true },
          ]} />
        </div>
        {isOpen && (
          // 左边一条细线把这个文件夹里的内容连起来，一眼看出哪些在里面
          <div className="tree-children" style={{ ["--guide" as string]: `${12 + depth * 14}px` }}>
            <TreeLevel {...p} node={node} depth={depth + 1} />
          </div>
        )}
      </div>
    );
  }
  const n = node.note!;
  // 不用 hook（上面文件夹那支提前返回了）：右键打开菜单时这一行会重画，读到的是当时的置顶
  const pinned = usePins.getState().isPinned({ kind: "note", id: n.id });
  const Icon = n.kind === "md" ? FileText : /\.(png|jpe?g|gif|webp|svg|heic)$/i.test(n.path) ? ImageIcon : Paperclip;
  return (
    <div ref={rowRef} data-tree-key={n.id} {...rowEvents} title={n.path} className={`tree-row ${active ? "active" : ""}`} style={pad} draggable
      onDragStart={(e) => e.dataTransfer.setData("application/x-note", n.id)}
      onContextMenu={(e) => { e.preventDefault(); setMenu(true); }}
      onClick={() => p.onOpen(n)}>
      <span className="chev-space" />
      {n.kind === "md" ? <NoteIcon icon={n.icon} /> : <Icon size={15} />}
      <span className="name" {...nameProps} aria-current={active?"page":undefined}>{n.kind === "md" ? baseName(n.path) : node.name}</span>
      {p.enter && <FileDetails node={node}/>}
      {suggested > 0 && <span className="suggest-dot" title={t("{n} 条记忆建议等待确认", { n: suggested })} aria-label={t("{n} 条记忆建议等待确认", { n: suggested })} />}
      <RowMenu open={menu} setOpen={setMenu} items={[
        ...(n.kind === "md" ? [
          { label: t("在新窗口中打开"), icon: ExternalLink, run: () => { window.open("/notes/" + encodeURIComponent(n.id), "_blank", "noopener"); } },
          pinMenuItem({ kind: "note", id: n.id }, pinned),
        ] : []),
        { label: t("重命名"), icon: Pencil, run: () => treeActions.rename(n) },
        ...(n.kind === "md" ? [{ label: t("图标…"), icon: Smile, run: () => treeActions.setIcon(n) }] : []),
        { label: t("移动到…"), icon: FolderInput, run: () => treeActions.moveTo(n) },
        { label: n.kind === "md" ? t("删除") : t("删除附件"), icon: Trash2, run: () => treeActions.remove(n), danger: true },
      ]} />
    </div>
  );
});

/// 记忆建议新建的页面（关于人、组织、项目的事实，知识库里还没有对应的页面）：放在文件树最上面，新建或忽略
function NewPageSuggestions({ onOpen }: { onOpen: (noteId: string) => void }) {
  const list = useSuggestions((s) => s.newPages);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  if (!list.length) return null;
  const run = async (id: string, f: () => Promise<unknown>) => {
    setBusy(id);
    try { await f(); } catch (e) { fail(e); }
    setBusy(null);
    void useSuggestions.getState().refresh();
  };
  return (
    <div className="suggest-new">
      <button className="suggest-new-head" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{t("建议新建页面（{n}）", { n: list.length })}</span>
      </button>
      {open && list.map((p) => {
        const s = p.page!;
        return (
          <div key={p.id} className="suggest-new-card">
            <div className="suggest-new-title">
              <FilePlus size={14} />
              <b>{s.newPage?.title ?? s.page}</b>
              {s.newPage?.type && <span className="chip">{s.newPage.type}</span>}
            </div>
            <div className="suggest-new-text">{s.text}</div>
            {s.from && <div className="suggest-new-meta">{t("来自对话「{title}」", { title: s.from })}</div>}
            <div className="suggest-new-actions">
              <button className="btn sm primary" disabled={busy === p.id} onClick={() => run(p.id, async () => {
                await SuggestionsAPI.approve(p.id);
                await useNotes.getState().refresh();
                const title = (s.newPage?.title ?? s.page).toLowerCase();
                const hit = Object.values(useNotes.getState().notes).find((n) => n.kind === "md" && baseName(n.path).toLowerCase() === title);
                if (hit) onOpen(hit.id);
              })}>{t("新建")}</button>
              <button className="btn sm ghost" disabled={busy === p.id} onClick={() => run(p.id, () => SuggestionsAPI.reject(p.id))}>{t("忽略")}</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function RowMenu({ items, label, icon, ...ctl }: {
  items: { label: string; icon: typeof Pencil; run: () => void; danger?: boolean; disabled?: boolean; busy?: boolean; group?:string }[];
  open?: boolean; setOpen?: (v: boolean) => void; label?: string; icon?: typeof Pencil;
}) {
  const [own, setOwn] = useState(false);
  // 文件树的一行右键时由外面打开
  const open = ctl.open ?? own, setOpen = ctl.setOpen ?? setOwn;
  const ref = useRef<HTMLDivElement>(null);
  useEscape(() => {
    setOpen(false);
    // 长按打开的菜单关掉后焦点回到这一行（键盘焦点在行的名字上）
    const row = ref.current?.closest<HTMLElement>(".notes-home .tree-row")?.querySelector<HTMLElement>(":scope > .name");
    (row ?? ref.current?.querySelector("button"))?.focus({ preventScroll: true });
  }, open);
  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLButtonElement>(".pop-menu button:enabled")?.focus({ preventScroll: true });
    const close = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const away = (e: FocusEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("pointerdown", close);
    window.addEventListener("focusin", away);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("focusin", away);
    };
  }, [open]);
  // 下面放不下（文件树最后几行、窗口底部）就向上弹，并把高度限制在看得见的范围里（#162）
  const [place, setPlace] = useState<{ up: boolean; max?: number }>({ up: false });
  useLayoutEffect(() => {
    const box = ref.current, menu = box?.querySelector<HTMLElement>(".pop-menu");
    if (!open || !box || !menu) { setPlace({ up: false }); return; }
    const at = box.getBoundingClientRect();
    let top = 0, bottom = window.innerHeight;
    for (let p = box.parentElement; p; p = p.parentElement) {
      if (!/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) continue;
      const r = p.getBoundingClientRect();
      top = Math.max(top, r.top); bottom = Math.min(bottom, r.bottom);
    }
    const below = bottom - at.bottom - 8, above = at.top - top - 8, need = menu.offsetHeight;
    if (need <= below) setPlace({ up: false });
    // 居中滚动后上下空间可能相差不到一个像素，舍入误差不应让菜单改为向上弹。
    else if (above > below + 1) setPlace({ up: true, max: need > above ? above : undefined });
    else setPlace({ up: false, max: below });
  }, [open, items.length]);
  const Icon = icon ?? MoreHorizontal;
  return (
    <div className="row-menu" ref={ref} onClick={(e) => e.stopPropagation()}>
      <button className="icon-btn sm" aria-expanded={open} onClick={() => setOpen(!open)} aria-label={label ?? t("更多")} title={label}><Icon size={14} /></button>
      {open && (
        <div className={`pop-menu ${place.up ? "up" : ""}`} style={place.max ? { maxHeight: Math.max(place.max, 120) } : undefined}>
          {items.map((it,i) => (
            <Fragment key={it.label}>{i>0&&it.group!==items[i-1].group&&<hr/>}<button className={it.danger ? "danger" : ""} disabled={it.disabled} onClick={() => { setOpen(false); it.run(); }}><it.icon size={14} className={it.busy ? "spin" : undefined} />{it.label}</button></Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
