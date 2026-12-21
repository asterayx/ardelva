import { accountKey } from "../../lib/account";
import {useLibraryFolder} from "../../lib/libraryNavigation";
// 模板、日记、标签浏览、笔记设置。
import { lang, t } from "../../lib/i18n";
import { FOLDER_NAMES, existsIn, localName } from "../../../src/notes/lang";
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Hash } from "lucide-react";
import { API, auth } from "../../lib/api";
import { NotesAPI, baseName, useNotes, type NoteMeta } from "../../lib/notes";
import { Modal, errorText } from "../common";
import {
  DEFAULT_DAILY_FORMAT,
  dailyPath, formatDate, insertTemplate, noteSettings, nowParts, renderTemplate, type NoteSettings,
} from "../../../src/notes/template";

export const localTZ = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
export const today = () => nowParts(localTZ());

// MARK: 设置

let cached: NoteSettings | null = null;
let loading: Promise<void> | undefined;
const listeners = new Set<(s: NoteSettings) => void>();

function demoSettings(): Record<string, string | number | boolean> {
  try { return {language: lang, ...JSON.parse(localStorage.getItem(accountKey("demo.noteSettings")) ?? "{}")}; }
  catch { return {language: lang}; }
}

export async function populateTemplates(restore=false){
  if(!auth.localLibrary)return NotesAPI.seedTemplates(undefined,restore);
  await loading;
  const s=cached??noteSettings(auth.demoReader ? demoSettings() : (await API.config()).config.settings);
  return NotesAPI.seedTemplates({notesTemplateFolder:s.templateFolder,language:s.lang,notesDailyTemplate:s.dailyTemplate},restore);
}

/// 笔记设置（存在用户配置里，各设备同步）
export function useNoteSettings(): [NoteSettings, (patch: Partial<NoteSettings>) => Promise<void>] {
  const [s, setS] = useState<NoteSettings>(cached ?? noteSettings({ language: lang }));
  useEffect(() => {
    listeners.add(setS);
    if (auth.demoReader && auth.localLibrary && !cached) cached = noteSettings(demoSettings());
    if (cached) setS(cached);
    else loading ??= API.config().then(c => {
      if (cached) return; // 请求期间用户已保存新配置
      cached = noteSettings(c.config.settings);
      listeners.forEach(f => f(cached!));
    }).catch(() => undefined).finally(() => { loading = undefined; });
    return () => { listeners.delete(setS); };
  }, []);
  const save = async (patch: Partial<NoteSettings>) => {
    const p: Record<string, string | number | boolean> = {};
    if (patch.templateFolder !== undefined) p.notesTemplateFolder = patch.templateFolder;
    if (patch.dailyFolder !== undefined) p.notesDailyFolder = patch.dailyFolder;
    if (patch.dailyFormat !== undefined) p.notesDailyFormat = patch.dailyFormat;
    if (patch.dailyTemplate !== undefined) p.notesDailyTemplate = patch.dailyTemplate;
    if (patch.meetingFolder !== undefined) p.notesMeetingFolder = patch.meetingFolder;
    if (patch.audioRetention !== undefined) p.meetingAudioRetention = patch.audioRetention;
    if (patch.trashDays !== undefined) p.notesTrashDays = patch.trashDays;
    if (patch.liveCaptions !== undefined) p.meetingLiveCaptions = patch.liveCaptions;
    if (patch.meetingCitations !== undefined) p.meetingCitations = patch.meetingCitations;
    if (auth.demoReader && auth.localLibrary) {
      const settings = {...demoSettings(), ...p};
      localStorage.setItem(accountKey("demo.noteSettings"), JSON.stringify(settings));
      cached = noteSettings(settings);
      listeners.forEach(f => f(cached!));
      return;
    }
    const r = await API.configOps([{ op: "settings", patch: p }]);
    cached = noteSettings(r.config.settings);
    listeners.forEach((f) => f(cached!));
  };
  return [s, save];
}

