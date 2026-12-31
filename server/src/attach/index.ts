// 附件解析：客户端只上传原文件，服务器在这里统一转成模型能用的形式（与 iOS 本机模式的 AttachmentStore 规则一致）。
// - image：原图（常见格式且不太大时原样保存）；过大或 HEIC 等格式在沙盒里转成长边 1568 的 JPEG，顺带 OCR
// - pdf：原文件 + 文字层（Worker 里用 pdf.js 提取）；几乎没有文字的页（扫描件）在沙盒里渲染成图片并 OCR
// - office（docx/xlsx/pptx）：原文件 + Markdown + 内嵌图片
// - text：原文件 + 文字
// 文字提取在 Worker 里完成；渲染、OCR、图片转换需要沙盒（没有沙盒时跳过这几步，附件照样可用）。
// 不引用 cloudflare:workers，可以在 Node 里做单元测试。
import type { Attachment } from "../protocol";
import { cpLen } from "../memory/prompts";
import type { SandboxHandle } from "../tools/sandbox";
import type { CaptureDocument, DocumentData } from "./document";
import { officeToMarkdown } from "./office";
import { MAX_ATTACHMENT_BYTES } from "../notes/paths";

const MAX_TEXT_CHARS = 200_000;
/// 每个附件最多附带多少张派生图片（扫描页、文档内嵌图）
const MAX_DERIVED_IMAGES = 8;
export const MAX_OCR_PAGES = 30;
/// 直接交给模型的图片上限（Anthropic 单张 5 MB，留出余量）
const MAX_DIRECT_IMAGE_BYTES = 3_750_000;
const MAX_IMAGE_SIDE = 1568;
const DIRECT_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export class AttachmentError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export interface AttachmentDeps {
  capture?: CaptureDocument;
  /// 存一份文件，返回 R2 key
  put(name: string, data: Uint8Array | string, contentType: string): Promise<string>;
  /// 沙盒（没有配置时为 null）：渲染扫描页、OCR、图片转换
  sandbox(): SandboxHandle | null;
  /// 统计沙盒的使用（运行统计里的「代码沙盒」）
  recordSandbox?(r: { start: number; prepMs: number; cold?: boolean; ok: boolean; status: number; error: string | null; bytesIn: number; bytesOut: number }): void;
  newId(): string;
}

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html?|css|js|mjs|ts|tsx|jsx|py|swift|go|rs|java|kt|kts|c|h|cc|cpp|hpp|m|mm|cs|rb|php|sh|zsh|bash|yaml|yml|toml|ini|cfg|conf|log|sql|tex|srt|vtt|r|lua|pl|scala|dart|vue|svelte|gradle|properties|env)$/i;
const IMAGE_EXT: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  heic: "image/heic", heif: "image/heif", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff",
};
const OFFICE_MIME: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

export function kindOf(filename: string, mimeType: string): Attachment["kind"] {
  const ext = extOf(filename);
  if (ext === "doc" || ext === "xls" || ext === "ppt") {
    throw new AttachmentError(`「${filename}」是旧版 Office 格式，请在 Office 或 WPS 中另存为 .${ext}x 后再试。`, 415);
  }
  if (ext === "pages" || ext === "numbers" || ext === "key") {
    throw new AttachmentError(`「${filename}」请先导出为 Word / Excel / PowerPoint 或 PDF。`, 415);
  }
  if (OFFICE_MIME[ext]) return "office";
  if (ext === "pdf" || mimeType === "application/pdf") return "pdf";
  if (IMAGE_EXT[ext] || mimeType.startsWith("image/")) return "image";
  if (TEXT_EXT.test(filename) || mimeType.startsWith("text/") || mimeType === "application/json") return "text";
  return "text"; // 其他文件按文本尝试，解码失败再报错
}

