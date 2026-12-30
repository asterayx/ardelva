// 助理对话页右侧的「本对话文件」面板：上半部列出本会话的文件，下半部复用现有能力预览选中文件。
// 宽度与知识库主页面上的助理面板（.agent-panel）保持一致。
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft, ChevronRight, Download, ExternalLink, File as FileIcon, FileSpreadsheet,
  FileText, Files, Film, Globe, Image as ImageIcon, Maximize2, Minimize2, Minus, Music,
  Plus, Presentation, Search, X,
} from "lucide-react";
import { API, openBlob, previewType, saveBlob } from "../lib/api";
import { filePreviewKind, type NamedFile, type PreviewKind } from "../lib/chatFiles";
import { openBlobReader, type Reader } from "../lib/documentReader";
import { t } from "../lib/i18n";
import { Markdown, MarkdownFiles, MarkdownHost } from "../markdown/Markdown";
import { MarkdownFileModal, READER, type ChatFile } from "./ChatFiles";
import { HtmlFrame, HtmlViewer } from "./HtmlPreview";
import { AuthImage, Lightbox, errorText, formatSize, toast, useEscape } from "./common";
import "./notes/documentPreview.css";

const SHEET_RE = /\.(xlsx?|csv|tsv)$/i;
const MAX_TEXT_PREVIEW = 1_000_000;
const MAX_HTML_PREVIEW = 5_000_000;

function fileIcon(file: ChatFile): ReactNode {
  const kind = filePreviewKind(file.filename, file.mimeType);
  if (kind === "image") return <ImageIcon size={15} strokeWidth={1.7} />;
  if (kind === "html") return <Globe size={15} strokeWidth={1.7} />;
  if (SHEET_RE.test(file.filename)) return <FileSpreadsheet size={15} strokeWidth={1.7} />;
  if (/\.pptx?$/i.test(file.filename)) return <Presentation size={15} strokeWidth={1.7} />;
  if (kind === "video") return <Film size={15} strokeWidth={1.7} />;
  if (kind === "audio") return <Music size={15} strokeWidth={1.7} />;
  if (kind === "markdown" || kind === "document" || kind === "office" || kind === "text") {
    return <FileText size={15} strokeWidth={1.7} />;
  }
  return <FileIcon size={15} strokeWidth={1.7} />;
}

