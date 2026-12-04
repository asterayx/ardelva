// 选好的文件 → 云端附件（上传到 R2，再把 key 写进 Attachment），规则与 iOS 端一致：
// - image：fileKey = 图片（过大的缩到长边 2048 的 JPEG）
// - pdf：fileKey = 原文件，textKey = 文字层；几乎没有文字的页渲染成图片放进 imageKeys（最多 12 页）
// - office：fileKey = 原文件，textKey = 转出的 Markdown
// - text：fileKey = 原文件，textKey = 文字
import { API, newID, type Attachment } from "./api";
import { officeToMarkdown } from "./office";

export interface Draft {
  id: string;
  file: File;
  kind: Attachment["kind"];
  previewURL?: string;
  status: "processing" | "ready" | "error";
  error?: string;
  attachment?: Attachment;
}

const textExt = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html?|css|js|mjs|ts|tsx|jsx|py|swift|go|rs|java|kt|c|h|cc|cpp|hpp|cs|rb|php|sh|zsh|bash|yaml|yml|toml|ini|cfg|conf|log|sql|tex|srt|vtt)$/i;
const officeExt = /\.(docx|xlsx|pptx)$/i;

export function kindOf(file: File): Attachment["kind"] | null {
  if (file.type.startsWith("image/")) return "image";
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return "pdf";
  if (officeExt.test(file.name)) return "office";
  if (file.type.startsWith("text/") || textExt.test(file.name) || file.type === "application/json") return "text";
  return null;
}

const MAX_TEXT = 400_000;

export async function process(d: Draft): Promise<Attachment> {
  const f = d.file;
  const base: Attachment = { id: newID(), kind: d.kind, filename: f.name, mimeType: f.type || "application/octet-stream" };
  switch (d.kind) {
    case "image": {
      const img = await normalizeImage(f);
      return { ...base, mimeType: img.type, fileKey: await API.upload(img, img === f ? f.name : f.name.replace(/\.\w+$/, "") + ".jpg") };
    }
    case "text": {
      const text = (await f.text()).slice(0, MAX_TEXT);
      const [fileKey, textKey] = await Promise.all([
        API.upload(f, f.name),
        API.upload(new Blob([text], { type: "text/plain;charset=utf-8" }), f.name + ".txt"),
      ]);
      return { ...base, fileKey, textKey, summary: `${[...text].length} 字` };
    }
    case "office": {
      const md = (await officeToMarkdown(f)).slice(0, MAX_TEXT);
      const [fileKey, textKey] = await Promise.all([
        API.upload(f, f.name),
        API.upload(new Blob([md], { type: "text/markdown;charset=utf-8" }), f.name + ".md"),
      ]);
      return { ...base, fileKey, textKey };
    }
    case "pdf": {
      const { text, images, pages } = await readPDF(f);
      const fileKey = await API.upload(f, f.name);
      const textKey = text.trim() ? await API.upload(new Blob([text.slice(0, MAX_TEXT)], { type: "text/plain;charset=utf-8" }), f.name + ".txt") : null;
      const imageKeys = await Promise.all(images.map((b, i) => API.upload(b, `${f.name}-p${i + 1}.jpg`)));
      return { ...base, mimeType: "application/pdf", fileKey, textKey, imageKeys: imageKeys.length ? imageKeys : null, summary: `${pages} 页` };
    }
  }
}

async function normalizeImage(f: File): Promise<Blob> {
  const bmp = await createImageBitmap(f);
  const max = 2048;
  const okType = f.type === "image/jpeg" || f.type === "image/png";
  if (okType && bmp.width <= max && bmp.height <= max && f.size < 4_000_000) { bmp.close(); return f; }
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const canvas = new OffscreenCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s));
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
}

async function readPDF(f: File): Promise<{ text: string; images: Blob[]; pages: number }> {
  const pdfjs = await import("pdfjs-dist");
  const workerURL = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerURL;
  const task = pdfjs.getDocument({ data: new Uint8Array(await f.arrayBuffer()) });
  const doc = await task.promise;
  const parts: string[] = [];
  const images: Blob[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let t = "";
    for (const item of content.items) if ("str" in item) t += item.str + (item.hasEOL ? "\n" : "");
    parts.push(`--- 第 ${i} 页 ---\n${t.trim()}`);
    // 扫描页：渲染成图片交给模型看
    if (t.trim().length < 30 && images.length < 12) {
      const vp = page.getViewport({ scale: 1 });
      const scale = Math.min(2, 1600 / Math.max(vp.width, vp.height));
      const v = page.getViewport({ scale });
      const canvas = new OffscreenCanvas(Math.ceil(v.width), Math.ceil(v.height));
      await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport: v }).promise;
      images.push(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 }));
    }
    page.cleanup();
  }
  const pages = doc.numPages;
  await task.destroy();
  return { text: parts.join("\n\n"), images, pages };
}
