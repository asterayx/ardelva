// 设置页的「品牌」：导出 PDF 和「品牌」技能用的品牌色、字体、Logo、页眉页脚（settings.brand，各设备同步，见 src/notes/brand.ts）。
// 先在表单里改，点「保存品牌设置」才提交（整个品牌对象一起替换）。Logo 上传后只是存了文件（按内容哈希），保存时才写进设置。
// 「从品牌规范页导入」：读知识库的「品牌规范」页面（以前的做法）填进表单，Logo 列出页面里的图片，由用户指定哪个是浅色 / 深色背景用的。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Download, Plus, Trash2, Upload, X } from "lucide-react";
import { api } from "../lib/api";
import { BrandAPI } from "../lib/brand";
import { NotesAPI, type NoteMeta } from "../lib/notes";
import { useConfigState } from "./ConfigEditors";
import { Toggle, errorText } from "./common";
import { t } from "../lib/i18n";
import {
  DEFAULT_BRAND_FONTS, findBrandPage, hexColor, importBrandPage, normalizeBrand,
  type BrandColors, type BrandConfig, type BrandFont, type HeaderSlot, type LogoRef,
} from "../../src/notes/brand";

type Up = (f: (b: BrandConfig) => void) => void;
type LogoUse = "" | "light" | "dark";
interface Candidate { id: string; path: string; use: LogoUse }

const slotLabel = (s: HeaderSlot): string => ({
  logo: t("Logo"), title: t("标题"), date: t("导出日期"), "title+date": t("标题 · 日期"), text: t("自定义文字"), none: t("不显示"),
})[s];
const SLOTS: HeaderSlot[] = ["logo", "title", "date", "title+date", "text", "none"];