export const ConversationFilesPane = memo(function ConversationFilesPane({
  files,
  selectedId,
  onSelect,
  onClose,
}: {
  files: ChatFile[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const [full, setFull] = useState(false);
  const [zoom, setZoom] = useState<string | null>(null);
  const [ownedZoom, setOwnedZoom] = useState<string | null>(null);
  const [mdModal, setMdModal] = useState<ChatFile | null>(null);
  const [htmlModal, setHtmlModal] = useState<{ title: string; html: string; file: ChatFile } | null>(null);
  const [docExpanded, setDocExpanded] = useState(false);

  // 最新产生/上传的文件排在最前面
  const ordered = useMemo(() => [...files].reverse(), [files]);
  const selected = useMemo(
    () => (selectedId ? ordered.find((f) => f.id === selectedId) : undefined) ?? ordered[0] ?? null,
    [ordered, selectedId],
  );

  // 切文件时关闭文档全屏
  useEffect(() => { setDocExpanded(false); }, [selected?.id]);

  // 给预览里的 Markdown 提供同会话文件上下文（内嵌图片原位显示、文件链接切到该文件）
  const openCachedZoom = (url: string) => { setOwnedZoom(null); setZoom(url); };
  const closeZoom = () => { setOwnedZoom(null); setZoom(null); };
  useEffect(() => () => { if (ownedZoom) URL.revokeObjectURL(ownedZoom); }, [ownedZoom]);

  const mdHost = useMemo(() => ({
    files,
    open: (f: NamedFile) => { onSelect(f.id); },
    image: (f: NamedFile, alt: string) => <AuthImage k={(f as ChatFile).remoteKey} alt={alt || f.filename} onClick={openCachedZoom} />,
  }), [files, onSelect]);

  const download = (f: ChatFile) => {
    void API.blob(f.remoteKey).then((b) => saveBlob(b, f.filename), (e) => toast(errorText(e)));
  };

  const kind = selected ? filePreviewKind(selected.filename, selected.mimeType) : "unsupported";
  const canOpenExternal = selected ? !!previewType(selected.mimeType ?? "", selected.filename) : false;

  const openFull = () => {
    if (!selected) return;
    if (kind === "markdown") { setMdModal(selected); return; }
    if (kind === "document") { setDocExpanded(true); return; }
    if (kind === "html") {
      void API.blob(selected.remoteKey).then((b) => b.text()).then(
        (html) => setHtmlModal({ title: selected.filename, html, file: selected }),
        (e) => toast(errorText(e)),
      );
      return;
    }
    if (kind === "image") {
      void API.blob(selected.remoteKey).then((b) => {
        const url = URL.createObjectURL(/\.svg$/i.test(selected.filename) ? new Blob([b], { type: "image/svg+xml" }) : b);
        setOwnedZoom(url);
        setZoom(url);
      }, (e) => toast(errorText(e)));
      return;
    }
    if (canOpenExternal) {
      void API.blob(selected.remoteKey).then((b) => openBlob(b, selected.filename), (e) => toast(errorText(e)));
    }
  };

  return (
    <aside className={`conv-files-pane ${full ? "full" : ""}`} aria-label={t("本对话文件")}>
      <div className="conv-files-head">
        <Files size={15} strokeWidth={1.75} />
        <span className="conv-files-title">
          <span>{t("本对话文件")}</span>
          {files.length > 0 && <small>{files.length}</small>}
        </span>
        <button
          className="icon-btn sm mobile-only"
          onClick={() => setFull((v) => !v)}
          title={full ? t("收成半屏") : t("展开")}
          aria-label={full ? t("收成半屏") : t("展开")}
        >
          {full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button className="icon-btn sm" onClick={onClose} title={t("关闭")} aria-label={t("关闭文件面板")}>
          <X size={15} />
        </button>
      </div>

      {ordered.length === 0 ? (
        <div className="conv-files-empty">
          <Files size={26} strokeWidth={1.5} />
          <p>{t("本对话还没有文件")}</p>
          <small>{t("上传附件或让助理生成文档后，会显示在这里。")}</small>
        </div>
      ) : (
        <>
          <div className="conv-files-list" role="listbox" aria-label={t("本对话文件")}>
            {ordered.map((f) => {
              const active = selected?.id === f.id;
              const detail = f.size != null ? formatSize(f.size) : (f.summary || "");
              return (
                <button
                  key={f.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`conv-file-item ${active ? "active" : ""}`}
                  onClick={() => onSelect(f.id)}
                  title={f.filename}
                >
                  <span className="conv-file-icon">{fileIcon(f)}</span>
                  <span className="conv-file-info">
                    <span className="conv-file-name">{f.filename}</span>
                    <span className="conv-file-meta">
                      {f.source === "attachment" ? t("附件") : t("生成")}
                      {detail ? ` · ${detail}` : ""}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {selected && (
            <section className="conv-files-preview" aria-label={t("文件预览")}>
              <div className="conv-files-preview-head">
                <span className="conv-files-preview-name" title={selected.filename}>{selected.filename}</span>
                {(kind === "markdown" || kind === "html" || kind === "image" || kind === "document" || canOpenExternal) && (
                  <button
                    className="icon-btn sm"
                    onClick={openFull}
                    title={kind === "markdown" || kind === "html" || kind === "image" || kind === "document" ? t("全屏") : t("在新标签页打开")}
                    aria-label={kind === "markdown" || kind === "html" || kind === "image" || kind === "document" ? t("全屏") : t("在新标签页打开")}
                  >
                    {kind === "markdown" || kind === "html" || kind === "image" || kind === "document"
                      ? <Maximize2 size={14} />
                      : <ExternalLink size={14} />}
                  </button>
                )}
                <button
                  className="icon-btn sm"
                  onClick={() => download(selected)}
                  title={t("下载")}
                  aria-label={t("下载")}
                >
                  <Download size={14} />
                </button>
              </div>

              <div className={`conv-files-preview-body ${kind === "html" ? "is-html" : ""}`}>
                <MarkdownFiles.Provider value={mdHost}>
                  <FilePreviewBody
                    key={selected.id}
                    file={selected}
                    kind={kind}
                    onZoom={openCachedZoom}
                    onDownload={() => download(selected)}
                    docExpanded={docExpanded}
                    onDocExpand={setDocExpanded}
                  />
                </MarkdownFiles.Provider>
              </div>
            </section>
          )}
        </>
      )}

      {mdModal && (
        <MarkdownFiles.Provider value={mdHost}>
          <MarkdownFileModal file={mdModal} onClose={() => setMdModal(null)} />
        </MarkdownFiles.Provider>
      )}
      {htmlModal && (
        <HtmlViewer
          html={htmlModal.html}
          title={htmlModal.title}
          onClose={() => setHtmlModal(null)}
          onDownload={() => download(htmlModal.file)}
        />
      )}
      {zoom && <Lightbox url={zoom} onClose={closeZoom} />}
    </aside>
  );
});

function FilePreviewBody({
  file,
  kind,
  onZoom,
  onDownload,
  docExpanded,
  onDocExpand,
}: {
  file: ChatFile;
  kind: PreviewKind;
  onZoom: (url: string) => void;
  onDownload: () => void;
  docExpanded: boolean;
  onDocExpand: (v: boolean) => void;
}) {
  if (kind === "image") {
    return (
      <div className="conv-file-img">
        <AuthImage k={file.remoteKey} alt={file.filename} onClick={onZoom} />
      </div>
    );
  }
  if (kind === "markdown") return <MarkdownBody file={file} />;
  if (kind === "html") return <HtmlBody file={file} onDownload={onDownload} />;
  if (kind === "document") return <BlobDocumentPreview file={file} expanded={docExpanded} expand={onDocExpand} />;
  if (kind === "office") return <OfficeBody file={file} onDownload={onDownload} />;
  if (kind === "audio" || kind === "video") return <MediaBody file={file} kind={kind} />;
  if (kind === "text") return <TextBody file={file} />;
  return (
    <div className="conv-file-unsupported">
      {fileIcon(file)}
      <p>{t("暂不支持预览此文件")}</p>
      {file.size != null && <small>{formatSize(file.size)}</small>}
      <button className="btn sm primary" onClick={onDownload}><Download size={14} />{t("下载")}</button>
    </div>
  );
}

function MarkdownBody({ file }: { file: ChatFile }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    API.blob(file.remoteKey).then((b) => b.text()).then(
      (s) => { if (live) setText(s); },
      (e) => { if (live) setError(errorText(e)); },
    );
    return () => { live = false; };
  }, [file.remoteKey]);
  if (error) return <p className="error-text conv-file-pad" role="alert">{error}</p>;
  if (text === null) return <div className="working conv-file-pad"><i />{t("正在加载…")}</div>;
  return (
    <div className="conv-file-md md-file">
      <MarkdownHost.Provider value={READER}><Markdown text={text} /></MarkdownHost.Provider>
    </div>
  );
}

function HtmlBody({ file, onDownload }: { file: ChatFile; onDownload: () => void }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState("");
  const tooLarge = (file.size ?? 0) > MAX_HTML_PREVIEW;
  useEffect(() => {
    if (tooLarge) return;
    let live = true;
    API.blob(file.remoteKey).then((b) => b.text()).then(
      (s) => { if (live) setHtml(s); },
      (e) => { if (live) setError(errorText(e)); },
    );
    return () => { live = false; };
  }, [file.remoteKey, tooLarge]);
  if (tooLarge) {
    return (
      <div className="conv-file-unsupported">
        <Globe size={24} strokeWidth={1.5} />
        <p>{t("文件过大，请下载后查看")}</p>
        <button className="btn sm primary" onClick={onDownload}><Download size={14} />{t("下载")}</button>
      </div>
    );
  }
  if (error) return <p className="error-text conv-file-pad" role="alert">{error}</p>;
  if (html === null) return <div className="working conv-file-pad"><i />{t("正在加载…")}</div>;
  return <HtmlFrame html={html} title={file.filename} height="100%" />;
}

function OfficeBody({ file, onDownload }: { file: ChatFile; onDownload: () => void }) {
  const [md, setMd] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    const ext = file.filename.split(".").pop()?.toLowerCase() ?? "";
    Promise.all([API.blob(file.remoteKey).then((b) => b.arrayBuffer()), import("../../src/attach/office")])
      .then(async ([buf, { officeToMarkdown }]) => {
        const { out } = await officeToMarkdown(new Uint8Array(buf), ext);
        if (live) setMd(out.markdown);
      })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [file.remoteKey, file.filename]);
  if (error) {
    return (
      <div className="conv-file-unsupported">
        <p className="error-text" role="alert">{t("无法预览，请下载原件查看")}</p>
        <button className="btn sm primary" onClick={onDownload}><Download size={14} />{t("下载")}</button>
      </div>
    );
  }
  if (md === null) return <div className="working conv-file-pad"><i />{t("正在打开文档…")}</div>;
  if (!md.trim()) {
    return (
      <div className="conv-file-unsupported">
        <p>{t("未提取到文字，请查看原文")}</p>
        <button className="btn sm primary" onClick={onDownload}><Download size={14} />{t("下载")}</button>
      </div>
    );
  }
  return (
    <div className="conv-file-md md-file">
      <MarkdownHost.Provider value={READER}><Markdown text={md} /></MarkdownHost.Provider>
    </div>
  );
}

function MediaBody({ file, kind }: { file: ChatFile; kind: "audio" | "video" }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    let objectUrl: string | null = null;
    API.blob(file.remoteKey).then((b) => {
      if (!live) return;
      const type = previewType(b.type, file.filename);
      objectUrl = URL.createObjectURL(type && b.type !== type ? new Blob([b], { type }) : b);
      setUrl(objectUrl);
    }, (e) => { if (live) setError(errorText(e)); });
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [file.remoteKey, file.filename]);
  if (error) return <p className="error-text conv-file-pad" role="alert">{error}</p>;
  if (!url) return <div className="working conv-file-pad"><i />{t("正在加载…")}</div>;
  return (
    <div className="conv-file-media">
      {kind === "audio" ? <audio controls src={url} /> : <video controls src={url} />}
    </div>
  );
}

function TextBody({ file }: { file: ChatFile }) {
  const [text, setText] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    API.blob(file.remoteKey).then((b) => {
      const slice = b.size > MAX_TEXT_PREVIEW ? b.slice(0, MAX_TEXT_PREVIEW) : b;
      return slice.text().then((s) => ({ s, cut: b.size > MAX_TEXT_PREVIEW }));
    }).then(
      ({ s, cut }) => { if (live) { setText(s); setTruncated(cut); } },
      (e) => { if (live) setError(errorText(e)); },
    );
    return () => { live = false; };
  }, [file.remoteKey]);
  if (error) return <p className="error-text conv-file-pad" role="alert">{error}</p>;
  if (text === null) return <div className="working conv-file-pad"><i />{t("正在加载…")}</div>;
  return (
    <div className="conv-file-text-wrap">
      <pre className="conv-file-text">{text}</pre>
      {truncated && <p className="conv-file-truncated">{t("内容较长，仅预览前部分，完整内容请下载查看。")}</p>}
    </div>
  );
}

/// 复用 documentReader（PDF / PPT / PPTX）在右侧栏下半部逐页预览
function BlobDocumentPreview({
  file,
  expanded,
  expand,
}: {
  file: ChatFile;
  expanded: boolean;
  expand: (v: boolean) => void;
}) {
  const [reader, setReader] = useState<Reader>();
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [scanned, setScanned] = useState(0);
  const [hits, setHits] = useState<number[]>();
  const [attempt, retry] = useState(0);
  const stage = useRef<HTMLDivElement>(null);
  const start = useRef(0);

  useEffect(() => {
    let stopped = false;
    let live: Reader | undefined;
    setFailed(false);
    setReader(undefined);
    setPage(1);
    setZoom(1);
    const opening = new AbortController();
    openBlobReader(file.filename, async () => (await API.blob(file.remoteKey)).arrayBuffer(), opening).then((doc) => {
      if (stopped) doc.close();
      else { live = doc; setReader(doc); }
    }).catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; opening.abort(); live?.close(); };
  }, [file.remoteKey, file.filename, attempt]);

  useEffect(() => {
    const host = stage.current;
    if (!host || !reader) return;
    if (page > reader.count) { setPage(1); return; }
    let stopped = false;
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-label", t("第 {n} 页", { n: page }));
    const slide = document.createElement("div");
    slide.className = "doc-slide";
    const pptx = /\.pptx$/i.test(file.filename);
    if (pptx) host.replaceChildren(slide);
    else host.replaceChildren();
    setFailed(false);
    const render = new AbortController();
    reader.draw(page - 1, canvas, slide, render.signal).then(() => {
      if (!stopped) { if (!pptx) host.replaceChildren(canvas); host.scrollTo(0, 0); }
    }).catch(() => { if (!stopped) setFailed(true); });
    return () => { stopped = true; render.abort(); canvas.width = canvas.height = 0; };
  }, [reader, page, expanded, file.filename]);

  useEffect(() => {
    setHits(undefined); setScanned(0);
    if (!reader || !query.trim() || !search) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const matches: number[] = [];
      for (let i = 0; i < reader.count && !cancelled; i++) {
        const text = await reader.text(i).catch(() => "");
        if (!cancelled && i % 5 === 0) setScanned(i + 1);
        if (text.replace(/\s/g, "").toLowerCase().includes(query.replace(/\s/g, "").toLowerCase())) matches.push(i + 1);
      }
      if (!cancelled) setHits(matches);
    }, 320);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [reader, query, search]);

  useEscape(() => expand(false), expanded);
  useEffect(() => {
    if (!expanded) return;
    const key = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.key === "ArrowLeft" && page > 1) setPage(page - 1);
      if (e.key === "ArrowRight" && reader && page < reader.count) setPage(page + 1);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [expanded, page, reader]);

  const btn = (label: string, icon: ReactNode, action: () => void, disabled = false) => (
    <button type="button" disabled={disabled} title={label} aria-label={label} onClick={action}>{icon}</button>
  );

  const view = (
    <section className={`doc-reader conv-doc-reader${expanded ? " expanded" : ""}`}>
      <div
        ref={stage}
        className={`doc-stage${zoom > 1 ? " zoomed" : ""}`}
        style={{ "--zoom": zoom } as CSSProperties}
        onTouchStart={(e) => { start.current = e.touches[0].clientX; }}
        onTouchEnd={(e) => {
          const dx = e.changedTouches[0].clientX - start.current;
          if (zoom === 1 && reader && Math.abs(dx) > 65) setPage(Math.max(1, Math.min(reader.count, page + (dx > 0 ? -1 : 1))));
        }}
      />
      {failed ? (
        <div role="alert" className="conv-file-pad">
          {t("无法预览，请下载原件查看")}{" "}
          <button type="button" className="btn sm" onClick={() => { setReader(undefined); retry(attempt + 1); }}>{t("重试")}</button>
        </div>
      ) : !reader && <div className="working conv-file-pad"><i />{t("正在打开文档…")}</div>}
      <div className="doc-bar">
        {btn(t("上一页"), <ChevronLeft />, () => setPage(page - 1), page <= 1)}
        <span aria-live="polite">{`${page} / ${reader?.count ?? "…"}`}</span>
        {btn(t("下一页"), <ChevronRight />, () => setPage(page + 1), !reader || page >= reader.count)}
        {btn(t("缩小"), <Minus />, () => setZoom(zoom - 0.5), zoom <= 1)}
        {btn(t("放大"), <Plus />, () => setZoom(zoom + 0.5), zoom >= 3)}
        {btn(t("搜索"), <Search />, () => setSearch(!search))}
        {btn(expanded ? t("退出全屏") : t("全屏"), expanded ? <Minimize2 /> : <Maximize2 />, () => expand(!expanded))}
      </div>
      {search && (
        <div className="doc-search">
          <input autoFocus value={query} placeholder={t("搜索文档")} onChange={(e) => setQuery(e.target.value)} />
          {hits?.map((n) => <button type="button" key={n} onClick={() => setPage(n)}>{t("第 {n} 页", { n })}</button>)}
          {query.trim() && (!hits ? `${scanned} / ${reader?.count ?? "…"}` : !hits.length ? t("未找到匹配内容") : null)}
        </div>
      )}
    </section>
  );
  return expanded ? createPortal(view, document.body) : view;
}
