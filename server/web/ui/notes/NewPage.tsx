// 新建页面：标题、模板（类型）、放在哪个文件夹、上级。
// 父子关系由「上级」属性（本地链接）表示，和文件放在哪个文件夹无关；位置默认：链接里写的路径 > 模板类型的默认文件夹 > 当前页面所在的文件夹。
import { useMemo, useState } from "react";
import { CornerLeftUp, X } from "lucide-react";
import { baseName, parentDir, type NoteMeta } from "../../lib/notes";
import { linkKey } from "../../../src/notes/paths";
import type { NoteSettings } from "../../../src/notes/template";
import type { PageType } from "../../lib/pages";
import { Modal } from "../common";
import { templatesIn } from "./Templates";

export interface NewPageInit {
  name: string;
  /// 当前页面所在的文件夹（没有别的线索时放这里）
  dir: string;
  /// 链接里写了路径时的文件夹（[[客户/华东机械]] → 客户）
  linkDir?: string | null;
  /// 从哪篇页面点出来的（新页面的上级）
  parent?: NoteMeta | null;
}

export interface NewPageResult { dir: string; name: string; template?: NoteMeta; parent?: string }

export function NewPageDialog({ init, notes, settings, types, onCreate, onClose }: {
  init: NewPageInit;
  notes: NoteMeta[];
  settings: NoteSettings;
  types: PageType[];
  onCreate: (r: NewPageResult) => Promise<void>;
  onClose: () => void;
}) {
  const templates = useMemo(() => templatesIn(notes, settings), [notes, settings]);
  const typeOfTpl = (t: NoteMeta | undefined) => (t ? types.find((x) => x.template?.toLowerCase() === t.path.toLowerCase()) : undefined);
  // 链接里的文件夹正好是某个类型的默认文件夹：预先选好那个类型的模板
  const preset = useMemo(() => {
    if (!init.linkDir) return undefined;
    const ty = types.find((x) => x.folder && x.template && x.folder.toLowerCase() === init.linkDir!.toLowerCase());
    return ty ? templates.find((t) => t.path.toLowerCase() === ty.template!.toLowerCase()) : undefined;
  }, [init.linkDir, types, templates]);
  const folderFor = (t: NoteMeta | undefined) => init.linkDir ?? typeOfTpl(t)?.folder ?? init.dir;

  const [name, setName] = useState(init.name);
  const [tplId, setTplId] = useState<string>(preset?.id ?? "");
  const [folder, setFolder] = useState(() => folderFor(preset));
  const [touched, setTouched] = useState(false);
  const [withParent, setWithParent] = useState(!!init.parent);
  const [busy, setBusy] = useState(false);
  const tpl = templates.find((t) => t.id === tplId);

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

  const pick = (id: string) => {
    setTplId(id);
    if (!touched) setFolder(folderFor(templates.find((t) => t.id === id)));
  };
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await onCreate({ dir: folder.trim().replace(/^\/+|\/+$/g, ""), name: name.trim(), template: tpl, parent: withParent && init.parent ? baseName(init.parent.path) : undefined });
    } finally { setBusy(false); }
  };

  return (
    <Modal title="新建页面" onClose={onClose} actions={<>
      <button className="btn ghost" onClick={onClose}>取消</button>
      <button className="btn primary" disabled={!name.trim() || busy} onClick={() => void submit()}>新建</button>
    </>}>
      <div className="newpage">
        <input className="input" autoFocus value={name} placeholder="标题" onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
        {same.length > 0 && <p className="newpage-warn">已经有同名页面「{same[0].path.replace(/\.md$/i, "")}」{same.length > 1 ? ` 等 ${same.length} 篇` : ""}。[[{name.trim()}]] 会优先指向离得近的那篇，换个名字更稳妥。</p>}
        {templates.length > 0 && (
          <label>类型 / 模板
            <select className="input" value={tplId} onChange={(e) => pick(e.target.value)}>
              <option value="">空白</option>
              {templates.map((t) => { const ty = typeOfTpl(t); return <option key={t.id} value={t.id}>{t.path.slice(settings.templateFolder.length + 1).replace(/\.md$/i, "")}{ty?.type ? `（${ty.type}）` : ""}</option>; })}
            </select>
          </label>
        )}
        <label>放在
          <input className="input" list="newpage-folders" value={folder} placeholder="（最外层）" onChange={(e) => { setFolder(e.target.value); setTouched(true); }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit(); }} />
          <datalist id="newpage-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
        </label>
        {init.parent && (withParent ? (
          <span className="newpage-parent" title="新页面的属性里会写上「上级」，它就成了这篇的子页面（和放在哪个文件夹无关）">
            <CornerLeftUp size={13} />上级：{baseName(init.parent.path)}
            <button onClick={() => setWithParent(false)} aria-label="不设上级"><X size={12} /></button>
          </span>
        ) : (
          <button className="newpage-parent off" onClick={() => setWithParent(true)}><CornerLeftUp size={13} />设为「{baseName(init.parent.path)}」的子页面</button>
        ))}
      </div>
    </Modal>
  );
}