const clip = (s: string) => s.length > MAX_TEXT_CHARS ? s.slice(0, MAX_TEXT_CHARS) + "\n…[内容过长，已截断]" : s;
const stem = (name: string) => name.replace(/\.[^.]+$/, "");
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function processAttachment(data: Uint8Array, filename: string, mimeType: string, deps: AttachmentDeps): Promise<Attachment> {
  if (!data.byteLength) throw new AttachmentError("文件是空的");
  if (data.byteLength > MAX_ATTACHMENT_BYTES) throw new AttachmentError(`文件超过 50 MiB：${filename}`, 413);
  const name = filename.replace(/[\/\\]/g, "_").slice(0, 200) || "file";
  const kind = kindOf(name, mimeType);
  const id = deps.newId();
  switch (kind) {
    case "image": return image(id, data, name, mimeType, deps);
    case "pdf": return pdf(id, data, name, deps);
    case "office": return office(id, data, name, deps);
    default: return text(id, data, name, mimeType, deps);
  }
}

// MARK: 文本

export function decodeText(data: Uint8Array, name: string): string {
  let s: string;
  try {
    s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
  } catch {
    // UTF-16（带 BOM）或 GB18030 等中文编码
    const bom = data[0] === 0xff && data[1] === 0xfe ? "utf-16le" : data[0] === 0xfe && data[1] === 0xff ? "utf-16be" : "gb18030";
    try { s = new TextDecoder(bom, { fatal: true, ignoreBOM: false }).decode(data); } catch { throw new AttachmentError(`不支持的文件类型：${name}`, 415); }
  }
  if (s.includes("\u0000")) throw new AttachmentError(`不支持的文件类型：${name}`, 415);
  return s;
}

async function text(id: string, data: Uint8Array, name: string, mimeType: string, deps: AttachmentDeps): Promise<Attachment> {
  const s = decodeText(data, name);
  const type = mimeType.startsWith("text/") ? mimeType : "text/plain";
  const [fileKey, textKey] = await Promise.all([
    deps.put(name, data, type),
    deps.put(name + ".txt", clip(s), "text/plain;charset=utf-8"),
  ]);
  return { id, kind: "text", filename: name, mimeType: type, fileKey, textKey, summary: `文本 · ${cpLen(s)} 字` };
}

// MARK: Office

async function office(id: string, data: Uint8Array, name: string, deps: AttachmentDeps): Promise<Attachment> {
  const ext = extOf(name);
  let res;
  try { res = await officeToMarkdown(data, ext, { capture: deps.capture }); } catch (e) { throw new AttachmentError(`无法读取「${name}」：${errMsg(e)}`, 422); }
  const { out, zip } = res;
  const imageKeys: string[] = [];
  for (const img of out.images) {
    if (imageKeys.length >= MAX_DERIVED_IMAGES) break;
    const mime = IMAGE_EXT[extOf(img.path)];
    // EMF/WMF 等矢量图无法直接给模型看；太大的也跳过
    if (!mime || !DIRECT_IMAGE_TYPES.has(mime) || zip.size(img.path) > MAX_DIRECT_IMAGE_BYTES) continue;
    const bytes = await zip.bytes(img.path);
    if (!bytes) continue;
    imageKeys.push(await deps.put(`${stem(name)}-${img.name}.${extOf(img.path)}`, bytes, mime));
  }
  let summary = out.summary;
  if (out.images.length > imageKeys.length && imageKeys.length) summary += `（发送前 ${imageKeys.length} 张）`;
  const markdown = out.markdown.trim() ? out.markdown : "[文档中没有可提取的文字]";
  const [fileKey, textKey] = await Promise.all([
    deps.put(name, data, OFFICE_MIME[ext]),
    deps.put(name + ".md", clip(markdown), "text/markdown;charset=utf-8"),
  ]);
  return { id, kind: "office", filename: name, mimeType: OFFICE_MIME[ext], fileKey, textKey, imageKeys: imageKeys.length ? imageKeys : null, summary };
}