export function BrandSection() {
  const { state, error: loadError, apply } = useConfigState();
  const base = useMemo(() => normalizeBrand(state?.config.settings.brand), [state]);
  const [draft, setDraft] = useState<BrandConfig | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  /// 导入的结果就显示在导入按钮旁边（表单很长，底部的提示看不到）
  const [importMsg, setImportMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const b = draft ?? base;
  const dirty = draft !== null && JSON.stringify(normalizeBrand(draft)) !== JSON.stringify(base);
  // 在最新的草稿上改（不用渲染时的 b）：上传 Logo 这类要等一会儿的操作完成时，不会把等待期间填的内容冲掉
  const baseRef = useRef(base);
  baseRef.current = base;
  const up: Up = (f) => { setNotice(null); setDraft((prev) => { const n = structuredClone(prev ?? baseRef.current); f(n); return n; }); };
  // 有没保存的修改时离开页面先提示
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const run = async (label: string, f: () => Promise<void>) => {
    setBusy(label); setError(null); setNotice(null);
    try { await f(); } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const save = () => run("save", async () => {
    await apply([{ op: "settings", patch: { brand: normalizeBrand(b) } }]);
    setDraft(null);
    setNotice(t("已保存，所有设备同步生效"));
  });
  const importPage = async () => {
    setBusy("import"); setImportMsg(null);
    try {
      const all = (await api<{ changes: NoteMeta[] }>("GET", "/notes?since=0")).changes.filter((n) => !n.deleted);
      const paths = all.map((n) => n.path);
      const page = findBrandPage(paths);
      const note = page ? all.find((n) => n.path === page) : undefined;
      if (!page || !note) { setImportMsg({ text: t("知识库里没有「品牌规范」页面"), error: true }); return; }
      const name = page.replace(/\.md$/i, "");
      const r = importBrandPage((await NotesAPI.read(note.id)).content ?? "", paths, page);
      if (!r) { setImportMsg({ text: t("「{page}」里没有找到颜色、字体、Logo 或页脚文字", { page: name }), error: true }); return; }
      up((x) => {
        // 导入就是要用：顺手打开「导出 PDF 时套用品牌」
        x.enabled = true;
        x.colors = { ...x.colors, ...r.colors };
        if (r.fonts.heading) x.fonts.heading = r.fonts.heading;
        if (r.fonts.body) x.fonts.body = r.fonts.body;
        if (r.footer) x.footer.text = r.footer;
        if (r.company) x.company = r.company;
      });
      const byPath = new Map(all.map((n) => [n.path, n]));
      const list = r.logos.slice(0, 8).flatMap((l) => {
        const n = byPath.get(l.path);
        return n ? [{ id: n.id, path: l.path, use: l.guess ?? "" as LogoUse }] : [];
      });
      setCandidates(list.length ? list : null);
      const found = [
        Object.keys(r.colors).filter((k) => k !== "accents").length ? t("颜色") : "",
        r.fonts.heading || r.fonts.body ? t("字体") : "",
        r.footer ? t("页脚文字") : "",
        r.company ? t("公司全称") : "",
        list.length ? t("{n} 张图片（在下面选出 Logo）", { n: list.length }) : "",
      ].filter(Boolean).join(t("、"));
      setImportMsg({ text: t("已从「{page}」读到：{found}。核对后点「保存品牌设置」才会生效。", { page: name, found }) + (r.template ? " " + t("页面开头还有「这是模板」那一行，读到的可能是示例值，请核对。") : "") });
    } catch (e) {
      setImportMsg({ text: errorText(e), error: true });
    } finally { setBusy(null); }
  };
  const useCandidates = (list: Candidate[]) => run("logos", async () => {
    const picked: { light?: LogoRef; dark?: LogoRef } = {};
    for (const c of list) if (c.use) picked[c.use] = await BrandAPI.fromNote(c.id);
    up((x) => { x.logo = { ...x.logo, ...picked }; });
    setCandidates(null);
  });

  // 服务器上现在存着的（不是表单里的草稿）：保存有没有生效、导出 PDF 会不会用，一眼能看到
  const savedSummary = (() => {
    const s = base, parts: string[] = [];
    const nColors = ["primary", "heading", "text", "link", "tint"].filter((k) => s.colors[k as "primary"]).length + (s.colors.accents?.length ?? 0);
    if (nColors) parts.push(t("颜色 {n} 个", { n: nColors }));
    const fonts = [s.fonts.heading?.latin, s.fonts.heading?.cjk, s.fonts.body?.latin, s.fonts.body?.cjk].filter(Boolean);
    if (fonts.length) parts.push(t("字体 {list}", { list: [...new Set(fonts)].join(" / ") }));
    const logos = [s.logo.light && t("浅色"), s.logo.dark && t("深色")].filter(Boolean);
    if (logos.length) parts.push(t("Logo {list}", { list: logos.join(t("、")) }));
    if (s.footer.text) parts.push(t("页脚文字"));
    if (!parts.length) return { text: t("已保存的品牌：还没有。"), warn: false };
    const text = t("已保存的品牌：{list}。", { list: parts.join(t("，")) }) + " " + (s.enabled ? t("导出 PDF 时会套用。") : t("「导出 PDF 时套用品牌」是关着的，导出的 PDF 不会有品牌页眉、页脚和 Logo。"));
    return { text, warn: !s.enabled };
  })();

  if (loadError) return <div className="section" id="brand"><p className="error-text">{loadError}</p></div>;
  return (
    <div className="section" id="brand">
      <div className="section-head"><h2>{t("品牌")}</h2></div>
      <p className="page-sub" style={{ marginTop: 0 }}>{t("公司的品牌色、字体和 Logo：导出 PDF 时套用，「品牌」技能做 PPT、Word、Excel 和图表时也按这里来。文字上的规范（Logo 使用规则、文风）和模板文件仍然放在知识库的「品牌规范」页面。")}</p>
      <div className="list cal-settings-box">
        {!state ? <p className="cal-hint">{t("正在加载…")}</p> : (
          <div className="cal-settings brand-form">
            <Row label={t("导出 PDF 时套用品牌")} hint={t("关掉时导出的 PDF 和以前一样（标题、日期、文件夹、页码）。")}>
              <Toggle checked={b.enabled} onChange={(v) => up((x) => { x.enabled = v; })} />
            </Row>
            <p className={`cal-hint${savedSummary.warn ? " warn-text" : ""}`}>{savedSummary.text}</p>
            <div className="cal-add">
              <button className="btn sm" disabled={!!busy} onClick={() => void importPage()}><Download size={13} />{busy === "import" ? t("正在导入…") : t("从品牌规范页导入")}</button>
              {importMsg && <span className={importMsg.error ? "error-text" : "hint"} role={importMsg.error ? "alert" : "status"}>{importMsg.text}</span>}
            </div>
            {candidates && <LogoCandidates list={candidates} onChange={setCandidates} busy={busy === "logos"} onApply={useCandidates} />}

            <h4>{t("颜色")}</h4>
            <ColorsEditor colors={b.colors} up={up} />

            <h4>{t("字体")}</h4>
            <FontsEditor fonts={b.fonts} up={up} />

            <h4>Logo</h4>
            <LogoSlot label={t("浅色背景用")} hint={t("印在 PDF 的白纸上、Word 页眉里")} value={b.logo.light} onChange={(r) => up((x) => { x.logo.light = r; })} />
            <LogoSlot dark label={t("深色背景用")} hint={t("通常是白色或反白版，「品牌」技能做深色封面时用")} value={b.logo.dark} onChange={(r) => up((x) => { x.logo.dark = r; })} />

            <h4>{t("页眉和页脚")}</h4>
            <HeaderFooterEditor b={b} up={up} />
            <BrandPreview b={b} />

            <h4>{t("公司")}</h4>
            <label className="field"><span>{t("公司全称")}</span>
              <input className="input" value={b.company ?? ""} onChange={(e) => up((x) => { x.company = e.target.value || undefined; })} />
            </label>
          </div>
        )}
      </div>
      <div className={`brand-save${dirty ? " dirty" : ""}`}>
        {dirty && <span className="hint">{t("有修改还没保存")}</span>}
        <button className="btn primary" disabled={!dirty || !!busy} onClick={save}>{busy === "save" ? t("正在保存…") : t("保存品牌设置")}</button>
        {dirty && <button className="btn ghost" onClick={() => { setDraft(null); setCandidates(null); setImportMsg(null); }}>{t("放弃修改")}</button>}
        {notice && <span className="hint">{notice}</span>}
        {error && <span className="error-text">{error}</span>}
      </div>
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="field" style={{ gridTemplateColumns: "1fr auto", alignItems: "center" }}>
      <div><div style={{ fontSize: 14 }}>{label}</div>{hint && <div className="hint">{hint}</div>}</div>
      {children}
    </div>
  );
}

/// 颜色：取色器 + 十六进制输入（6 位，不带 #；清空就是不设置）
function ColorField({ label, value, onChange }: { label: string; value?: string; onChange: (v: string | undefined) => void }) {
  const [text, setText] = useState(value ?? "");
  useEffect(() => { setText(value ?? ""); }, [value]);
  return (
    <label className="field brand-color">
      <span>{label}</span>
      <div className="brand-color-row">
        <input type="color" aria-label={label} value={`#${value ?? "FFFFFF"}`} className={value ? "" : "unset"} onChange={(e) => onChange(e.target.value.slice(1).toUpperCase())} />
        <input className="input mono" value={text} placeholder={t("未设置")} spellCheck={false} onChange={(e) => {
          setText(e.target.value);
          const h = hexColor(e.target.value);
          if (h) onChange(h); else if (!e.target.value.trim()) onChange(undefined);
        }} />
      </div>
    </label>
  );
}

function ColorsEditor({ colors, up }: { colors: BrandColors; up: Up }) {
  const fields: [keyof Omit<BrandColors, "accents">, string][] = [
    ["primary", t("主色（标题下的线、表头、引用）")], ["heading", t("标题颜色")], ["text", t("正文颜色")], ["link", t("链接颜色")], ["tint", t("浅色底纹（表头、引用的底色）")],
  ];
  const accents = colors.accents ?? [];
  const setAccents = (a: string[]) => up((x) => { x.colors.accents = a.length ? a : undefined; });
  return (
    <>
      <div className="brand-grid">
        {fields.map(([k, label]) => <ColorField key={k} label={label} value={colors[k]} onChange={(v) => up((x) => { x.colors[k] = v; })} />)}
      </div>
      <div className="field"><span>{t("强调色（图表按这个顺序用，最多 6 个）")}</span>
        <div className="brand-accents">
          {accents.map((c, i) => (
            <span key={i} className="brand-accent">
              <input type="color" aria-label={t("强调色 {n}", { n: i + 1 })} value={`#${c}`} onChange={(e) => setAccents(accents.map((x, j) => (j === i ? e.target.value.slice(1).toUpperCase() : x)))} />
              <button className="icon-btn" title={t("删除")} onClick={() => setAccents(accents.filter((_, j) => j !== i))}><X size={12} /></button>
            </span>
          ))}
          {accents.length < 6 && <button className="btn sm" onClick={() => setAccents([...accents, colors.primary ?? "1E3A5F"])}><Plus size={13} />{t("添加")}</button>}
        </div>
      </div>
    </>
  );
}

function FontsEditor({ fonts, up }: { fonts: BrandConfig["fonts"]; up: Up }) {
  const field = (which: "heading" | "body", k: keyof BrandFont, label: string, placeholder: string) => (
    <label className="field"><span>{label}</span>
      <input className="input" value={fonts[which]?.[k] ?? ""} placeholder={placeholder} onChange={(e) => up((x) => {
        const f = { ...x.fonts[which], [k]: e.target.value || undefined };
        x.fonts[which] = f.latin || f.cjk ? f : undefined;
      })} />
    </label>
  );
  return (
    <>
      <div className="brand-grid">
        {field("heading", "latin", t("标题（西文）"), t("默认：{font}", { font: DEFAULT_BRAND_FONTS.heading.latin }))}
        {field("heading", "cjk", t("标题（中文）"), t("默认：{font}", { font: DEFAULT_BRAND_FONTS.heading.cjk }))}
        {field("body", "latin", t("正文（西文）"), t("默认：{font}", { font: DEFAULT_BRAND_FONTS.body.latin }))}
        {field("body", "cjk", t("正文（中文）"), t("默认：{font}", { font: DEFAULT_BRAND_FONTS.body.cjk }))}
      </div>
      <p className="cal-hint">{t("默认字体规范：标题 Georgia + Noto Sans CJK SC，正文 Calibri + Noto Sans CJK SC。哪一格清空了，保存时就填回默认的。填字体在系统里的名字；导出 PDF 时没装的字体退回 Noto。")}</p>
    </>
  );
}

function useLogoURL(ref: LogoRef | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setUrl(null);
    if (ref) BrandAPI.logoURL(ref).then((u) => { if (live) setUrl(u); }).catch(() => undefined);
    return () => { live = false; };
  }, [ref?.hash]); // eslint-disable-line react-hooks/exhaustive-deps
  return url;
}

