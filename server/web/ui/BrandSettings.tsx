// 设置页的「品牌」：导出 PDF 和「品牌」技能用的品牌色、字体、Logo、页眉页脚（settings.brand，各设备同步，见 src/notes/brand.ts）。
// 先在表单里改，点「保存品牌设置」才提交（整个品牌对象一起替换）。Logo 上传后只是存了文件（按内容哈希），保存时才写进设置。
// 「从品牌规范页导入」：读知识库的「品牌规范」页面（以前的做法）填进表单，Logo 列出页面里的图片，由用户指定哪个是浅色 / 深色背景用的。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Download, Plus, Trash2, Upload, X } from "lucide-react";
import { api, APIError, auth } from "../lib/api";
import { teamImageUrl } from "../lib/teamImage";
import { BrandAPI, availableBrands, brandPath, readCompanyGuidelines, type OrganizationBrand } from "../lib/brand";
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
interface Candidate { base?:string; id: string; path: string; use: LogoUse }

const slotLabel = (s: HeaderSlot): string => ({
  logo: t("Logo"), title: t("标题"), date: t("导出日期"), "title+date": t("标题 · 日期"), text: t("自定义文字"), none: t("不显示"),
})[s];
const SLOTS: HeaderSlot[] = ["logo", "title", "date", "title+date", "text", "none"];

const BrandScope = createContext("");

export function BrandSection() {
  const {state,apply,error} = useConfigState();
  const [orgs,setOrgs] = useState<Awaited<ReturnType<typeof availableBrands>>>([]);
  const [org,setOrg] = useState("");
  const [busy,setBusy] = useState(false);
  const [dirty,setDirty] = useState(false);
  const [message,setMessage] = useState("");
  const [failed,setFailed] = useState(false);
  const demoLocked = auth.demoReader;
  useEffect(()=>{
    let live=true;
    availableBrands().then(list=>{if(live)setOrgs(list)}).catch(e=>{
      if(live && (!(e instanceof APIError) || e.status!==404)) setFailed(true);
    });
    return ()=>{live=false};
  },[]);
  const selected = orgs.find(i=>i.id===org);
  const saved = state?.config.settings.defaultBrand ?? "auto";
  const usable = orgs.filter(i=>i.publication.rev && i.publication.allowPersonal);
  const changeDefault = async (value:string)=>{
    if (demoLocked) return;
    setBusy(true); setMessage("");
    try { await apply([{op:"settings",patch:{defaultBrand:value}}]); }
    catch(e) { setMessage(errorText(e)); }
    finally { setBusy(false); }
  };
  return <div className="section" id="brand">
    <div className="section-head"><h2>{t("品牌")}</h2></div>
    <div className="cal-settings brand-form">
      <label className="field"><span>{t("默认品牌模板")}</span>
        <select className="select" value={saved} disabled={!state || busy || dirty || demoLocked} title={demoLocked ? t("演示组织仅供查看") : undefined} onChange={e=>void changeDefault(e.target.value)}>
          <option value="auto">{t("自动（按文档归属）")}</option>
          <option value="personal">{t("个人品牌")}</option>
          {usable.map(i=><option key={i.id} value={i.id}>{i.name}</option>)}
          {saved.startsWith("o-") && !usable.some(i=>i.id===saved) && <option value={saved} disabled>{t("原品牌不可用")}</option>}
          <option value="none">{t("不使用品牌")}</option>
        </select>
      </label>
      <p className="cal-hint">{t("选择后自动保存。个人文档和品牌技能优先使用默认模板；选「自动」时用个人品牌，没有开启个人品牌时用所在组织发布的品牌（只有一个组织的品牌可用时）。企业文档遵循所属组织的品牌规则。")}</p>
      {orgs.length>0 && <label className="field"><span>{t("查看或管理品牌")}</span>
        <select className="select" value={org} disabled={busy || dirty} onChange={e=>setOrg(e.target.value)}>
          <option value="">{t("个人品牌")}</option>
          {orgs.map(i=><option key={i.id} value={i.id}>{i.name}</option>)}
        </select>
      </label>}
      {failed && <p className="error-text">{t("无法读取组织品牌")}</p>}
      {(message || error) && <p className="error-text">{message || error}</p>}
    </div>
    {state && <BrandScope.Provider value={org}>
      <BrandEditor key={org} org={org} publication={selected?.publication} personal={state.config.settings.brand}
        onDirty={setDirty} savePersonal={brand=>apply([{op:"settings",patch:{brand}}])}
        published={publication=>setOrgs(list=>list.map(i=>i.id===org?{...i,publication}:i))} />
    </BrandScope.Provider>}
  </div>;
}