// MARK: PDF

const MAX_WORKER_PDF_BYTES = 16 * 1024 * 1024;
const MAX_NOSANDBOX_PDF_BYTES = 24 * 1024 * 1024;

async function pdf(id: string, data: Uint8Array, name: string, deps: AttachmentDeps): Promise<Attachment> {
  const fileKey = await deps.put(name, data, "application/pdf");
  let doc: PDFText;
  try {
    doc = await pdfText(data, deps, MAX_DERIVED_IMAGES);
  } catch (e) {
    if (e instanceof AttachmentError) throw e;
    const msg = errMsg(e);
    if (/password/i.test(msg)) throw new AttachmentError(`「${name}」有密码保护，请先解除密码。`, 422);
    throw new AttachmentError(`无法打开 PDF：${name}（${msg}）`, 422);
  }
  deps.capture?.(doc.document);
  const imageKeys: string[] = [];
  for (const [n, img] of doc.images) imageKeys.push(await deps.put(`${stem(name)}-p${n}.jpg`, img, "image/jpeg"));
  let summary = `PDF · ${doc.pages} 页`;
  if (doc.ocrPages) summary += ` · ${doc.ocrPages} 页扫描件已 OCR`;
  const textKey = doc.text ? await deps.put(name + ".txt", clip(doc.text), "text/plain;charset=utf-8") : null;
  return { id, kind: "pdf", filename: name, mimeType: "application/pdf", fileKey, textKey, imageKeys: imageKeys.length ? imageKeys : null, summary };
}

export interface PDFText {
  document: Extract<DocumentData, { kind: "pdf" }>;
  /// 按页标出页码的全文（「--- 第 n 页 ---」）
  text: string;
  pages: number;
  ocrPages: number;
  /// 扫描页渲染出的图片（页码 → JPEG），最多 maxImages 张
  images: Map<number, Uint8Array>;
}

/// PDF 全文：16 MiB 以内文字层用 pdf.js；超大 PDF 优先整份交给沙盒（PyMuPDF 提取文字 + 扫描页 OCR），避免 Worker 128 MB 内存溢出。
/// 附件和 fetch_webpage 读网上的 PDF 共用；密码保护、损坏的文件会抛错
export async function pdfText(data: Uint8Array, deps: Pick<AttachmentDeps, "sandbox" | "recordSandbox" | "newId">, maxImages = 0): Promise<PDFText> {
  let pages: string[] | null = null;
  let scannedPages: Set<number> | null = null;
  let rendered: Map<number, { image: Uint8Array | null; text: string }> | null = null;
  if (data.byteLength > MAX_WORKER_PDF_BYTES) {
    const sb = await extractPdfInSandbox(data, deps, maxImages);
    if (sb) {
      pages = sb.pages;
      scannedPages = sb.scanned;
      rendered = sb.rendered;
    } else if (data.byteLength > MAX_NOSANDBOX_PDF_BYTES) {
      throw new AttachmentError("PDF 文件超过 24 MiB，当前环境未启用代码沙盒，无法在内存中安全解析，请压缩或拆分后再试。", 413);
    }
  }
  if (!pages) {
    const info = await pdfPageInfo(data);
    pages = info.map((p) => p.text);
    const scanned = info
      .map((p, i) => ({ ...p, n: i + 1 }))
      .filter((p) => p.text.length === 0 || (p.text.length < 30 && p.hasImages))
      .map((p) => p.n);
    scannedPages = new Set(scanned);
    const ocrPages = scanned.slice(0, MAX_OCR_PAGES);
    rendered = ocrPages.length ? await renderPages(data, ocrPages, deps, maxImages) : null;
  }

  const images = new Map<number, Uint8Array>();
  const pending: number[] = [];
  const parts = pages.map((t, i) => {
    const n = i + 1;
    const r = rendered?.get(n);
    if (r?.image && images.size < maxImages) images.set(n, r.image);
    const needsOcr = scannedPages ? scannedPages.has(n) : t.length < 30;
    if (needsOcr && !r?.text.trim()) pending.push(n);
    if (r?.text.trim()) return ocrPage(n, r.text);
    const missing = r ? "[本页没有识别到文字]" : rendered ? "[扫描页，超出 OCR 页数上限]" : "[扫描页，服务器没有启用沙盒，无法识别]";
    return `--- 第 ${n} 页 ---\n${t || missing}`;
  });
  return { text: parts.join("\n\n").trim(), pages: pages.length, ocrPages: rendered?.size ?? 0, images, document: { kind: "pdf", parts, pending } };
}