function LogoSlot({ label, hint, value, dark, onChange }: { label: string; hint: string; value?: LogoRef; dark?: boolean; onChange: (r: LogoRef | undefined) => void }) {
  const url = useLogoURL(value);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pick = async (f: File | undefined) => {
    if (input.current) input.current.value = "";
    if (!f) return;
    setBusy(true); setError(null);
    try { onChange(await BrandAPI.upload(f, f.name)); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="brand-logo-slot">
      <div className={`brand-logo-preview${dark ? " dark" : ""}`}>{url ? <img src={url} alt={label} /> : <span>{value ? "…" : t("未上传")}</span>}</div>
      <div className="skill-main">
        <div className="skill-name">{label}</div>
        <div className="skill-desc">{hint}</div>
        {value && <div className="skill-meta">{value.name}</div>}
        {error && <div className="error-text">{error}</div>}
      </div>
      <div className="skill-actions">
        <button className="btn sm" disabled={busy} onClick={() => input.current?.click()}><Upload size={13} />{busy ? t("正在上传…") : value ? t("更换") : t("上传")}</button>
        {value && <button className="icon-btn" title={t("删除")} onClick={() => onChange(undefined)}><Trash2 size={15} /></button>}
        <input ref={input} type="file" hidden accept=".png,.jpg,.jpeg,.webp,.svg,image/png,image/jpeg,image/webp,image/svg+xml" onChange={(e) => void pick(e.target.files?.[0])} />
      </div>
    </div>
  );
}

/// 导入时列出品牌规范页里的图片：用户指定哪个是浅色 / 深色背景用的（按文件名先猜一下）
function LogoCandidates({ list, onChange, onApply, busy }: { list: Candidate[]; onChange: (l: Candidate[] | null) => void; onApply: (l: Candidate[]) => void; busy: boolean }) {
  const set = (i: number, use: LogoUse) => onChange(list.map((c, j) => (j === i ? { ...c, use } : use && c.use === use ? { ...c, use: "" } : c)));
  if (!list.length) return null;
  return (
    <div className="brand-candidates">
      <div className="hint">{t("品牌规范页里的图片：选出浅色背景用和深色背景用的 Logo（按文件名猜了一下，请确认）。")}</div>
      {list.map((c, i) => (
        <div key={c.id} className="brand-candidate">
          <CandidateThumb id={c.id} dark={c.use === "dark"} />
          <span className="brand-candidate-name" title={c.path}>{c.path.split("/").pop()}</span>
          <select className="select" value={c.use} onChange={(e) => set(i, e.target.value as LogoUse)}>
            <option value="">{t("不用")}</option>
            <option value="light">{t("浅色背景用")}</option>
            <option value="dark">{t("深色背景用")}</option>
          </select>
        </div>
      ))}
      <div className="modal-actions">
        <button className="btn ghost sm" onClick={() => onChange(null)}>{t("取消")}</button>
        <button className="btn primary sm" disabled={busy || !list.some((c) => c.use)} onClick={() => onApply(list)}>{busy ? t("正在导入…") : t("使用选中的 Logo")}</button>
      </div>
    </div>
  );
}

function CandidateThumb({ id, dark }: { id: string; dark: boolean }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    NotesAPI.rawURL(id).then((u) => { if (live) setUrl(u); }).catch(() => undefined);
    return () => { live = false; };
  }, [id]);
  return <div className={`brand-logo-preview sm${dark ? " dark" : ""}`}>{url && <img src={url} alt="" />}</div>;
}