export function templatesIn(notes: NoteMeta[], s: NoteSettings): NoteMeta[] {
  const prefix = s.templateFolder.toLowerCase() + "/";
  return notes.filter((n) => n.kind === "md" && n.path.toLowerCase().startsWith(prefix)).sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
}

/// 新建笔记时用模板：替换变量，返回内容和光标位置
export async function renderFromTemplate(tpl: NoteMeta, title: string): Promise<{ text: string; cursor: number | null }> {
  const r = await NotesAPI.read(tpl.id);
  return renderTemplate(r.content ?? "", { title, date: today() });
}

/// 在已有笔记的 at 处插入模板
export async function insertFromTemplate(tpl: NoteMeta, current: string, at: number, title: string) {
  return insertTemplate(current, at, await renderFromTemplate(tpl, title));
}

/// 新建后光标放到模板里 {{cursor}} 的位置
const pendingCursor = new Map<string, number>();
export const setPendingCursor = (id: string, pos: number) => pendingCursor.set(id, pos);
/// 打开后跳到第几行（从 0 开始；待办列表里点一条时用）
const pendingLine = new Map<string, number>();
export const setPendingLine = (id: string, line: number) => pendingLine.set(id, line);
export function takePendingLine(id: string): number | undefined {
  const v = pendingLine.get(id);
  pendingLine.delete(id);
  return v;
}
/// 打开后跳到哪一节（#标题 或 #^块ID；记忆页的来源链接用）
const pendingSub = new Map<string, string>();
export const setPendingSub = (id: string, sub: string) => pendingSub.set(id, sub);
export function takePendingSub(id: string): string | undefined {
  const v = pendingSub.get(id);
  pendingSub.delete(id);
  return v;
}
/// 点「灵感」新建的笔记：第一次离开时还是空的就删掉，不留一堆只有时间的空笔记
/// 改了名字就算用户要留着这篇
const discardIfEmpty = new Map<string, string>();
export const setDiscardIfEmpty = (id: string, path: string) => discardIfEmpty.set(id, path);
export function takeDiscardIfEmpty(id: string, path: string): boolean {
  const created = discardIfEmpty.get(id);
  discardIfEmpty.delete(id);
  return created === path;
}
export function takePendingCursor(id: string): number | undefined {
  const v = pendingCursor.get(id);
  pendingCursor.delete(id);
  return v;
}

/// 今天日记的路径
export const todayPath = (s: NoteSettings) => dailyPath(s, today());

// MARK: 选模板

export function TemplatePicker({ notes, settings, onPick, onClose, title = t("插入模板") }: {
  notes: NoteMeta[]; settings: NoteSettings; onPick: (t: NoteMeta) => void; onClose: () => void; title?: string;
}) {
  const list = templatesIn(notes, settings);
  return (
    <Modal title={title} onClose={onClose}>
      {list.length === 0 ? (
        <p className="muted">{t("「{folder}」文件夹里还没有模板。在那里新建笔记就是模板，可以用 {vars} 等变量。", { folder: settings.templateFolder, vars: t("{{title}}、{{date}}、{{time}}、{{cursor}}") })}</p>
      ) : (
        <div className="template-list">
          {list.map((t) => (
            <button key={t.id} className="template-item" onClick={() => onPick(t)}>
              <FileText size={15} /><span>{t.path.slice(settings.templateFolder.length + 1).replace(/\.md$/i, "")}</span>
            </button>
          ))}
        </div>
      )}
    </Modal>
  );
}

// MARK: 设置窗口