function ocrPage(n: number, text: string) {
  return `--- 第 ${n} 页（扫描页，OCR 识别）---\n${text.trim()}`;
}

/// 指定页码时，只补识别尚未拿到文字的扫描页。一次沙盒任务最多处理 30 页。
export async function completePdfPages(doc: PDFText["document"], start: number, end: number,
  load: () => Promise<Uint8Array | null>, deps: SandboxDeps): Promise<boolean> {
  const pages = doc.pending.filter(n => n >= start && n <= end);
  if (!pages.length || pages.length > MAX_OCR_PAGES || !deps.sandbox()) return false;
  const data = await load();
  if (!data) return false;
  const rendered = await renderPages(data, pages, deps, 0);
  if (!rendered) return false;
  const before = doc.pending.length;
  doc.pending = doc.pending.filter(n => {
    const text = rendered.get(n)?.text.trim();
    if (!text) return true;
    doc.parts[n - 1] = ocrPage(n, text);
    return false;
  });
  return doc.pending.length < before;
}

/// 每页的文字层与短文字页是否含栅格图像（避免纯文字短页被误判为扫描件触发 OCR）
async function pdfPageInfo(data: Uint8Array): Promise<{ text: string; hasImages: boolean }[]> {
  const { getDocumentProxy, getResolvedPDFJS } = await import("unpdf");
  const pdfjs = await getResolvedPDFJS().catch(() => null);
  const ops = pdfjs?.OPS as Record<string, number> | undefined;
  const imageOps = new Set<number>(
    [
      ops?.paintImageXObject,
      ops?.paintInlineImageXObject,
      ops?.paintImageMaskXObject,
      ops?.paintJpegXObject,
    ].filter((op): op is number => typeof op === "number"),
  );
  // pdf.js 会转移 ArrayBuffer 的所有权，给它一份拷贝
  const doc = await getDocumentProxy(data.slice());
  try {
    const out: { text: string; hasImages: boolean }[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let t = "";
      for (const item of content.items) if ("str" in item) t += item.str + (item.hasEOL ? "\n" : "");
      const text = t.trim();
      let hasImages = false;
      if (text.length > 0 && text.length < 30 && imageOps.size > 0 && typeof page.getOperatorList === "function") {
        try {
          const opList = await page.getOperatorList();
          hasImages = opList.fnArray.some((op) => imageOps.has(op));
        } catch {
          hasImages = true;
        }
      }
      out.push({ text, hasImages });
      page.cleanup();
    }
    return out;
  } finally {
    await (doc as unknown as { destroy?(): Promise<void> }).destroy?.();
  }
}

/// 每页的文字层（pdf.js）
export async function pdfPageTexts(data: Uint8Array): Promise<string[]> {
  const { getDocumentProxy } = await import("unpdf");
  // pdf.js 会转移 ArrayBuffer 的所有权，给它一份拷贝
  const doc = await getDocumentProxy(data.slice());
  try {
    const out: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let t = "";
      for (const item of content.items) if ("str" in item) t += item.str + (item.hasEOL ? "\n" : "");
      out.push(t.trim());
      page.cleanup();
    }
    return out;
  } finally {
    await (doc as unknown as { destroy?(): Promise<void> }).destroy?.();
  }
}

