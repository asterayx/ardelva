// 设置页的「技能」：笔记库「技能」文件夹里装好的技能（每个子文件夹一个，SKILL.md + 脚本、模板、Logo 等），
// 上传 zip 或填 GitHub 地址导入，从 GitHub 导入的可以「更新」，删除进回收站。助理需要时自己加载（skill_load）。
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { FileText, Link2, Plus, RefreshCw, Trash2, Upload } from "lucide-react";
import { api, auth } from "../lib/api";
import { useNotes } from "../lib/notes";
import { errorText, formatSize, useConfirm } from "./common";
import { lang, t, tx } from "../lib/i18n";
import { FOLDER_NAMES } from "../../src/notes/lang";

export interface SkillInfo {
  folder: string; name: string; description: string; path: string; id: string;
  files: number; size: number; mtime: number; source: string | null;
}
interface ImportResult { imported: SkillInfo[]; errors: string[]; created?: string[] }
/// 随应用发布的技能（server/src/skills/builtin），一键复制进技能文件夹
export interface BuiltinSkillInfo { id: string; name: string; description: string; folder: string; installed: boolean; page: string | null }
type SkillList = { dir: string; skills: SkillInfo[]; builtin?: BuiltinSkillInfo[] };

export const SkillsAPI = {
  list: () => api<SkillList>("GET", "/skills"),
  addBuiltin: (id: string) => api<ImportResult>("POST", "/skills/builtin", { id }),
  importZip: (file: File) => api<ImportResult>("POST", `/skills/import?filename=${encodeURIComponent(file.name)}`, file, { headers: { "content-type": "application/zip" } }),
  importURL: (url: string) => api<ImportResult>("POST", "/skills/import", { url }),
  update: (folder: string) => api<ImportResult>("POST", "/skills/update", { folder }),
  remove: (folder: string) => api("DELETE", `/skills?folder=${encodeURIComponent(folder)}`),
};

const BUILTIN_OVERLAP_KEYS = new Set([
  "pptx", "docx", "xlsx", "pdf", "brand", "doc-coauthoring", "internal-comms", "skill-creator", "prospecting", "newsletter", "ardelva-guide",
  "ppt 演示文稿", "word 文档", "excel 表格", "pdf 处理", "品牌规范", "品牌", "文档协作", "内部沟通", "技能创建", "客户开发", "新闻邮件", "助理指南",
  "powerpoint decks", "word documents", "excel spreadsheets", "pdf tools", "brand guidelines", "doc co-authoring", "internal comms", "skill creator", "ardelva guide",
]);

function matchBuiltin(raw: SkillInfo, builtin?: BuiltinSkillInfo[]): BuiltinSkillInfo | undefined {
  if (raw.source?.startsWith("builtin:")) {
    return builtin?.find((b) => b.id === raw.source!.slice(8));
  }
  if (!raw.source) {
    const folder = raw.folder.toLowerCase();
    return builtin?.find((b) => b.folder.toLowerCase() === folder || b.id.toLowerCase() === folder);
  }
  return undefined;
}