export function NoteSettingsModal({ onClose }: { onClose: () => void }) {
  const [s, save] = useNoteSettings();
  const [form, setForm] = useState(s);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setForm(s), [s]);
  const preview = (() => { try { return dailyPath(form, today()); } catch { return ""; } })();
  return (
    <Modal title={t("笔记设置")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" onClick={() => save(form).then(onClose).catch((e) => setError(errorText(e)))}>{t("保存")}</button>
    </>}>
      {error && <p className="error-text">{error}</p>}
      <div className="form-grid">
        <label>{t("模板文件夹")}<input className="input" value={form.templateFolder} placeholder={FOLDER_NAMES[form.lang ?? lang].templates} onChange={(e) => setForm({ ...form, templateFolder: e.target.value })} /></label>
        <label>{t("日记文件夹")}<input className="input" value={form.dailyFolder} placeholder={t("{folder}（留空放在最外层）", { folder: FOLDER_NAMES[form.lang ?? lang].daily })} onChange={(e) => setForm({ ...form, dailyFolder: e.target.value })} /></label>
        <label>{t("日记文件名格式")}<input className="input" value={form.dailyFormat} placeholder={DEFAULT_DAILY_FORMAT} onChange={(e) => setForm({ ...form, dailyFormat: e.target.value })} /></label>
        <label>{t("日记用的模板")}<input className="input" value={form.dailyTemplate} placeholder={FOLDER_NAMES[form.lang ?? lang].dailyTemplate} onChange={(e) => setForm({ ...form, dailyTemplate: e.target.value })} /></label>
        <label>{t("会议笔记文件夹")}<input className="input" value={form.meetingFolder} placeholder={FOLDER_NAMES[form.lang ?? lang].meetings} onChange={(e) => setForm({ ...form, meetingFolder: e.target.value })} /></label>
        <label>{t("会议录音保留")}
          <select className="input" value={form.audioRetention} onChange={(e) => setForm({ ...form, audioRetention: Number(e.target.value) })}>
            <option value={0}>{t("转写完就删")}</option>
            <option value={7}>{t("保留 {n} 天", { n: 7 })}</option>
            <option value={30}>{t("保留 {n} 天", { n: 30 })}</option>
            <option value={-1}>{t("永久保留")}</option>
          </select>
        </label>
        <label className="cal-check"><input type="checkbox" checked={form.liveCaptions} onChange={(e) => setForm({ ...form, liveCaptions: e.target.checked })} />{t("会议录音时显示实时字幕")}</label>
        <label className="cal-check"><input type="checkbox" checked={form.meetingCitations} onChange={(e) => setForm({ ...form, meetingCitations: e.target.checked })} />{t("整理笔记时在纪要里标出转写稿的时间和链接")}</label>
        <label>{t("回收站保留")}
          <select className="input" value={form.trashDays} onChange={(e) => setForm({ ...form, trashDays: Number(e.target.value) })}>
            <option value={7}>{t("{n} 天", { n: 7 })}</option>
            <option value={30}>{t("{n} 天", { n: 30 })}</option>
            <option value={90}>{t("{n} 天", { n: 90 })}</option>
            <option value={-1}>{t("一直保留，直到清空")}</option>
          </select>
        </label>
      </div>
      <p className="page-sub">{t("会议的转写稿放在「{path}」里。录音只用来转写，保留期过后自动删除；转写稿和笔记不受影响。", { path: `${form.meetingFolder || FOLDER_NAMES[form.lang ?? lang].meetings}/${localName("transcripts", form.lang ?? lang, existsIn(Object.values(useNotes.getState().notes).filter((n) => !n.deleted).map((n) => n.path)), form.meetingFolder || FOLDER_NAMES[form.lang ?? lang].meetings)}` })}</p>
      <p className="page-sub">{t("实时字幕边录边显示说的话（还在说的是灰字），只是方便看，转写稿照旧以逐段识别为准；会多占用识别服务。每个会议可以在录音条上单独打开或关闭。")}</p>
      <p className="page-sub">{t("今天的日记：{path}", { path: preview })}</p>
      <p className="page-sub">{t("格式里可以用 YYYY（年）MM / M（月）DD / D（日）dddd（星期六）ddd（周六）WW（周数），方括号里的原样保留，例如 {example} 写成 {format}。用斜杠可以按年、月分文件夹。", { example: formatDate(t("YYYY/[第]WW[周]"), today()), format: t("YYYY/[第]WW[周]") })}</p>
    </Modal>
  );
}