// MARK: 图片

async function image(id: string, data: Uint8Array, name: string, mimeType: string, deps: AttachmentDeps): Promise<Attachment> {
  const mime = DIRECT_IMAGE_TYPES.has(mimeType) ? mimeType : IMAGE_EXT[extOf(name)] ?? mimeType;
  // 常见格式、不太大：原样保存（客户端一般已经缩小过）
  if (DIRECT_IMAGE_TYPES.has(mime) && data.byteLength <= MAX_DIRECT_IMAGE_BYTES) {
    return { id, kind: "image", filename: name, mimeType: mime, fileKey: await deps.put(name, data, mime) };
  }
  const conv = await convertImage(data, name, deps);
  if (!conv) {
    throw new AttachmentError(DIRECT_IMAGE_TYPES.has(mime)
      ? `图片太大（超过 ${Math.round(MAX_DIRECT_IMAGE_BYTES / 1e6 * 10) / 10} MB），请缩小后再发`
      : `服务器无法转换这种图片格式（${extOf(name) || mime}），请转成 JPEG 或 PNG 后再发`, 415);
  }
  const outName = stem(name) + ".jpg";
  const fileKey = await deps.put(outName, conv.image, "image/jpeg");
  const a: Attachment = { id, kind: "image", filename: outName, mimeType: "image/jpeg", fileKey };
  // OCR 结果给不支持图片输入的模型用
  if (conv.text.trim().length >= 10) {
    a.textKey = await deps.put(outName + ".txt", conv.text.trim(), "text/plain;charset=utf-8");
    a.summary = "图片 · 含文字";
  }
  return a;
}

// MARK: 沙盒

const ATT_DIR = "/workspace/.att";

// 参数从 job.json 读，结果写到 result.json（stdout 有长度上限）
const RENDER_PDF = `
import json, os, shutil, subprocess
job = json.load(open(os.environ.get("JOB", "job.json")))
try:
    import pymupdf as fitz
except ImportError:
    import fitz
try:
    doc = fitz.open(job["src"])
except Exception as exc:
    json.dump({"error": str(exc)}, open(f"{job['dir']}/result.json", "w"), ensure_ascii=False)
    raise SystemExit(0)
if getattr(doc, "needs_pass", False):
    json.dump({"error": "PDF password required"}, open(f"{job['dir']}/result.json", "w"), ensure_ascii=False)
    raise SystemExit(0)
ocr = shutil.which("tesseract") is not None
texts = None
scanned_all = None
pages_to_render = job.get("pages")
if job.get("extractAll"):
    texts = [(doc[i].get_text() or "").strip() for i in range(len(doc))]
    max_ocr = int(job.get("maxOcrPages", 30))
    scanned_all = [i + 1 for i, t in enumerate(texts) if len(t) == 0 or (len(t) < 30 and len(doc[i].get_images()) > 0)]
    pages_to_render = scanned_all[:max_ocr]
out = []
for n in (pages_to_render or []):
    page = doc[n - 1]
    r = page.rect
    s = min(3.0, job["side"] / max(r.width, r.height, 1))
    pix = page.get_pixmap(matrix=fitz.Matrix(s, s), alpha=False)
    path = f"{job['dir']}/p{n}.jpg"
    pix.save(path, jpg_quality=80)
    text = ""
    if ocr:
        try:
            # Use a lossless grayscale source for small type. Keep the JPEG for the preview.
            scale = min(3.5, 2400 / max(r.width, r.height, 1))
            gray = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csGRAY, alpha=False)
            source = gray.tobytes("png")
            args = ["tesseract", "stdin", "stdout", "-l", job["lang"]]
            result = subprocess.run(args, input=source, capture_output=True, timeout=45)
            text = result.stdout.decode("utf-8", "replace")
            if not text.strip():
                retry = subprocess.run(args + ["--psm", "11"], input=source, capture_output=True, timeout=15)
                text = retry.stdout.decode("utf-8", "replace")
        except Exception:
            pass
    out.append({"page": n, "image": path, "text": text})
payload = {"pages": out, "ocr": ocr}
if texts is not None:
    payload["texts"] = texts
if scanned_all is not None:
    payload["scanned"] = scanned_all
json.dump(payload, open(f"{job['dir']}/result.json", "w"), ensure_ascii=False)
`;

