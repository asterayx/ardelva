import { useEffect, useState } from "react";
import { BookOpen, Download, FileCheck2, ExternalLink } from "lucide-react";
import catalog from "../../src/org/knowledgeCatalog.json";
import { api } from "../lib/api";
import { t } from "../lib/i18n";
import { askConfirm, errorText, formatTime } from "./common";

export type OfficialAction = "prepare" | "publish" | "disable" | "discard";
export type OfficialSource = {
  id: string; damaged?: boolean; current: string | null; assets: number; revision: string;
  review: null | { digest: string; basis: string; date: string; files: string[] };
};
export function officialLabel(action: OfficialAction) {
  return { prepare: t("下载并转换"), publish: t("确认安装"), disable: t("停用来源"), discard: t("放弃待审版") }[action];
}

type Props = {
  item: OfficialSource; path: string; locked: boolean;
  run: (action: OfficialAction, body: Record<string, unknown>) => Promise<void>;
};
function ReviewFile({ item, path }: Pick<Props, "item" | "path">) {
  const review = item.review!;
  const [file, select] = useState("Guide.md");
  const [zoom, setZoom] = useState(false);
  const [content, setContent] = useState<{ text?: string; base64?: string }>();
  const [error, setError] = useState("");
  const { id, revision } = item;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setContent(undefined);
    setError("");
    api<{ text?: string; base64?: string }>("POST", path, {
      action: "preview", source: id, revision, file, confirm: review.digest,
    }, { signal, cache: "no-store" }).then(data => {
      if (!signal.aborted) setContent(data);
    }).catch(e => { if (!signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, [id, path, revision, file, review.digest]);
  const mime = file.endsWith(".svg") ? "image/svg+xml" : file.endsWith(".png") ? "image/png" : "image/jpeg";
  return <div className="km-preview">
    <label>{t("审阅文件")} · {review.files.length}
      <select value={file} onChange={e => { setZoom(false); setContent(undefined); select(e.target.value); }}>
        {review.files.map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    {error ? <p role="alert" className="error-text">{error}</p> : !content ? <p>{t("正在载入…")}</p> :
      content.base64 ? file === "handbook.pdf"
        ? <a download="handbook.pdf" href={"data:application/pdf;base64," + content.base64}>{t("下载原版 PDF")}</a>
        : <div className="km-image">
          <button className="btn sm" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>{zoom ? t("缩小") : t("放大")}</button>
          <div tabIndex={0}><img alt={file} data-zoom={zoom} src={"data:" + mime + ";base64," + content.base64}/></div>
        </div> :
      <pre tabIndex={0}>{content.text}</pre>}
  </div>;
}

export function OfficialKnowledge({ item, path, locked, run }: Props) {
  const { id, current, review, revision } = item;
  const source = catalog.sources.find(s => s.id === id)!;
  const [open, expand] = useState(!!review || !!item.damaged);
  const [basis, setBasis] = useState("");
  const [accepted, accept] = useState(false);
  const [reviewed, check] = useState(false);
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,95}$/.test(basis);
  const submit = async (action: OfficialAction) => {
    const confirm = action === "disable" ? current : review?.digest;
    if (action !== "prepare" && !await askConfirm(officialLabel(action) + " · " + source.name, {
      body: action === "disable" ? t("停用后，成员无法再从原路径访问正文和附件。历史记录和备份仍需单独管理。") :
        action === "discard" ? t("删除这次下载的待审文件，已安装版本不变。") :
        t("将按已审阅的清单发布，组织成员可阅读正文和附件。"),
      danger: action !== "publish", confirm: officialLabel(action),
    })) return;
    await run(action, { source: id, revision, confirm, authorized: accepted, reviewed, basis: review?.basis ?? basis });
  };
  return <article className="km-official">
    <button className="km-toggle" aria-expanded={open} onClick={() => expand(!open)}>
      <BookOpen size={17}/><strong>{id} · {source.name}</strong>
      <span className="km-state">{item.damaged ? t("文件损坏") : review ? t("待审核") : current ? t("已安装") : t("未启用")}</span>
      <span aria-hidden="true">{open ? "−" : "+"}</span>
    </button>
    {open && <div className="km-body">
      <p>{id === "M05" ? t("完整手册、原版 PDF 和 75 张图片。请核实第三方图表、照片和标识的使用范围，保留署名。") :
        t("精选 13 篇文章及配图。请取得覆盖正文和图示的专项许可或书面授权。Learn 通用条款不足。")}</p>
      <div className="km-inline">
        <a href={source.source_url} target="_blank" rel="noreferrer">{t("官方来源")} <ExternalLink size={12}/></a>
        {source.terms?.map((url, i) => <a key={url} href={url} target="_blank" rel="noreferrer">
          {t("使用条款")} {source.terms!.length > 1 ? i + 1 : ""} <ExternalLink size={12}/></a>)}
      </div>
      {current && <div className="km-inline">
        <span title={current}>{t("当前版本")} · {current.slice(0, 12)} · {item.assets} {t("项资产")}</span>
        <button className="btn sm ghost" disabled={locked} onClick={() => void submit("disable")}>{officialLabel("disable")}</button>
      </div>}
      {item.damaged ? <>
        <p className="error-text">{t("待审清单损坏。请放弃待审版后重新下载。")}</p>
        <button className="btn sm" disabled={locked} onClick={() => void submit("discard")}>{officialLabel("discard")}</button>
      </> : review ? <>
        <p>{t("授权记录编号")} · {review.basis} · {formatTime(Date.parse(review.date))}<br/>
          SHA-256 · <code>{review.digest}</code></p>
        <ReviewFile item={item} path={path}/>
        <label><input type="checkbox" disabled={locked} checked={reviewed} onChange={e => check(e.target.checked)}/>
          {t("已核对正文、图表、出处和清单，确认此版本可供组织内部使用。")}</label>
        <div className="km-inline">
          <button className="btn sm primary" disabled={locked || !reviewed} onClick={() => void submit("publish")}>
            <FileCheck2 size={15}/>{officialLabel("publish")}</button>
          <button className="btn sm" disabled={locked} onClick={() => void submit("discard")}>{officialLabel("discard")}</button>
        </div>
      </> : <>
        <label>{t("授权记录编号")}
          <input type="text" autoComplete="off" value={basis} maxLength={96} disabled={locked}
            onChange={e => setBasis(e.target.value.trim())} aria-invalid={!!basis && !valid}/>
        </label>
        <small>{t("填写可追溯的非敏感编号，3 至 96 位，英文字母或数字开头，可含点、下划线和连字符。编号会写入审计记录。")}</small>
        <label><input type="checkbox" disabled={locked} checked={accepted} onChange={e => accept(e.target.checked)}/>
          {t("已确认有权下载、转换、保存并在组织内部共享本来源的图文。")}</label>
        <button className="btn sm" disabled={locked || !accepted || !valid} onClick={() => void submit("prepare")}>
          <Download size={15}/>{current ? t("准备更新版") : officialLabel("prepare")}</button>
      </>}
    </div>}
  </article>;
}
