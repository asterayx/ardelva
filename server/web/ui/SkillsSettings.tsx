// 设置页的「技能」：笔记库「技能」文件夹里装好的技能（每个子文件夹一个，SKILL.md + 脚本、模板、Logo 等），
// 上传 zip 或填 GitHub 地址导入，从 GitHub 导入的可以「更新」，删除进回收站。助理需要时自己加载（skill_load）。
import { useCallback, useEffect, useRef, useState } from "react";
import { navigate } from "wouter/use-browser-location";
import { FileText, Link2, RefreshCw, Trash2, Upload } from "lucide-react";
import { api } from "../lib/api";
import { useNotes } from "../lib/notes";
import { errorText, formatSize, useConfirm } from "./common";
import { lang, t, tx } from "../lib/i18n";
import { FOLDER_NAMES } from "../../src/notes/lang";

export interface SkillInfo {
  folder: string; name: string; description: string; path: string; id: string;
  files: number; size: number; mtime: number; source: string | null;
}
interface ImportResult { imported: SkillInfo[]; errors: string[] }

export const SkillsAPI = {
  list: () => api<{ dir: string; skills: SkillInfo[] }>("GET", "/skills"),
  importZip: (file: File) => api<ImportResult>("POST", `/skills/import?filename=${encodeURIComponent(file.name)}`, file, { headers: { "content-type": "application/zip" } }),
  importURL: (url: string) => api<ImportResult>("POST", "/skills/import", { url }),
  update: (folder: string) => api<ImportResult>("POST", "/skills/update", { folder }),
  remove: (folder: string) => api("DELETE", `/skills?folder=${encodeURIComponent(folder)}`),
};

export function SkillsSection() {
  const [data, setData] = useState<{ dir: string; skills: SkillInfo[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const seq = useNotes((s) => s.seq);
  const confirm = useConfirm();
  const load = useCallback(() => { SkillsAPI.list().then(setData).catch((e) => setError(errorText(e))); }, []);
  useEffect(load, [load, seq]);

  const run = async (label: string, f: () => Promise<ImportResult | unknown>) => {
    setBusy(label); setError(null); setNotice(null);
    try {
      const r = await f() as ImportResult | undefined;
      if (r && Array.isArray(r.imported)) {
        const names = r.imported.map((s) => t("「{name}」", { name: s.name })).join(lang === "zh" ? "" : ", ");
        setNotice(r.errors.length ? t("已导入 {names}。{errors}", { names, errors: r.errors.join(t("；")) }) : t("已导入 {names}", { names }));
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
      <p className="page-sub" style={{ marginTop: 0 }}>
        {t("技能是一套做事的方法，加上要用到的文件：比如「按公司模板做 PPT」带上模板、Logo 和配色说明。助理做相关的事时自己加载，脚本和模板会放进代码沙盒里用。技能放在笔记库的「{dir}」文件夹，每个子文件夹一个，里面的 SKILL.md 写名字、什么时候用和怎么做（Anthropic Agent Skills 格式），可以在笔记里直接改，也可以导入别人写好的。", { dir: data?.dir ?? FOLDER_NAMES[lang].skills })}
      </p>
      <p className="page-sub" style={{ marginTop: 0 }}>{t("SKILL.md 里可以用 [[页面]] 引用知识库里已有的资料（品牌规范、产品介绍、模板文件等），助理加载技能时一起读进来，附件放进沙盒。资料只在知识库放一份，改了下次就用新的。")}</p>
      <div className="list cal-settings-box">
        {error && <p className="error-text">{error}</p>}
        {notice && <p className="cal-notice" onClick={() => setNotice(null)}>{notice}</p>}
        {!data ? <p className="cal-hint">{t("正在加载…")}</p> : (
          <div className="cal-settings">
            {data.skills.length === 0 && <p className="cal-hint">{t("还没有技能。")}</p>}
            {data.skills.map((s) => (
              <div key={s.folder} className="skill-row">
                <div className="skill-main">
                  <div className="skill-name">{s.name}{s.name !== s.folder && <small>{data.dir}/{s.folder}</small>}</div>
                  {s.description && <div className="skill-desc">{s.description}</div>}
                  <div className="skill-meta">{t("{n} 个文件", { n: s.files })} · {formatSize(s.size)}{s.source && <> · {tx("来自 {source}", { source: s.source.startsWith("http") ? <a href={s.source} target="_blank" rel="noreferrer">{s.source.replace(/^https:\/\/github\.com\//, "")}</a> : s.source })}</>}</div>
                </div>
                <div className="skill-actions">
                  <button className="icon-btn" title={t("打开 SKILL.md")} onClick={() => navigate(`/notes/${s.id}`)}><FileText size={15} /></button>
                  {s.source?.startsWith("https://github.com/") && (
                    <button className="icon-btn" title={t("从 GitHub 更新")} disabled={!!busy} onClick={() => void run(`u:${s.folder}`, () => SkillsAPI.update(s.folder))}>
                      <RefreshCw size={15} className={busy === `u:${s.folder}` ? "spin" : ""} />
                    </button>
                  )}
                  <button className="icon-btn" title={t("删除")} disabled={!!busy} onClick={async () => {
                    if (await confirm.ask(t("删除技能「{name}」？", { name: s.name }), { body: t("「{path}」整个文件夹移进笔记回收站，可以恢复。", { path: `${data.dir}/${s.folder}` }), confirm: t("删除"), danger: true })) void run("rm", () => SkillsAPI.remove(s.folder));
                  }}><Trash2 size={15} /></button>
                </div>
              </div>
            ))}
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
