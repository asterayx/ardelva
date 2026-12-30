// 对话里的文件怎么打开：.md 按 Markdown 排版显示（里面引用的图在原位），图片放大，其余在新标签页预览或下载。
// 回复里写到的文件名（链接、图片）和文件卡片走同一个入口，见 lib/chatFiles.ts
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Download } from "lucide-react";
import { API, openBlob, saveBlob, type ChatMessage } from "../lib/api";
import { isImageFile, isMarkdownFile, type NamedFile } from "../lib/chatFiles";
import { Markdown, MarkdownFiles, MarkdownHost } from "../markdown/Markdown";
import { t } from "../lib/i18n";
import { AuthImage, Lightbox, Modal, errorText, toast } from "./common";

export interface ChatFile extends NamedFile {
  remoteKey: string;
  source?: "output" | "attachment";
  size?: number;
  summary?: string | null;
  mimeType?: string;
  createdAt?: number;
}

/// 对话里能打开的文件，从旧到新
export function chatFiles(messages: ChatMessage[]): ChatFile[] {
  return messages.flatMap((m) => [
    ...(m.attachments ?? []).map((a) => ({
      id: a.id,
      filename: a.filename,
      remoteKey: a.fileKey ?? "",
      source: "attachment" as const,
      summary: a.summary,
      mimeType: a.mimeType,
      createdAt: m.createdAt,
    })),
    ...(m.files ?? []).map((f) => ({
      id: f.id,
      filename: f.filename,
      remoteKey: f.remoteKey ?? "",
      source: "output" as const,
      size: f.size,
      createdAt: m.createdAt,
    })),
  ]).filter((f) => !!f.remoteKey);
}


export function ChatFilesHost({ messages, onOpen, children }: { messages: ChatMessage[]; onOpen?: (file: ChatFile) => void; children: ReactNode }) {
  const [reading, setReading] = useState<ChatFile | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  // 回复正在生成时 messages 每帧都是新的：文件没变就用原来那份，不让整个对话跟着重画
  const list = chatFiles(messages);
  const key = list.map((f) => f.id + f.filename).join("\n");
  const kept = useRef({ key, list });
  if (kept.current.key !== key) kept.current = { key, list };
  const files = kept.current.list;
  const hasCustomOpen = !!onOpen;
  // AuthImage 的地址归图片缓存管，关掉时不能释放；上面自己建的才释放
  const [ownedZoom, setOwnedZoom] = useState<string | null>(null);
  const setZoomCopy = (url: string) => { setOwnedZoom(null); setZoom(url); };
  const close = () => { setOwnedZoom(null); setZoom(null); };
  useEffect(() => () => { if (ownedZoom) URL.revokeObjectURL(ownedZoom); }, [ownedZoom]);
  const host = useMemo(() => ({
    files,
    inlinePreview: hasCustomOpen,
    open: (f: NamedFile) => {
      const file = f as ChatFile;
      if (onOpenRef.current) { onOpenRef.current(file); return; }
      if (isMarkdownFile(file.filename)) { setReading(file); return; }
      API.blob(file.remoteKey).then((b) => {
        if (!isImageFile(file.filename)) openBlob(b, file.filename);
        // 放大用 <img> 显示，SVG 里的脚本不会运行
        else {
          const url = URL.createObjectURL(/\.svg$/i.test(file.filename) ? new Blob([b], { type: "image/svg+xml" }) : b);
          setOwnedZoom(url);
          setZoom(url);
        }
      }, (e) => toast(errorText(e), undefined, { error: true }));
    },
    image: (f: NamedFile, alt: string) => <AuthImage k={(f as ChatFile).remoteKey} alt={alt || f.filename} onClick={setZoomCopy} />,
  }), [files, hasCustomOpen]);
  return (
    <MarkdownFiles.Provider value={host}>
      {children}
      {reading && <MarkdownFileModal file={reading} onClose={() => setReading(null)} />}
      {zoom && <Lightbox url={zoom} onClose={close} />}
    </MarkdownFiles.Provider>
  );
}

export const READER = { fullTables: true };

export function MarkdownFileModal({ file, onClose }: { file: ChatFile; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    API.blob(file.remoteKey).then((b) => b.text()).then((s) => { if (live) setText(s); }, (e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [file.remoteKey]);
  return (
    <Modal title={file.filename} onClose={onClose} actions={<>
      <button className="btn" onClick={() => void API.blob(file.remoteKey).then((b) => saveBlob(b, file.filename), (e) => toast(errorText(e), undefined, { error: true }))}><Download size={14} />{t("下载")}</button>
      <button className="btn primary" onClick={onClose}>{t("关闭")}</button>
    </>}>
      <div className="modal-scroll md-file">
        {error ? <p className="error-text" role="alert">{error}</p>
          : text === null ? <div className="working"><i />{t("正在加载…")}</div>
            : <MarkdownHost.Provider value={READER}><Markdown text={text} /></MarkdownHost.Provider>}
      </div>
    </Modal>
  );
}