function HeaderFooterEditor({ b, up }: { b: BrandConfig; up: Up }) {
  const select = (side: "left" | "right", label: string) => (
    <label className="field"><span>{label}</span>
      <select className="select" value={b.header[side]} onChange={(e) => up((x) => { x.header[side] = e.target.value as HeaderSlot; })}>
        {SLOTS.map((s) => <option key={s} value={s}>{slotLabel(s)}</option>)}
      </select>
    </label>
  );
  const usesText = b.header.left === "text" || b.header.right === "text";
  return (
    <>
      <div className="brand-grid">
        {select("left", t("页眉左边"))}
        {select("right", t("页眉右边"))}
      </div>
      {usesText && <label className="field"><span>{t("页眉文字")}</span>
        <input className="input" value={b.header.text ?? ""} onChange={(e) => up((x) => { x.header.text = e.target.value || undefined; })} />
      </label>}
      <Row label={t("第一页也显示页眉")} hint={t("默认从第二页开始；第一页标题上面放大的 Logo（有浅色背景用的 Logo 时）。")}>
        <Toggle checked={b.header.firstPage} onChange={(v) => up((x) => { x.header.firstPage = v; })} />
      </Row>
      <label className="field"><span>{t("页脚文字（页脚中间）")}</span>
        <input className="input" value={b.footer.text ?? ""} placeholder={t("例如「内部资料，请勿外传」")} onChange={(e) => up((x) => { x.footer.text = e.target.value || undefined; })} />
      </label>
      <Row label={t("页脚左边显示文件夹")}><Toggle checked={b.footer.showFolder} onChange={(v) => up((x) => { x.footer.showFolder = v; })} /></Row>
      <Row label={t("页脚右边显示页码")}><Toggle checked={b.footer.showPageNumber} onChange={(v) => up((x) => { x.footer.showPageNumber = v; })} /></Row>
    </>
  );
}