// MARK: 标签

interface TagNode { name: string; full: string; count: number; children: TagNode[] }

/// 标签树：「项目/甲」放在「项目」下面；count 包含下级
export function tagTree(notes: NoteMeta[]): TagNode[] {
  const root: TagNode = { name: "", full: "", count: 0, children: [] };
  for (const n of notes) {
    if (n.kind !== "md" || n.deleted) continue;
    const seen = new Set<string>();
    for (const t of n.tags ?? []) {
      let node = root;
      const parts = t.split("/").filter(Boolean);
      parts.forEach((p, i) => {
        const full = parts.slice(0, i + 1).join("/");
        let c = node.children.find((x) => x.full.toLowerCase() === full.toLowerCase());
        if (!c) { c = { name: p, full, count: 0, children: [] }; node.children.push(c); }
        if (!seen.has(c.full.toLowerCase())) { c.count++; seen.add(c.full.toLowerCase()); }
        node = c;
      });
    }
  }
  const sort = (l: TagNode[]) => { l.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN")); l.forEach((x) => sort(x.children)); };
  sort(root.children);
  return root.children;
}

/// 带这个标签（或它的下级标签）的笔记
export function notesWithTag(notes: NoteMeta[], tag: string): NoteMeta[] {
  const t = tag.replace(/^#/, "").toLowerCase();
  return notes.filter((n) => n.kind === "md" && !n.deleted && (n.tags ?? []).some((x) => x.toLowerCase() === t || x.toLowerCase().startsWith(t + "/")))
    .sort((a, b) => b.mtime - a.mtime);
}

export function TagsPanel({ notes, active, onTag, onOpen, activeId, hideEmpty }: {
  hideEmpty?:boolean;
  notes: NoteMeta[]; active: string | null; onTag: (t: string | null) => void; onOpen: (n: NoteMeta) => void; activeId?: string;
}) {
  const tree = useMemo(() => tagTree(notes), [notes]);
  if (active) {
    const list = notesWithTag(notes, active);
    return (
      <div className="tag-view">
        <div className="tag-crumb">
          <button className="btn ghost sm" onClick={() => onTag(null)}>{t("全部标签")}</button>
          <span>#{active}</span><small>{t("{n} 篇", { n: list.length })}</small>
        </div>
        {list.map((n) => (
          <button key={n.id} className={`notes-hit ${n.id === activeId ? "active" : ""}`} onClick={() => onOpen(n)}>
            <b>{n.title || baseName(n.path)}</b>
            <small>{n.path}</small>
            <span>{(n.tags ?? []).map((t) => `#${t}`).join(" ")}</span>
          </button>
        ))}
      </div>
    );
  }
  if (!tree.length) return hideEmpty?null:<div className="empty">{t("还没有标签。在笔记里写 #标签，或在属性里加 tags，就会出现在这里；用「项目/甲」这样的写法可以分层。")}</div>;
  return <div className="tag-tree">{tree.map((t) => <TagRow key={t.full} node={t} depth={0} onTag={onTag} />)}</div>;
}

function TagRow({ node, depth, onTag }: { node: TagNode; depth: number; onTag: (t: string) => void }) {
  const [open, setOpen] = useLibraryFolder("personal/tag/"+node.full);
  return (
    <div>
      <div className="tree-row" style={{ paddingLeft: 8 + depth * 14 }} onClick={() => onTag(node.full)}>
        {node.children.length ? (
          <span className="chev" onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
        ) : <span className="chev-space" />}
        <Hash size={14} />
        <span className="name">{node.name}</span>
        <span className="tag-count">{node.count}</span>
      </div>
      {open && node.children.map((c) => <TagRow key={c.full} node={c} depth={depth + 1} onTag={onTag} />)}
    </div>
  );
}