const CONVERT_IMAGE = `
import json, os, shutil, subprocess
job = json.load(open(os.environ.get("JOB", "job.json")))
from PIL import Image, ImageOps
try:
    import pillow_heif
    pillow_heif.register_heif_opener()
except Exception:
    pass
img = ImageOps.exif_transpose(Image.open(job["src"]))
img.thumbnail((job["side"], job["side"]))
if img.mode != "RGB":
    bg = Image.new("RGB", img.size, (255, 255, 255))
    rgba = img.convert("RGBA")
    bg.paste(rgba, mask=rgba.split()[3])
    img = bg
path = f"{job['dir']}/out.jpg"
img.save(path, "JPEG", quality=85)
text = ""
if shutil.which("tesseract"):
    try:
        text = subprocess.run(["tesseract", path, "-", "-l", job["lang"]], capture_output=True, text=True, timeout=60).stdout
    except Exception:
        pass
json.dump({"image": path, "text": text}, open(f"{job['dir']}/result.json", "w"), ensure_ascii=False)
`;

interface SandboxJob { dir: string; src: string; side: number; lang: string; pages?: number[]; [k: string]: unknown }

/// 用沙盒做处理时需要的依赖（附件解析、导出 PDF）
export type SandboxDeps = Pick<AttachmentDeps, "sandbox" | "recordSandbox" | "newId">;

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([p, new Promise<never>((_, bad) => { t = setTimeout(() => bad(new Error(msg)), ms); })])
    .finally(() => { if (t) clearTimeout(t); });
}

/// 在沙盒里运行一段处理脚本，返回 result.json；没有沙盒或失败时返回 null
/// 在沙盒里运行一段处理脚本：data 写成 srcName，more 里的文件一起写进这次的临时目录；返回 result.json
export async function inSandbox<T>(deps: SandboxDeps, data: Uint8Array, srcName: string, script: string, extra: Partial<SandboxJob>, timeoutSec: number,
  more: { name: string; data: Uint8Array }[] = []):
  Promise<{ result: T; box: SandboxHandle; cleanup(): Promise<void> } | null> {
  const box = deps.sandbox();
  if (!box) return null;
  const runId = deps.newId().replace(/[^A-Za-z0-9-]/g, "").slice(0, 32) || "att";
  const dir = `${ATT_DIR}/${runId}`;
  const job: SandboxJob = { dir, src: `${dir}/${srcName}`, side: MAX_IMAGE_SIDE, lang: "chi_sim+eng", ...extra };
  const stat = { start: Date.now(), prepMs: 0, cold: undefined as boolean | undefined, ok: false, status: 0, error: null as string | null, bytesIn: 0, bytesOut: data.byteLength };
  try {
    stat.cold = (await box.prepare()) ?? undefined;
    stat.prepMs = Date.now() - stat.start;
    // 写文件卡住时不要拖住整个上传请求
    await withTimeout(box.writeFile(job.src, data), 60_000, "写入沙盒超时");
    for (const f of more) await withTimeout(box.writeFile(`${dir}/${f.name}`, f.data), 60_000, "写入沙盒超时");
    await withTimeout(box.writeFile(`${dir}/job.json`, new TextEncoder().encode(JSON.stringify(job))), 20_000, "写入沙盒超时");
    const code = `import os\nos.environ["JOB"] = ${JSON.stringify(`${dir}/job.json`)}\n${script}`;
    const r = await box.runPython(runId, code, timeoutSec);
    stat.status = r.timedOut ? 504 : r.exitCode === 0 ? 200 : 500;
    if (r.exitCode !== 0) {
      stat.error = (r.timedOut ? "超时" : r.stderr.trim().split("\n").pop() ?? `退出码 ${r.exitCode}`).slice(0, 300);
      return null;
    }
    const result = JSON.parse(new TextDecoder().decode(await box.readFile(`${dir}/result.json`))) as T;
    stat.ok = true;
    // 读完结果后删掉这次的临时目录（容器回收时也会清空）
    const cleanup = async () => {
      await box.runPython(`${runId}-rm`, `import shutil\nshutil.rmtree(${JSON.stringify(dir)}, ignore_errors=True)`, 30).catch(() => undefined);
    };
    return { result, box, cleanup };
  } catch (e) {
    stat.error ??= errMsg(e).slice(0, 300);
    console.error("attachment sandbox", e);
    return null;
  } finally {
    deps.recordSandbox?.(stat);
  }
}