/// 小预览：第二页的页眉、开头和页脚大概的样子（颜色、Logo、页眉页脚按表单）
function BrandPreview({ b }: { b: BrandConfig }) {
  const logo = useLogoURL(b.logo.light);
  const title = t("示例笔记"), date = new Date().toISOString().slice(0, 10);
  const slot = (s: HeaderSlot) => {
    switch (s) {
      case "logo": return logo ? <img src={logo} alt="" /> : null;
      case "title": return title;
      case "date": return date;
      case "title+date": return `${title}  ·  ${date}`;
      case "text": return b.header.text ?? "";
      default: return null;
    }
  };
  const c = b.colors;
  const color = (...v: (string | undefined)[]) => { const x = v.find(Boolean); return x ? `#${x}` : undefined; };
  const noHeader = b.header.left === "none" && b.header.right === "none";
  return (
    <div className="brand-preview" aria-label={t("预览")}>
      <div className="brand-preview-page">
        {!noHeader && <div className="brand-preview-head"><span>{slot(b.header.left)}</span><span>{slot(b.header.right)}</span></div>}
        <div className="brand-preview-h" style={{ color: color(c.heading, c.primary), borderBottomColor: color(c.primary, c.heading) }}>{t("二、报价")}</div>
        <div className="brand-preview-p" style={{ color: color(c.text) }}>{t("正文按品牌色排，")}<span style={{ color: color(c.link, c.primary) ?? "#1f5d99" }}>{t("链接")}</span>{t("用链接色。")}</div>
        <div className="brand-preview-th" style={{ background: color(c.tint), borderBottomColor: color(c.primary), color: color(c.heading, c.primary) }}>{t("项目")}<span>{t("小计")}</span></div>
        <div className="brand-preview-foot">
          <span>{b.footer.showFolder ? t("项目") : ""}</span>
          <span>{b.footer.text ?? ""}</span>
          <span>{b.footer.showPageNumber ? "2 / 3" : ""}</span>
        </div>
      </div>
      {!b.enabled && <div className="hint">{t("还没有打开「导出 PDF 时套用品牌」。")}</div>}
    </div>
  );
}
