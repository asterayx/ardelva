import {useOrganizationTemplates,type OrganizationTemplate} from "./OrganizationTemplates";
// 新建页面：上面一排类型卡片（今日手帐 / 各模板类型 / 空白页），下面是标题、放在哪个文件夹、上级。
// 侧栏「＋ 新建」、⌥N、笔记页「新建页面」、页面树和缺失链接都打开这个框。
// 父子关系由「上级」属性（本地链接）表示，和文件放在哪个文件夹无关；位置默认：链接里写的路径 > 模板类型的默认文件夹 > 当前页面所在的文件夹。
import { t } from "../../lib/i18n";
import { useEffect, useMemo, useState } from "react";
import { Building2, CalendarDays, CornerLeftUp, File, FileText, FolderKanban, LayoutTemplate, PenLine, RotateCcw, Table2, UserRound, Users, X, type LucideIcon } from "lucide-react";
import { baseName, parentDir, useNotes, type NoteMeta } from "../../lib/notes";
import { linkKey } from "../../../src/notes/paths";
import type { NoteSettings } from "../../../src/notes/template";
import type { PageType } from "../../lib/pages";
import { Modal } from "../common";
import { templatesIn } from "./Templates";
import { preparePageTemplates } from "./templateStartup";

export interface NewPageInit {
  name: string;
  /// 当前页面所在的文件夹（没有别的线索时放这里）
  dir: string;
  /// 链接里写了路径时的文件夹（[[客户/华东机械]] → 客户）
  linkDir?: string | null;
  /// 从哪篇页面点出来的（新页面的上级）
  parent?: NoteMeta | null;
}

export interface NewPageResult { dir: string; name: string; template?: NoteMeta; shared?:OrganizationTemplate; parent?: string }

/// 卡片顺序：常用的类型在前，其余模板按名字排在后面
const ORDER = ["会议", "人", "组织", "项目", "文档", "博客"];
/// 英文的默认模板名（和 ORDER 一一对应）
const ORDER_EN = ["Meeting", "Person", "Organization", "Project", "Doc", "Blog"];
const ICONS: Record<string, LucideIcon> = { 会议: Users, 人: UserRound, 组织: Building2, 项目: FolderKanban, 文档: FileText, 博客: PenLine, 回顾: RotateCcw, 视图: Table2 };