function ReadOnlyLogoThumb({ label, value, dark }: { label: string; value: LogoRef; dark?: boolean }) {
  const url = useLogoURL(value);
  return (
    <div className="brand-readonly-logo">
      <div className={`brand-logo-preview sm${dark ? " dark" : ""}`}>
        {url ? <img src={url} alt={label} /> : <span>…</span>}
      </div>
      <small>{label}</small>
    </div>
  );
}

function BrandReadOnlySummary({ b }: { b: BrandConfig }) {
  const colorEntries: [string, string][] = (
    [
      [t("主色"), b.colors.primary],
      [t("标题"), b.colors.heading],
      [t("正文"), b.colors.text],
      [t("链接"), b.colors.link],
      [t("底纹"), b.colors.tint],
    ] as [string, string | undefined][]
  ).filter((x): x is [string, string] => !!x[1]);
  const accents = b.colors.accents ?? [];
  const headingFont = [
    b.fonts.heading?.latin || DEFAULT_BRAND_FONTS.heading.latin,
    b.fonts.heading?.cjk || DEFAULT_BRAND_FONTS.heading.cjk,
  ].join(" / ");
  const bodyFont = [
    b.fonts.body?.latin || DEFAULT_BRAND_FONTS.body.latin,
    b.fonts.body?.cjk || DEFAULT_BRAND_FONTS.body.cjk,
  ].join(" / ");

  return (
    <div className="list cal-settings-box brand-readonly">
      <div className="cal-settings">
        {b.company && (
          <div className="brand-readonly-row">
            <span className="muted">{t("公司全称")}</span>
            <strong>{b.company}</strong>
          </div>
        )}
        {(b.logo.light || b.logo.dark) && (
          <div className="brand-readonly-row">
            <span className="muted">Logo</span>
            <div className="brand-readonly-logos">
              {b.logo.light && <ReadOnlyLogoThumb label={t("浅色背景用")} value={b.logo.light} />}
              {b.logo.dark && <ReadOnlyLogoThumb label={t("深色背景用")} value={b.logo.dark} dark />}
            </div>
          </div>
        )}
        {(colorEntries.length > 0 || accents.length > 0) && (
          <div className="brand-readonly-row">
            <span className="muted">{t("颜色")}</span>
            <div className="brand-readonly-chips">
              {colorEntries.map(([name, hex]) => (
                <span key={name} className="chip brand-color-chip">
                  <i className="brand-swatch" style={{ background: `#${hex}` }} aria-hidden="true" />
                  {name} <span className="mono">#{hex}</span>
                </span>
              ))}
              {accents.map((hex, i) => (
                <span key={`accent-${i}`} className="chip brand-color-chip">
                  <i className="brand-swatch" style={{ background: `#${hex}` }} aria-hidden="true" />
                  {t("强调色 {n}", { n: i + 1 })} <span className="mono">#{hex}</span>
                </span>
              ))}
            </div>
          </div>
        )}
        <div className="brand-readonly-row">
          <span className="muted">{t("字体")}</span>
          <div className="brand-readonly-fonts">
            <span>{t("标题")}：{headingFont}</span>
            <span>{t("正文")}：{bodyFont}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function BrandEditor({org,publication,personal,onDirty,savePersonal,published}:{
  org:string;publication?:OrganizationBrand;personal:unknown;onDirty:(value:boolean)=>void;
  savePersonal:(brand:BrandConfig)=>Promise<void>;published:(value:OrganizationBrand)=>void;
}) {
  const base = useMemo(()=>normalizeBrand(publication ? publication.brand : personal),[publication,personal]);
  const [policy,setPolicy] = useState({allowPersonal:publication?.allowPersonal ?? true,required:publication?.required ?? false});
  const policyDirty = publication && (policy.allowPersonal!==publication.allowPersonal || policy.required!==publication.required);
  const [draft, setDraft] = useState<BrandConfig | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [hasInvalidColor, setHasInvalidColor] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const demoLocked = auth.demoReader;
  const demoTitle = demoLocked ? t("演示组织仅供查看") : undefined;
  /// 导入的结果就显示在导入按钮旁边（表单很长，底部的提示看不到）
  const [importMsg, setImportMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const b = draft ?? base;
  const dirty = !!policyDirty || draft !== null && JSON.stringify(normalizeBrand(draft)) !== JSON.stringify(base);
  useEffect(()=>onDirty(dirty || !!busy),[dirty,busy,onDirty]);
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
    if (hasInvalidColor || demoLocked) return;
    if (publication) {
      published(await api<OrganizationBrand>("PUT",brandPath(org),{rev:publication.rev,brand:normalizeBrand(b),...policy}));
    } else await savePersonal(normalizeBrand(b));
    setDraft(null);
    setNotice(org ? t("已发布到组织") : t("已保存，所有设备同步生效"));
  });
  const importPage = async () => {
    if (demoLocked) return;
    setBusy("import"); setImportMsg(null);
    try {
      const company = org ? await readCompanyGuidelines(org) : null;
      const all = company?.all ?? (await api<{ changes: NoteMeta[] }>("GET", "/notes?since=0")).changes.filter((n) => !n.deleted);
      const paths = all.map((n) => n.path);
      const page = company?.note?.path ?? findBrandPage(paths);
      const note = company ? company.note : all.find(n=>n.path===page);
      if (!page || !note) { setImportMsg({ text: t("知识库里没有「品牌规范」页面"), error: true }); return; }
      const name = page.replace(/\.md$/i, "");
      const r = importBrandPage(company?.content ?? (await NotesAPI.read(note.id)).content ?? "", paths, page);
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
        return n ? [{ base:company?.base, id: n.id, path: l.path, use: l.guess ?? "" as LogoUse }] : [];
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
    for (const c of list) if (c.use) {
      if (c.base) {
        const {bytes} = await api<{bytes:string}>("GET",c.base+"/file/"+c.id);
        picked[c.use] = await BrandAPI.upload(new Blob([Uint8Array.from(atob(bytes),v=>v.charCodeAt(0))]),c.path.split("/").pop()!,org);
      } else picked[c.use] = await BrandAPI.fromNote(c.id);
    }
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
    return {text:t("已保存的品牌：{list}。", { list: parts.join(t("，")) })};
  })();

  if (publication && !publication.canEdit) return publication.rev
    ? <><p className="cal-hint">{t("由组织管理员统一维护")}</p><BrandReadOnlySummary b={base} /><BrandPreview b={base} /></>
    : <p className="cal-hint">{t("组织尚未发布品牌")}</p>;
  return (
    <div>
      <div className="list cal-settings-box">
          <div className="cal-settings brand-form">
            {demoLocked && <p className="cal-hint">{t("演示组织仅供查看")}</p>}
            <Row label={t("自动模式下导出 PDF 时套用品牌")} hint={t("明确选择模板时优先使用所选模板。")}>
              <Toggle disabled={demoLocked} checked={policy.required || b.enabled} onChange={(v) => { if (!policy.required) up((x) => { x.enabled = v; }); }} />
            </Row>
            {publication && <>
              <Row label={t("允许成员在个人文档中使用")}><Toggle disabled={demoLocked} checked={policy.allowPersonal} onChange={v=>setPolicy({...policy,allowPersonal:v})}/></Row>
              <Row label={t("企业文档强制使用组织品牌")}><Toggle disabled={demoLocked} checked={policy.required} onChange={v=>setPolicy({...policy,required:v})}/></Row>
            </>}
            {!dirty && <p className="cal-hint">{savedSummary.text}</p>}
            <div className="cal-add">
              <button className="btn sm" disabled={!!busy || demoLocked} title={demoTitle} onClick={() => void importPage()}><Download size={13} />{busy === "import" ? t("正在导入…") : org ? t("从企业库品牌规范导入") : t("从品牌规范页导入")}</button>
              {importMsg && <span className={importMsg.error ? "error-text" : "hint"} role={importMsg.error ? "alert" : "status"}>{importMsg.text}</span>}
            </div>
            {candidates && <LogoCandidates list={candidates} onChange={setCandidates} busy={busy === "logos"} onApply={useCandidates} />}

            <h4>{t("颜色")}</h4>
            <ColorsEditor colors={b.colors} up={up} disabled={demoLocked} title={demoTitle} resetKey={resetKey} onHasInvalid={setHasInvalidColor} />

            <h4>{t("字体")}</h4>
            <FontsEditor fonts={b.fonts} up={up} disabled={demoLocked} title={demoTitle} />

            <h4>Logo</h4>
            <LogoSlot label={t("浅色背景用")} hint={t("印在 PDF 的白纸上、Word 页眉里")} value={b.logo.light} disabled={demoLocked} title={demoTitle} onChange={(r) => up((x) => { x.logo.light = r; })} />
            <LogoSlot dark label={t("深色背景用")} hint={t("通常是白色或反白版，「品牌」技能做深色封面时用")} value={b.logo.dark} disabled={demoLocked} title={demoTitle} onChange={(r) => up((x) => { x.logo.dark = r; })} />

            <h4>{t("页眉和页脚")}</h4>
            <HeaderFooterEditor b={b} up={up} disabled={demoLocked} />
            <BrandPreview b={b} />

            <h4>{t("公司")}</h4>
            <label className="field"><span>{t("公司全称")}</span>
              <input className="input" disabled={demoLocked} title={demoTitle} value={b.company ?? ""} onChange={(e) => up((x) => { x.company = e.target.value || undefined; })} />
            </label>
          </div>
      </div>
      <div className={`brand-save${dirty ? " dirty" : ""}`}>
        {dirty && <span className="hint">{t("有修改还没保存")}</span>}
        <button className="btn primary" disabled={!dirty || !!busy || hasInvalidColor || demoLocked} title={demoTitle} onClick={save}>{busy === "save" ? t("正在保存…") : org ? t("保存并发布到组织") : t("保存品牌设置")}</button>
        {(dirty || hasInvalidColor) && <button className="btn ghost" disabled={demoLocked} title={demoTitle} onClick={() => { setDraft(null); setPolicy({allowPersonal:publication?.allowPersonal ?? true,required:publication?.required ?? false}); setCandidates(null); setImportMsg(null); setResetKey((n) => n + 1); }}>{t("放弃修改")}</button>}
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
function ColorField({ label, value, disabled, title, resetKey, onChange, onInvalidChange }: {
  label: string; value?: string; disabled?: boolean; title?: string; resetKey: number;
  onChange: (v: string | undefined) => void;
  onInvalidChange: (invalid: boolean) => void;
}) {
  const [text, setText] = useState(value ?? "");
  useEffect(() => { setText(value ?? ""); }, [value, resetKey]);
  const invalid = text.trim() !== "" && !hexColor(text);
  useEffect(() => { onInvalidChange(invalid); }, [invalid, onInvalidChange]);
  return (
    <label className="field brand-color">
      <span>{label}</span>
      <div className="brand-color-row">
        <input type="color" aria-label={label} disabled={disabled} title={title} value={`#${value ?? "FFFFFF"}`} className={value ? "" : "unset"} onChange={(e) => {
          const hex = e.target.value.slice(1).toUpperCase();
          setText(hex);
          onChange(hex);
        }} />
        <input className="input mono" disabled={disabled} title={title} aria-invalid={invalid || undefined} value={text} placeholder={t("未设置")} spellCheck={false} onChange={(e) => {
          setText(e.target.value);
          const h = hexColor(e.target.value);
          if (h) onChange(h); else if (!e.target.value.trim()) onChange(undefined);
        }} />
      </div>
      {invalid && <span className="error-text" role="alert">{t("请输入 6 位十六进制色值，如 1D50A2")}</span>}
    </label>
  );
}

function ColorsEditor({ colors, up, disabled, title, resetKey, onHasInvalid }: {
  colors: BrandColors; up: Up; disabled?: boolean; title?: string; resetKey: number;
  onHasInvalid: (hasInvalid: boolean) => void;
}) {
  const fields: [keyof Omit<BrandColors, "accents">, string][] = [
    ["primary", t("主色（标题下的线、表头、引用）")], ["heading", t("标题颜色")], ["text", t("正文颜色")], ["link", t("链接颜色")], ["tint", t("浅色底纹（表头、引用的底色）")],
  ];
  const [invalidMap, setInvalidMap] = useState<Record<string, boolean>>({});
  const setFieldInvalid = useCallback((k: string, bad: boolean) => {
    setInvalidMap((prev) => (prev[k] === bad ? prev : { ...prev, [k]: bad }));
  }, []);
  const invalidHandlers = useMemo(() => ({
    primary: (bad: boolean) => setFieldInvalid("primary", bad),
    heading: (bad: boolean) => setFieldInvalid("heading", bad),
    text: (bad: boolean) => setFieldInvalid("text", bad),
    link: (bad: boolean) => setFieldInvalid("link", bad),
    tint: (bad: boolean) => setFieldInvalid("tint", bad),
  }), [setFieldInvalid]);
  useEffect(() => {
    onHasInvalid(Object.values(invalidMap).some(Boolean));
  }, [invalidMap, onHasInvalid]);
  const accents = colors.accents ?? [];
  const setAccents = (a: string[]) => up((x) => { x.colors.accents = a.length ? a : undefined; });
  return (
    <>
      <div className="brand-grid">
        {fields.map(([k, label]) => (
          <ColorField key={k} label={label} value={colors[k]} disabled={disabled} title={title} resetKey={resetKey}
            onInvalidChange={invalidHandlers[k]}
            onChange={(v) => up((x) => { x.colors[k] = v; })} />
        ))}
      </div>
      <div className="field"><span>{t("强调色（图表按这个顺序用，最多 6 个）")}</span>
        <div className="brand-accents">
          {accents.map((c, i) => (
            <span key={i} className="brand-accent">
              <input type="color" disabled={disabled} title={title} aria-label={t("强调色 {n}", { n: i + 1 })} value={`#${c}`} onChange={(e) => setAccents(accents.map((x, j) => (j === i ? e.target.value.slice(1).toUpperCase() : x)))} />
              <button className="icon-btn" disabled={disabled} title={title ?? t("删除")} aria-label={t("删除")} onClick={() => setAccents(accents.filter((_, j) => j !== i))}><X size={12} /></button>
            </span>
          ))}
          {accents.length < 6 && <button className="btn sm" disabled={disabled} title={title} onClick={() => setAccents([...accents, colors.primary ?? "1E3A5F"])}><Plus size={13} />{t("添加")}</button>}
        </div>
      </div>
    </>
  );
}

function FontsEditor({ fonts, up, disabled, title }: { fonts: BrandConfig["fonts"]; up: Up; disabled?: boolean; title?: string }) {
  const field = (which: "heading" | "body", k: keyof BrandFont, label: string, placeholder: string) => (
    <label className="field"><span>{label}</span>
      <input className="input" disabled={disabled} title={title} value={fonts[which]?.[k] ?? ""} placeholder={placeholder} onChange={(e) => up((x) => {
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
  const org = useContext(BrandScope);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setUrl(null);
    if (ref) BrandAPI.logoURL(ref,org).then((u) => { if (live) setUrl(u); }).catch(() => undefined);
    return () => { live = false; };
  }, [ref?.hash,org]); // eslint-disable-line react-hooks/exhaustive-deps
  return url;
}

function LogoSlot({ label, hint, value, dark, disabled, title, onChange }: { label: string; hint: string; value?: LogoRef; dark?: boolean; disabled?: boolean; title?: string; onChange: (r: LogoRef | undefined) => void }) {
  const org = useContext(BrandScope);
  const url = useLogoURL(value);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pick = async (f: File | undefined) => {
    if (input.current) input.current.value = "";
    if (!f || disabled) return;
    setBusy(true); setError(null);
    try { onChange(await BrandAPI.upload(f, f.name,org)); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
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
        <button className="btn sm" disabled={busy || disabled} title={title} onClick={() => input.current?.click()}><Upload size={13} />{busy ? t("正在上传…") : value ? t("更换") : t("上传")}</button>
        {value && <button className="icon-btn" disabled={disabled} title={title ?? t("删除")} aria-label={t("删除")} onClick={() => onChange(undefined)}><Trash2 size={15} /></button>}
        <input ref={input} type="file" hidden disabled={disabled} accept=".png,.jpg,.jpeg,.webp,.svg,image/png,image/jpeg,image/webp,image/svg+xml" onChange={(e) => void pick(e.target.files?.[0])} />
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
          <CandidateThumb candidate={c} dark={c.use === "dark"} />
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

function CandidateThumb({ candidate, dark }: { candidate: Candidate; dark: boolean }) {
  const {id,path,base}=candidate;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    (base ? teamImageUrl(base,id,path) : NotesAPI.rawURL(id)).then((u) => { if (live) setUrl(u); }).catch(() => undefined);
    return () => { live = false; };
  }, [id,base,path]);
  return <div className={`brand-logo-preview sm${dark ? " dark" : ""}`}>{url && <img src={url} alt="" />}</div>;
}

function HeaderFooterEditor({ b, up, disabled }: { b: BrandConfig; up: Up; disabled?: boolean }) {
  const select = (side: "left" | "right", label: string) => (
    <label className="field"><span>{label}</span>
      <select className="select" disabled={disabled} value={b.header[side]} onChange={(e) => up((x) => { x.header[side] = e.target.value as HeaderSlot; })}>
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
        <input className="input" disabled={disabled} value={b.header.text ?? ""} onChange={(e) => up((x) => { x.header.text = e.target.value || undefined; })} />
      </label>}
      <Row label={t("第一页也显示页眉")} hint={t("默认从第二页开始；第一页标题上面放大的 Logo（有浅色背景用的 Logo 时）。")}>
        <Toggle disabled={disabled} checked={b.header.firstPage} onChange={(v) => up((x) => { x.header.firstPage = v; })} />
      </Row>
      <label className="field"><span>{t("页脚文字（页脚中间）")}</span>
        <input className="input" disabled={disabled} value={b.footer.text ?? ""} placeholder={t("例如「内部资料，请勿外传」")} onChange={(e) => up((x) => { x.footer.text = e.target.value || undefined; })} />
      </label>
      <Row label={t("页脚左边显示文件夹")}><Toggle disabled={disabled} checked={b.footer.showFolder} onChange={(v) => up((x) => { x.footer.showFolder = v; })} /></Row>
      <Row label={t("页脚右边显示页码")}><Toggle disabled={disabled} checked={b.footer.showPageNumber} onChange={(v) => up((x) => { x.footer.showPageNumber = v; })} /></Row>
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
