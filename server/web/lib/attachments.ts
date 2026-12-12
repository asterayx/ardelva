// 选好的文件 → 云端附件。解析（文字提取、扫描页、内嵌图片）全部在服务器上做（src/attach），
// 这里只负责上传原文件；图片先在浏览器里缩小，省流量。
import { API, type Attachment } from "./api";

export interface Draft {
  id: string;
  file: File;
  kind: Attachment["kind"];
  previewURL?: string;
  status: "processing" | "ready" | "error";
  progress?: number;
  error?: string;
  attachment?: Attachment;
}

const officeExt = /\.(docx|xlsx|pptx)$/i;

/// 只用来决定预览方式；能不能处理由服务器判断
export function kindOf(file: File): Attachment["kind"] {
  if (file.type.startsWith("image/")) return "image";
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return "pdf";
  if (officeExt.test(file.name)) return "office";
  return "text";
}

export async function process(d: Draft, signal?: AbortSignal, progress?: (percent: number) => void): Promise<Attachment> {
  const f = d.file;
  if (d.kind === "image") {
    const img = await normalizeImage(f).catch(() => f); // 浏览器解不开的格式（HEIC 等）交给服务器转换
    return API.attach(img, img === f ? f.name : f.name.replace(/\.\w+$/, "") + ".jpg", signal, progress);
  }
  return API.attach(f, f.name, signal, progress);
}

async function normalizeImage(f: File): Promise<Blob> {
  const bmp = await createImageBitmap(f);
  const max = 1568;
  const okType = f.type === "image/jpeg" || f.type === "image/png";
  if (okType && bmp.width <= max && bmp.height <= max && f.size < 3_500_000) { bmp.close(); return f; }
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  try {
    const canvas = new OffscreenCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s));
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  } finally { bmp.close(); }
}
