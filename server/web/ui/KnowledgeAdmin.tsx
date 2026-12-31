// 知识库底部固定的两个入口：模板（/templates）、技能（/skills）。
// 模板和技能还是知识库里的普通文件夹（同步、历史版本、助理都照常用），只是不在「文档」文件树里列出，在这里集中管理。
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { CalendarDays, FilePlus, FolderOpen, LayoutTemplate, Pencil, RotateCcw, Settings2, Trash2 } from "lucide-react";
import { NotesAPI, safeFileName, useNotes, type NoteMeta } from "../lib/notes";
import { usePages } from "../lib/pages";
import { lang, t } from "../lib/i18n";
import { TopBar, errorText, formatTime } from "./common";
import { RowMenu, treeActions } from "./notes/Tree";
import { NoteIcon } from "./notes/NoteIcon";
import { populateTemplates,templatesIn, useNoteSettings } from "./notes/Templates";
import { SkillsSection } from "./SkillsSettings";
import { CATEGORY_NAMES_EN, typeName } from "../../src/notes/pagetypes";

const tplName = (n: NoteMeta, folder: string) => n.path.slice(folder.length + 1).replace(/\.md$/i, "");

export function TemplatesPage({ menu }: { menu: ReactNode }) {
  const [settings] = useNoteSettings();
  const notesMap = useNotes((s) => s.notes);
  const notesVersion = useNotes((s) => s.version);
  const loaded = useNotes((s) => s.loaded);
  const types = usePages((s) => s.types);
  const [, navigate] = useLocation();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!useNotes.getState().loaded) void useNotes.getState().refresh();
    if (!usePages.getState().loaded) void usePages.getState().refresh().catch(() => undefined);
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => void usePages.getState().refresh().catch(() => undefined), 150);
    return () => clearTimeout(timer);
  }, [notesVersion]);

  const list = useMemo(() => templatesIn(Object.values(notesMap).filter((n) => !n.deleted), settings), [notesMap, settings]);
  const typeOf = (n: NoteMeta) => types.find((x) => x.template?.toLowerCase() === n.path.toLowerCase()) ?? null;
  const daily = `${settings.templateFolder}/${settings.dailyTemplate}.md`.toLowerCase();

  const create = async () => {
    setError(null);
    const taken = new Set(list.map((n) => n.path.toLowerCase()));
    let name = t("新模板"), i = 2;
    while (taken.has(`${settings.templateFolder}/${name}.md`.toLowerCase())) name = `${t("新模板")} ${i++}`;
    const body = t("---\ntype: {name}\n---\n# {{title}}\n\n{{cursor}}\n", { name });
    try {
      const r = await NotesAPI.save({ path: `${settings.templateFolder}/${safeFileName(name)}.md`, baseRev: 0, content: body });
      navigate(`/notes/${r.note.id}`);
    } catch (e) { setError(errorText(e)); }
  };
  const restore = async () => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const r = await populateTemplates(true);
      await useNotes.getState().refresh();
      setNotice(r.seeded.length ? t("已补回 {n} 个默认模板", { n: r.seeded.length }) : t("默认模板都在，没有要补的"));
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <TopBar menu={menu} title="" capsule={t("模板")} bordered>
        <button className="icon-btn" title={t("新建模板")} aria-label={t("新建模板")} onClick={() => void create()}><FilePlus size={16} /></button>
        <RowMenu label={t("更多")} items={[
          { label: t("补回默认模板"), icon: RotateCcw, run: () => void restore() },
          { label: t("笔记设置"), icon: Settings2, run: treeActions.settings },
        ]} />
      </TopBar>
      <div className="page">
        <div className="page-inner">
          <h1 className="page-title">{t("模板")}</h1>
          <p className="page-sub">{t("新建页面时选择模板，自动填入常用内容。")}</p>
          <details className="usage-guide"><summary>{t("模板使用说明")}</summary>
          <p>{t("新建页面时按类型选一个模板，内容照着它生成。模板就是知识库「{folder}」文件夹里的笔记：属性 type 是页面类型，「文件夹」是这类页面默认放在哪；正文可以用 {vars} 等变量。这里的模板不会出现在「文档」里，也不会被页面查询列出。", { folder: settings.templateFolder, vars: "{{title}}、{{date}}、{{time}}、{{cursor}}" })}</p></details>
          {error && <p className="error-text">{error}</p>}
          {notice && <p className="cal-notice" onClick={() => setNotice(null)}>{notice}</p>}
          <div className="kb-cards">
            {loaded && list.length === 0 && (
              <div className="empty kb-cards-empty">
                <LayoutTemplate size={26} strokeWidth={1.4} />
                <p>{t("还没有模板。")}</p>
                <button className="btn primary sm" disabled={busy} onClick={() => void restore()}><RotateCcw size={14} />{t("放入默认模板")}</button>
              </div>
            )}
            {list.map((n) => {
              const ty = typeOf(n);
              const isDaily = n.path.toLowerCase() === daily;
              return (
                <div key={n.id} className="kb-card">
                  <Link href={`/notes/${n.id}`} className="kb-card-main">
                    <NoteIcon icon={n.icon} size={18} />
                    <div className="kb-card-text">
                      <b>{t(tplName(n, settings.templateFolder))}</b>
                      <small>
                        {ty?.type ? t("类型：{type}", { type: typeName(ty.type, lang) }) : t("没有设置类型")}
                        {ty?.category ? ` · ${lang === "en" ? CATEGORY_NAMES_EN[ty.category] : ty.category}` : ""}
                        {ty?.folder ? ` · ${t("放在「{folder}」", { folder: ty.folder })}` : ""}
                      </small>
                      {ty?.instructions && <span className="kb-card-desc">{ty.instructions.split("\n")[0]}</span>}
                    </div>
                    {isDaily && <span className="kb-badge" title={t("新建今日手帐时用这个模板")}><CalendarDays size={12} />{t("日记模板")}</span>}
                    <span className="kb-card-time">{formatTime(n.mtime)}</span>
                  </Link>
                  <RowMenu items={[
                    { label: t("编辑"), icon: Pencil, run: () => navigate(`/notes/${n.id}`) },
                    { label: t("重命名"), icon: FolderOpen, run: () => treeActions.rename(n) },
                    { label: t("删除"), icon: Trash2, danger: true, run: () => treeActions.remove(n) },
                  ]} />
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}

export function SkillsPage({ menu }: { menu: ReactNode }) {
  return (
    <>
      <TopBar menu={menu} title="" capsule={t("技能")} bordered />
      <div className="page">
        <div className="page-inner kb-skills">
          <h1 className="page-title">{t("技能")}</h1>
          <SkillsSection />
        </div>
      </div>
    </>
  );
}
