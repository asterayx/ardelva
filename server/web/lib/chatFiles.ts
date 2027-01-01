// 对话里的文件：回复、.md 文件里写到的文件名（链接、图片地址）对应到真正生成的那个文件。
// 助理不知道文件的下载地址，写出来的常是 output/报告.pdf、sandbox:/mnt/data/报告.pdf 这样的路径：
// 按文件名找到对话里的文件，点了直接打开；对话里没有这个文件的不当链接（点了只会打开一个不存在的页面）。
export interface NamedFile { id: string; filename: string }

/// 回复里 sandbox:、file: 开头的地址会被渲染器去掉，先换成这个前缀（见 Markdown.tsx）
export const FILE_HREF = "#file=";

const DOC = /\.(md|markdown|txt|pdf|docx?|xlsx?|pptx?|csv|tsv|json|html?|svg|png|jpe?g|gif|webp|bmp|zip|py)$/i;
const SCHEME = /^(sandbox|file|attachment):/i;

const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
const norm = (s: string) => s.normalize("NFC").trim().toLowerCase();

export const isMarkdownFile = (name: string) => /\.(md|markdown)(\.txt)?$/i.test(name);
export const isImageFile = (name: string) => /\.(svg|png|jpe?g|gif|webp|bmp)$/i.test(name);

export type PreviewKind = "markdown" | "html" | "image" | "document" | "office" | "audio" | "video" | "text" | "unsupported";

const HTML_RE = /\.html?$/i;
const DOC_RE = /\.(pdf|pptx?)$/i;
const OFFICE_RE = /\.(docx|xlsx)$/i;
const AUDIO_RE = /\.(mp3|m4a|wav|ogg|aac|flac)$/i;
const VIDEO_RE = /\.(mp4|mov|webm|m4v)$/i;
const TEXT_RE = /\.(txt|log|csv|tsv|json|xml|ya?ml|ini|toml|py|js|jsx|ts|tsx|css|scss|less|sql|sh|bash|zsh|c|cpp|h|hpp|go|rs|java|swift|kt|rb|php)$/i;

export function filePreviewKind(filename: string, mimeType?: string): PreviewKind {
  if (isMarkdownFile(filename)) return "markdown";
  if (HTML_RE.test(filename)) return "html";
  if (isImageFile(filename)) return "image";
  if (DOC_RE.test(filename)) return "document";
  if (OFFICE_RE.test(filename)) return "office";
  if (AUDIO_RE.test(filename) || mimeType?.startsWith("audio/")) return "audio";
  if (VIDEO_RE.test(filename) || mimeType?.startsWith("video/")) return "video";
  if (TEXT_RE.test(filename) || mimeType?.startsWith("text/")) return "text";
  return "unsupported";
}

/// 地址指的是哪个文件（只取文件名）；网站地址、站内页面不是文件，返回 null
export function fileRef(href: string | undefined, origin?: string): string | null {
  let s = (href ?? "").trim();
  if (s.startsWith(FILE_HREF)) return decode(s.slice(FILE_HREF.length)) || null;
  if (SCHEME.test(s)) s = s.replace(SCHEME, "");
  else {
    if (origin && s.startsWith(origin + "/")) s = s.slice(origin.length);
    if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(s) || /^\/?(api|notes|tables)\//.test(s)) return null;
  }
  const name = decode(s.replace(/[?#].*$/, "")).split(/[\\/]/).pop()!.trim();
  return DOC.test(name) ? name : null;
}

export const fileHref = (name: string) => FILE_HREF + encodeURIComponent(name);

/// 对话里叫这个名字的文件；同名的取最新一份（files 从旧到新）
export function findFile<T extends NamedFile>(name: string, files: readonly T[]): T | undefined {
  const want = norm(name);
  const last = (match: (f: string) => boolean) => files.reduce<T | undefined>((hit, f) => (match(norm(f.filename)) ? f : hit), undefined);
  return last((f) => f === want) ?? last((f) => f === `${want}.txt` && isMarkdownFile(f));
}
