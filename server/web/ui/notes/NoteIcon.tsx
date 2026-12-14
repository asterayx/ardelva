// 笔记图标：显示（文件树、最近打开）和选择面板。图标存在笔记 frontmatter 的 icon 属性里（src/notes/icons.ts）。
import { useState } from "react";
import type { EditorView } from "@codemirror/view";
import {
  Bell, Book, Bookmark, Briefcase, Building2, Calendar, Camera, ChartBar, CircleCheck, CircleDollarSign, Cloud, Code, Coffee,
  FileText, Flag, Flame, Gift, Globe, GraduationCap, Heart, House, Leaf, Lightbulb, Lock, Mail, MapPin, Megaphone, Moon,
  Music, Palette, Pencil, Phone, Plane, Puzzle, Send, Shield, ShoppingCart, Sparkles, Star, Sun, Tag, Target, Trophy, Users,
  Wrench, Zap, type LucideIcon,
} from "lucide-react";
import { NOTE_EMOJIS, NOTE_ICON_NAMES, parseNoteIcon, withNoteIcon, type NoteIconName } from "../../../src/notes/icons";
import { t } from "../../lib/i18n";
import { NotesAPI, baseName, type NoteMeta } from "../../lib/notes";
import { Modal } from "../common";

const LUCIDE: Record<NoteIconName, LucideIcon> = {
  star: Star, flag: Flag, bookmark: Bookmark, heart: Heart, lightbulb: Lightbulb, target: Target, sparkles: Sparkles, trophy: Trophy,
  briefcase: Briefcase, book: Book, pencil: Pencil, calendar: Calendar, users: Users, building: Building2, mail: Mail, phone: Phone,
  code: Code, chart: ChartBar, globe: Globe, lock: Lock, shield: Shield, bell: Bell, megaphone: Megaphone, check: CircleCheck,
  flame: Flame, zap: Zap, coffee: Coffee, music: Music, camera: Camera, home: House, pin: MapPin, gift: Gift,
  school: GraduationCap, send: Send, tag: Tag, cart: ShoppingCart, money: CircleDollarSign, leaf: Leaf, puzzle: Puzzle, plane: Plane,
  palette: Palette, wrench: Wrench, cloud: Cloud, sun: Sun, moon: Moon,
};

/// 笔记名前面的图标：设了 icon 就显示它，否则显示 fallback（默认文档图标）
export function NoteIcon({ icon, size = 15, fallback = FileText, className }: { icon?: string | null; size?: number; fallback?: LucideIcon; className?: string }) {
  const ic = parseNoteIcon(icon);
  if (ic?.kind === "emoji") return <span className={`note-emoji ${className ?? ""}`} style={{ fontSize: size - 1, width: size, height: size }} aria-hidden>{ic.text}</span>;
  const C = ic ? LUCIDE[ic.name] : fallback;
  return <C size={size} className={`${ic ? "note-icon-set" : ""} ${className ?? ""}`} aria-hidden />;
}

// 打开着的笔记的编辑器：改这篇的图标时直接改编辑器里的内容（和正在输入的内容一起保存，不会冲突）
let openEditor: { id: string; view: () => EditorView | null } | null = null;
export function registerIconEditor(e: { id: string; view: () => EditorView | null } | null) { openEditor = e; }

/// 设置 / 去掉一篇笔记的图标
export async function setNoteIcon(n: NoteMeta, icon: string | null) {
  const view = openEditor?.id === n.id ? openEditor.view() : null;
  if (view) {
    const doc = view.state.doc.toString();
    const next = withNoteIcon(doc, icon);
    if (next === doc) return;
    // 只换掉开头变了的那一段
    let a = 0;
    while (a < doc.length && a < next.length && doc[a] === next[a]) a++;
    let b = 0;
    while (b < doc.length - a && b < next.length - a && doc[doc.length - 1 - b] === next[next.length - 1 - b]) b++;
    view.dispatch({ changes: { from: a, to: doc.length - b, insert: next.slice(a, next.length - b) } });
    return;
  }
  const r = await NotesAPI.read(n.id);
  if (r.content == null) return;
  const next = withNoteIcon(r.content, icon);
  if (next !== r.content) await NotesAPI.save({ id: n.id, path: r.note.path, baseRev: r.note.rev, content: next });
}

/// 选择面板：内置图标、常用 emoji、自己输入任意 emoji，或者去掉。target 是笔记，或者文件夹路径
export function NoteIconPicker({ target, onClose, onError, onPick }: { target: NoteMeta | { folder: string; icon?: string }; onClose: () => void; onError: (e: unknown) => void; onPick?: (icon:string|null)=>Promise<void> }) {
  const [custom, setCustom] = useState("");
  const isFolder = "folder" in target;
  const cur = target.icon ?? null;
  const name = isFolder ? target.folder.split("/").pop()! : baseName(target.path);
  const pick = (v: string | null) => {
    onClose();
    const done = onPick ? onPick(v) : isFolder ? NotesAPI.folderIcon(target.folder, v) : setNoteIcon(target, v);
    void done.catch(onError);
  };
  return (
    <Modal title={t("「{name}」的图标", { name })} onClose={onClose} actions={<>
      {cur && <button className="btn ghost" onClick={() => pick(null)}>{t("去掉图标")}</button>}
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
    </>}>
      <div className="icon-picker">
        <div className="icon-picker-label">{t("图标")}</div>
        <div className="icon-grid">
          {NOTE_ICON_NAMES.map((name) => {
            const C = LUCIDE[name];
            return <button key={name} className={`icon-cell ${cur === name ? "on" : ""}`} title={name} aria-label={name} onClick={() => pick(name)}><C size={17} /></button>;
          })}
        </div>
        <div className="icon-picker-label">Emoji</div>
        <div className="icon-grid">
          {NOTE_EMOJIS.map((e) => <button key={e} className={`icon-cell emoji ${cur === e ? "on" : ""}`} aria-label={e} onClick={() => pick(e)}>{e}</button>)}
        </div>
        <form className="icon-custom" onSubmit={(e) => { e.preventDefault(); const ic = parseNoteIcon(custom); if (ic) pick(ic.kind === "emoji" ? ic.text : ic.name); }}>
          <input className="input" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder={t("其他 emoji：粘贴或用系统 emoji 键盘输入")} />
          <button className="btn" type="submit" disabled={!parseNoteIcon(custom)}>{t("使用")}</button>
        </form>
      </div>
    </Modal>
  );
}