export function NewPageDialog({ init, notes, settings, types, onCreate, onClose, onDaily }: {
  init: NewPageInit;
  notes: NoteMeta[];
  settings: NoteSettings;
  types: PageType[];
  onCreate: (r: NewPageResult) => Promise<void>;
  onClose: () => void;
  /// 选了「今日手帐」：打开（没有就新建）今天的手帐
  onDaily?: () => void;
}) {
  const shared=useOrganizationTemplates();
  const loaded = useNotes(s => s.loaded);
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    let live = true;
    setState("loading");
    preparePageTemplates().then(
      () => { if (live) setState("ready"); },
      () => { if (live) setState("error"); },
    );
    return () => { live = false; };
  }, [attempt]);
  const dailyTpl = `${settings.templateFolder}/${settings.dailyTemplate}.md`.toLowerCase();
  const tplName = (t: NoteMeta) => t.path.slice(settings.templateFolder.length + 1).replace(/\.md$/i, "");
  const templates = useMemo(() => {
    const rank = (t: NoteMeta) => { const i = Math.max(ORDER.indexOf(tplName(t)), ORDER_EN.indexOf(tplName(t))); return i < 0 ? ORDER.length : i; };
    return templatesIn(notes, settings).filter((t) => t.path.toLowerCase() !== dailyTpl)
      .sort((a, b) => rank(a) - rank(b) || tplName(a).localeCompare(tplName(b), "zh-CN"));
  }, [notes, settings, dailyTpl]);
  const typeOfTpl = (t: NoteMeta | undefined) => (t ? types.find((x) => x.template?.toLowerCase() === t.path.toLowerCase()) : undefined);
  // 链接里的文件夹正好是某个类型的默认文件夹：预先选好那个类型的模板
  const preset = useMemo(() => {
    if (!init.linkDir) return undefined;
    const ty = types.find((x) => x.folder && x.template && x.folder.toLowerCase() === init.linkDir!.toLowerCase());
    return ty ? templates.find((t) => t.path.toLowerCase() === ty.template!.toLowerCase()) : undefined;
  }, [init.linkDir, types, templates]);
  const folderFor = (t: NoteMeta | undefined) => init.linkDir ?? typeOfTpl(t)?.folder ?? init.dir;

  const [name, setName] = useState(init.name);
  // undefined follows the folder preset as the index arrives. An explicit
  // blank page ("") and a typed destination must survive late responses.
  const [picked, setTplId] = useState<string>();
  const tplId = picked ?? preset?.id ?? "";
  const tpl = templates.find((t) => t.id === tplId);
  const [destination, setFolder] = useState<string>();
  const folder = destination ?? folderFor(tpl);
  const [withParent, setWithParent] = useState(!!init.parent);
  const [busy, setBusy] = useState(false);
  // A returning user with an existing catalog and no folder preset can still
  // type a title and press Enter immediately, without waiting for the network.
  const waiting = picked === undefined && state !== "ready" && (!!init.linkDir || !templates.length);
  const blank = !tplId && !waiting;
  const blocked = busy || !name.trim() || waiting
    || (!!tplId && !tpl && !shared.some(x => "org/" + x.id === tplId));

  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const n of notes) if (!n.deleted) { const d = n.kind === "dir" ? n.path : parentDir(n.path); if (d && !d.toLowerCase().startsWith(settings.templateFolder.toLowerCase())) set.add(d); }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [notes, settings.templateFolder]);
  // 同名页面：[[链接]] 按名字找，会优先指向离得近的那个
  const same = useMemo(() => {
    const k = linkKey(name.trim());
    return k ? notes.filter((n) => n.kind === "md" && !n.deleted && linkKey(n.path) === k) : [];
  }, [name, notes]);

  const submit = async () => {
    if (blocked) return;
    setBusy(true);
    try {
      await onCreate({ dir: folder.trim().replace(/^\/+|\/+$/g, ""), name: name.trim(), template: tpl, shared:shared.find(x=>"org/"+x.id===tplId), parent: withParent && init.parent ? baseName(init.parent.path) : undefined });
    } finally { setBusy(false); }
  };

  return (
    <Modal title={t("新建页面")} onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>{t("取消")}</button>
      <button className="btn primary" disabled={blocked} onClick={() => void submit()}>{t("新建")}</button>
    </>}>
      <div className="newpage">
        {state === "loading" && <span role="status">{t("正在加载模板…")}</span>}
        {state === "error" && <div role="alert">{t("模板加载失败，可选择已有模板或空白页。")} <button className="btn ghost" onClick={() => retry(n => n + 1)}>{t("立即重试")}</button></div>}
        <div className="newpage-types" role="radiogroup" aria-label={t("类型")}>
          {onDaily && <button className="newpage-type" disabled={state === "loading"} onClick={onDaily} title={t("打开今天的手帐（没有就按日记模板新建）")}><CalendarDays size={18} strokeWidth={1.6} />{t("今日手帐")}</button>}
          {templates.map((tp) => {
            const n = tplName(tp); const Icon = ICONS[n] ?? LayoutTemplate; const ty = typeOfTpl(tp);
            return <button key={tp.id} role="radio" aria-checked={tplId === tp.id} className={`newpage-type ${tplId === tp.id ? "on" : ""}`} onClick={() => setTplId(tp.id)}
              title={ty?.folder ? t("默认放在「{folder}」", { folder: ty.folder }) : undefined}><Icon size={18} strokeWidth={1.6} />{t(n)}</button>;
          })}
          <button role="radio" aria-checked={blank} className={`newpage-type ${blank ? "on" : ""}`} onClick={() => setTplId("")}><File size={18} strokeWidth={1.6} />{t("空白页")}</button>
        </div>
        {!!shared.length&&<select className="select" aria-label={t("组织模板")} value={tplId.startsWith("org/")?tplId:""} onChange={e=>setTplId(e.target.value)}>
          <option value="">{t("组织模板")}</option>
          {shared.map(x=><option key={x.id} value={"org/"+x.id}>{x.title}</option>)}
        </select>}
        <input className="input" autoFocus readOnly={!loaded && state === "loading"} value={name} placeholder={t("标题")} onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
        {same.length > 0 && <p className="newpage-warn">{same.length > 1
          ? t("已经有同名页面「{path}」等 {n} 篇。[[{name}]] 会优先指向离得近的那篇，换个名字更稳妥。", { path: same[0].path.replace(/\.md$/i, ""), n: same.length, name: name.trim() })
          : t("已经有同名页面「{path}」。[[{name}]] 会优先指向离得近的那篇，换个名字更稳妥。", { path: same[0].path.replace(/\.md$/i, ""), name: name.trim() })}</p>}
        <label>{t("放在")}
          <input className="input" list="newpage-folders" value={folder} placeholder={t("（最外层）")} onChange={(e) => setFolder(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
          <datalist id="newpage-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
        </label>
        {init.parent && (withParent ? (
          <span className="newpage-parent" title={t("新页面的属性里会写上「上级」，它就成了这篇的子页面（和放在哪个文件夹无关）")}>
            <CornerLeftUp size={13} />{t("上级：{name}", { name: baseName(init.parent.path) })}
            <button onClick={() => setWithParent(false)} aria-label={t("不设上级")}><X size={12} /></button>
          </span>
        ) : (
          <button className="newpage-parent off" onClick={() => setWithParent(true)}><CornerLeftUp size={13} />{t("设为「{name}」的子页面", { name: baseName(init.parent.path) })}</button>
        ))}
      </div>
    </Modal>
  );
}