export function SkillsSection() {
  const [personalKeys, setPersonalKeys] = useState<Set<string>>(() => new Set());
  return <>
    <CompanySkillsSection personalKeys={personalKeys} />
    {(!auth.demoReader || auth.syncedLibrary) && <PersonalSkillsSection onKeysChange={setPersonalKeys} />}
  </>;
}
function CompanySkillsSection({ personalKeys }: { personalKeys: Set<string> }) {
  const [skills,setSkills]=useState<import("../../src/org/companySkillTypes").CompanySkill[]>([]);
  const [error,setError]=useState("");
  const load=()=>{void api<{skills:import("../../src/org/companySkillTypes").CompanySkill[]}>("GET","/skills/company")
    .then(r=>{setSkills(r.skills);setError("")}).catch(e=>setError(errorText(e)));};
  useEffect(()=>{load();},[]);
  return <div className="section company-skills">
    <div className="section-head"><h2>{t("企业共享技能")}</h2><button className="btn sm" onClick={load}>{t("刷新")}</button></div>
    <p className="page-sub">{t("无需安装，按当前权限加载企业最新版本。")}</p>
    {error && <p role="alert">{error}</p>}
    {skills.map(s=>{
      const key = s.name.trim().toLowerCase();
      const overrides = BUILTIN_OVERLAP_KEYS.has(key) || personalKeys.has(key);
      return <div className="skill-row" key={s.org+":"+s.id}>
        <div className="skill-main">
          <div className="skill-name">
            <a href={`/spaces?org=${s.org}&space=${s.space}&item=${s.id}`}>{s.name}</a>
            {overrides && <span className="chip">{t("覆盖内置")}</span>}
          </div>
          <div className="skill-meta">{s.company}{s.brand && " · "+t("全公司默认")}</div><p>{s.description}</p>
        </div>
      </div>;
    })}
    {!skills.length && !error && <p className="cal-hint">{t("暂无可用的企业技能。")}</p>}
  </div>;
}
function PersonalSkillsSection({ onKeysChange }: { onKeysChange?: (keys: Set<string>) => void }) {
  const [data, setData] = useState<SkillList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const seq = useNotes((s) => s.seq);
  const confirm = useConfirm();
  // 用路由的跳转（内置在 App 里时由 App 打开笔记）
  const [, navigate] = useLocation();
  const load = useCallback(() => { SkillsAPI.list().then(setData).catch((e) => setError(errorText(e))); }, []);
  useEffect(load, [load, seq]);
  useEffect(() => {
    if (!data || !onKeysChange) return;
    const keys = new Set<string>();
    for (const s of data.skills) {
      if (s.folder) keys.add(s.folder.trim().toLowerCase());
      if (s.name) keys.add(s.name.trim().toLowerCase());
    }
    for (const b of data.builtin ?? []) {
      if (b.id) keys.add(b.id.trim().toLowerCase());
      if (b.folder) keys.add(b.folder.trim().toLowerCase());
      if (b.name) keys.add(b.name.trim().toLowerCase());
    }
    onKeysChange(keys);
  }, [data, onKeysChange]);

  const run = async (label: string, f: () => Promise<ImportResult | unknown>) => {
    setBusy(label); setError(null); setNotice(null);
    try {
      const r = await f() as ImportResult | undefined;
      if (r && Array.isArray(r.imported)) {
        const names = r.imported.map((s) => {
          const known = matchBuiltin(s, data?.builtin)
            ?? (label.startsWith("b:") ? data?.builtin?.find((b) => b.id === label.slice(2)) : undefined);
          return t("「{name}」", { name: known?.name ?? s.name });
        }).join(lang === "zh" ? "" : ", ");
        let text = r.errors.length ? t("已导入 {names}。{errors}", { names, errors: r.errors.join(t("；")) })
          : label.startsWith("b:") ? t("已添加 {names}", { names }) : label.startsWith("u:") ? t("已更新 {names}", { names }) : t("已导入 {names}", { names });
        if (r.created?.length) text += " " + t("已在笔记里新建「{pages}」，请打开填写（颜色、字体、Logo 和模板文件）。", { pages: r.created.map((p) => p.replace(/\.md$/i, "")).join(t("、")) });
        setNotice(text);
      }
      load();
      return true;
    } catch (e) { setError(errorText(e)); return false; } finally { setBusy(null); }
  };

  const onFile = (f: File | undefined) => {
    if (!f) return;
    void run("zip", () => SkillsAPI.importZip(f));
    if (fileRef.current) fileRef.current.value = "";
  };

  return (
    <div className="section" id="skills">
      <div className="section-head"><h2>{t("技能")}</h2></div>
      <p className="page-sub">{t("为助理提供操作步骤和参考文件，处理相关任务时自动调用。")}</p>
      <details className="usage-guide"><summary>{t("技能使用说明")}</summary>
      <p>
        {t("技能是一套做事的方法，加上要用到的文件：比如「按公司模板做 PPT」带上模板、Logo 和配色说明。助理做相关的事时自己加载，脚本和模板会放进代码沙盒里用。技能放在笔记库的「{dir}」文件夹，每个子文件夹一个，里面的 SKILL.md 写名字、什么时候用和怎么做（Anthropic Agent Skills 格式），可以在笔记里直接改，也可以导入别人写好的。", { dir: data?.dir ?? FOLDER_NAMES[lang].skills })}
      </p>
      <p className="page-sub" style={{ marginTop: 0 }}>{t("SKILL.md 里可以用 [[页面]] 引用知识库里已有的资料（品牌规范、产品介绍、模板文件等），助理加载技能时一起读进来，附件放进沙盒。资料只在知识库放一份，改了下次就用新的。")}</p></details>
      <div className="list cal-settings-box">
        {error && <p className="error-text">{error}</p>}
        {notice && <p className="cal-notice" onClick={() => setNotice(null)}>{notice}</p>}
        {!data ? <p className="cal-hint">{t("正在加载…")}</p> : (
          <div className="cal-settings">
            {data.skills.length === 0 && <p className="cal-hint">{t("还没有技能。")}</p>}
            {data.skills.map((raw) => {
              // 内置技能的 SKILL.md 多是英文（name: docx）：列表里用内置清单的中文名和说明，和「添加」前看到的一致
              const known = matchBuiltin(raw, data.builtin);
              const s = known ? { ...raw, name: known.name, description: known.description } : raw;
              return (
              <div key={s.folder} className="skill-row">
                <div className="skill-main">
                  <div className="skill-name">{s.name}{s.name !== s.folder && <small>{data.dir}/{s.folder}</small>}</div>
                  {s.description && <div className="skill-desc">{s.description}</div>}
                  <div className="skill-meta">{t("{n} 个文件", { n: s.files })} · {formatSize(s.size)}{s.source?.startsWith("builtin:") ? <> · {t("内置技能")}</> : s.source && <> · {tx("来自 {source}", { source: s.source.startsWith("http") ? <a href={s.source} target="_blank" rel="noreferrer">{s.source.replace(/^https:\/\/github\.com\//, "")}</a> : s.source })}</>}</div>
                </div>
                <div className="skill-actions">
                  <button className="icon-btn" title={t("打开 SKILL.md")} aria-label={t("打开 SKILL.md")} onClick={() => navigate(`/notes/${s.id}`)}><FileText size={15} /></button>
                  {s.source?.startsWith("builtin:") && (
                    <button className="icon-btn" title={t("恢复成内置版本")} aria-label={t("恢复成内置版本")} disabled={!!busy} onClick={async () => {
                      if (await confirm.ask(t("把「{name}」恢复成内置版本？", { name: s.name }), { body: t("技能文件夹里的文件换成应用自带的最新版本，你对这些文件的修改会丢失（引用的知识库页面不受影响）。"), confirm: t("恢复") })) void run(`u:${s.folder}`, () => SkillsAPI.update(s.folder));
                    }}>
                      <RefreshCw size={15} className={busy === `u:${s.folder}` ? "spin" : ""} />
                    </button>
                  )}
                  {s.source?.startsWith("https://github.com/") && (
                    <button className="icon-btn" title={t("从 GitHub 更新")} aria-label={t("从 GitHub 更新")} disabled={!!busy} onClick={() => void run(`u:${s.folder}`, () => SkillsAPI.update(s.folder))}>
                      <RefreshCw size={15} className={busy === `u:${s.folder}` ? "spin" : ""} />
                    </button>
                  )}
                  <button className="icon-btn" title={t("删除")} aria-label={t("删除")} disabled={!!busy} onClick={async () => {
                    if (await confirm.ask(t("删除技能「{name}」？", { name: s.name }), { body: t("「{path}」整个文件夹移进笔记回收站，可以恢复。", { path: `${data.dir}/${s.folder}` }), confirm: t("删除"), danger: true })) void run("rm", () => SkillsAPI.remove(s.folder));
                  }}><Trash2 size={15} /></button>
                </div>
              </div>
              );
            })}
            {data.builtin && data.builtin.some((b) => !b.installed) && (
              <div className="skill-builtin">
                <div className="skill-builtin-head">{t("内置技能")}</div>
                {data.builtin.filter((b) => !b.installed).map((b) => (
                  <div key={b.id} className="skill-row">
                    <div className="skill-main">
                      <div className="skill-name">{b.name}<small>{data.dir}/{b.folder}</small></div>
                      <div className="skill-desc">{b.description}</div>
                      {b.page && <div className="skill-meta">{t("资料写在笔记的「{page}」页面，没有时添加会新建一篇模板", { page: b.page })}</div>}
                    </div>
                    <div className="skill-actions">
                      <button className="btn sm" disabled={!!busy} onClick={() => void run(`b:${b.id}`, () => SkillsAPI.addBuiltin(b.id))}>
                        <Plus size={13} />{busy === `b:${b.id}` ? t("正在添加…") : t("添加")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {url !== null ? (
              <form className="skill-url" onSubmit={async (e) => {
                e.preventDefault();
                if (url.trim() && await run("url", () => SkillsAPI.importURL(url.trim()))) setUrl(null);
              }}>
                <input className="input" autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/anthropics/skills/tree/main/skills/pptx" />
                <p className="cal-hint">{t("公开仓库的地址。指到仓库时导入里面所有带 SKILL.md 的文件夹，也可以指到某一个技能的文件夹。")}</p>
                <div className="modal-actions">
                  <button type="button" className="btn ghost sm" onClick={() => setUrl(null)}>{t("取消")}</button>
                  <button className="btn primary sm" disabled={!url.trim() || !!busy}>{busy === "url" ? t("正在导入…") : t("导入")}</button>
                </div>
              </form>
            ) : (
              <div className="cal-add">
                <button className="btn sm" disabled={!!busy} onClick={() => fileRef.current?.click()}><Upload size={13} />{busy === "zip" ? t("正在导入…") : t("上传 zip")}</button>
                <button className="btn sm" disabled={!!busy} onClick={() => setUrl("")}><Link2 size={13} />{t("从 GitHub 导入")}</button>
                <input ref={fileRef} type="file" accept=".zip,application/zip" hidden onChange={(e) => onFile(e.target.files?.[0])} />
              </div>
            )}
          </div>
        )}
      </div>
      {confirm.node}
    </div>
  );
}