async function extractPdfInSandbox(data: Uint8Array, deps: Pick<AttachmentDeps, "sandbox" | "recordSandbox" | "newId">, maxImages: number):
  Promise<{ pages: string[]; scanned: Set<number> | null; rendered: Map<number, { image: Uint8Array | null; text: string }> | null } | null> {
  const res = await inSandbox<{ error?: string; texts?: string[]; scanned?: number[]; pages?: { page: number; image: string; text: string }[] }>(
    deps, data, "src.pdf", RENDER_PDF, { extractAll: true, maxOcrPages: MAX_OCR_PAGES }, 240,
  );
  if (!res) return null;
  if (res.result.error) {
    await res.cleanup();
    throw new Error(res.result.error);
  }
  if (!Array.isArray(res.result.texts)) {
    await res.cleanup();
    return null;
  }
  const rendered = new Map<number, { image: Uint8Array | null; text: string }>();
  for (const [i, p] of (res.result.pages ?? []).entries()) {
    const image = i < maxImages ? await res.box.readFile(p.image).catch(() => null) : null;
    rendered.set(p.page, { image, text: p.text ?? "" });
  }
  await res.cleanup();
  const scanned = Array.isArray(res.result.scanned) ? new Set(res.result.scanned) : null;
  return { pages: res.result.texts, scanned, rendered: rendered.size ? rendered : null };
}

async function renderPages(data: Uint8Array, pages: number[], deps: Pick<AttachmentDeps, "sandbox" | "recordSandbox" | "newId">, maxImages: number): Promise<Map<number, { image: Uint8Array | null; text: string }> | null> {
  const res = await inSandbox<{ error?: string; pages: { page: number; image: string; text: string }[] }>(deps, data, "src.pdf", RENDER_PDF, { pages }, 240);
  if (!res) return null;
  if (res.result.error) {
    await res.cleanup();
    return null;
  }
  const out = new Map<number, { image: Uint8Array | null; text: string }>();
  for (const [i, p] of res.result.pages.entries()) {
    // 只取需要发给模型的图片，其余只要文字
    const image = i < maxImages ? await res.box.readFile(p.image).catch(() => null) : null;
    out.set(p.page, { image, text: p.text ?? "" });
  }
  await res.cleanup();
  return out;
}

async function convertImage(data: Uint8Array, name: string, deps: AttachmentDeps): Promise<{ image: Uint8Array; text: string } | null> {
  const ext = extOf(name).replace(/[^a-z0-9]/g, "") || "img";
  const res = await inSandbox<{ image: string; text: string }>(deps, data, `src.${ext}`, CONVERT_IMAGE, {}, 120);
  if (!res) return null;
  const image = await res.box.readFile(res.result.image).catch(() => null);
  await res.cleanup();
  return image ? { image, text: res.result.text ?? "" } : null;
}
