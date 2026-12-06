// 把对话里单独的一段内容存到笔记：一个代码块，或者一个生成的文件。
// 原文件存进笔记的「附件」；网页（HTML）和 SVG 还会截一张预览图（PNG）一起存，
// 笔记里写成「预览截图 + 附件链接」，在不支持网页预览的地方（导出、别的 Markdown 软件、iOS 编辑模式）也看得到。
import { t } from "./i18n";
import { API } from "./api";
import { NotesAPI } from "./notes";
import { svgPage } from "../ui/HtmlPreview";

const EXT: Record<string, string> = {
  html: "html", htm: "html", xhtml: "html", svg: "svg", xml: "xml",
  python: "py", py: "py", javascript: "js", js: "js", jsx: "jsx", typescript: "ts", ts: "ts", tsx: "tsx",
  json: "json", css: "css", scss: "scss", sql: "sql", bash: "sh", sh: "sh", shell: "sh", zsh: "sh",
  swift: "swift", go: "go", rust: "rs", rs: "rs", java: "java", kotlin: "kt", c: "c", cpp: "cpp", "c++": "cpp",
  csharp: "cs", cs: "cs", ruby: "rb", php: "php", r: "r", yaml: "yaml", yml: "yaml", toml: "toml",
  csv: "csv", markdown: "md", md: "md", latex: "tex", tex: "tex", mermaid: "mmd", dockerfile: "dockerfile",
};

/// 代码块语言 → 文件扩展名
export const codeExt = (lang?: string) => EXT[(lang ?? "").toLowerCase()] ?? "txt";

/// 代码块默认的名字：网页用 <title>，否则按类型
export function defaultClipName(code: string, kind: "html" | "svg" | "code"): string {
  if (kind === "html") {
    const title = /<title[^>]*>([^<]{1,60})<\/title>/i.exec(code)?.[1]?.trim();
    if (title) return title;
    return t("网页");
  }
  return kind === "svg" ? t("SVG 图") : t("代码");
}

const stamp = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
};

/// 网页截图：在看不见的沙盒外壳页里打开（和预览同一个隔离环境），等它画好后截成 PNG
export function snapshotHtml(html: string, width = 1024): Promise<Blob | null> {
  return new Promise((resolve) => {
    const f = document.createElement("iframe");
    f.setAttribute("sandbox", "allow-scripts");
    f.setAttribute("aria-hidden", "true");
    // 不能用 visibility:hidden 或移到屏幕外：浏览器会暂停这种 iframe 的绘制，截图库一直等不到结果
    f.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:760px;border:0;opacity:0;pointer-events:none;z-index:-1`;
    f.src = "/api/preview";
    let finished = false;
    const end = (b: Blob | null) => {
      if (finished) return;
      finished = true;
      window.removeEventListener("message", onMsg);
      clearTimeout(timer);
      f.remove();
      resolve(b);
    };
    const onMsg = (e: MessageEvent) => {
      if (e.source !== f.contentWindow) return;
      const d = e.data as { type?: string; png?: string };
      if (d?.type === "ardelva-preview-ready") f.contentWindow!.postMessage({ type: "ardelva-preview", html, snapshot: true }, "*");
      else if (d?.type === "ardelva-snapshot") end(d.png ? dataURLBlob(d.png) : null);
    };
    const timer = setTimeout(() => end(null), 20_000);
    window.addEventListener("message", onMsg);
    document.body.appendChild(f);
  });
}

function dataURLBlob(u: string): Blob | null {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(u);
  if (!m) return null;
  const bin = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: m[1] ?? "image/png" });
}

/// SVG 截图：当图片画到画布上（不运行 SVG 里的脚本）
export async function snapshotSvg(svg: string): Promise<Blob | null> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    await new Promise<void>((ok, bad) => { img.onload = () => ok(); img.onerror = () => bad(new Error(t("SVG 打不开"))); img.src = url; });
    let w = img.naturalWidth || 800, h = img.naturalHeight || 600;
    const k = Math.min(2, 2000 / Math.max(w, h)) || 1; // 小图放大到 2 倍，大图限制在 2000 像素
    w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d")!;
    g.fillStyle = "#fff";
    g.fillRect(0, 0, w, h);
    g.drawImage(img, 0, 0, w, h);
    return await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const preview = (kind: "html" | "svg", text: string) => (kind === "html" ? snapshotHtml(text) : snapshotSvg(text).then((b) => b ?? snapshotHtml(svgPage(text))));

/// 附件 + 预览截图 → 笔记里的写法
async function withPreview(kind: "html" | "svg", text: string, file: string, stem: string): Promise<string> {
  const shot = await preview(kind, text);
  if (!shot) return `![[${file}]]`; // 截不了图：直接嵌入（网页里显示网页预览，SVG 显示成图）
  const png = await NotesAPI.attach(shot, t("{name} 预览.png", { name: stem }));
  return `![[${png}]]\n\n📎 [[${file}]]`;
}

/// 存一个代码块：代码存成附件；网页 / SVG 加预览截图，其他代码把代码块也写进笔记（能搜到、能直接看）
export async function clipCode(code: string, lang: string | undefined, kind: "html" | "svg" | "code", name: string): Promise<string> {
  const ext = kind === "code" ? codeExt(lang) : kind;
  const stem = (name.trim() || defaultClipName(code, kind)).replace(/\.[A-Za-z0-9]{1,8}$/, "") || stamp();
  const type = kind === "html" ? "text/html" : kind === "svg" ? "image/svg+xml" : "text/plain";
  const file = await NotesAPI.attach(new Blob([code], { type: `${type};charset=utf-8` }), `${stem}.${ext}`);
  if (kind !== "code") return withPreview(kind, code, file, stem);
  const fence = code.includes("```") ? "~~~~" : "```";
  return `${fence}${lang ?? ""}\n${code}\n${fence}\n\n📎 [[${file}]]`;
}

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

/// 存一个生成的文件：复制进附件；图片直接嵌入，网页 / SVG 加预览截图，其他文件写成附件链接
export async function clipFile(f: { filename: string; remoteKey?: string | null }): Promise<string> {
  if (!f.remoteKey) throw new Error(t("这个文件只在手机上，网页里存不了"));
  const name = await NotesAPI.attachFile(f.remoteKey, f.filename);
  const stem = name.replace(/\.[^.]+$/, "");
  if (IMAGE.test(name)) return `![[${name}]]`;
  if (/\.(html?|svg)$/i.test(name)) {
    const text = await (await API.blob(f.remoteKey)).text();
    return withPreview(/\.svg$/i.test(name) ? "svg" : "html", text, name, stem);
  }
  return `📎 [[${name}]]`;
}

/// 对话里打开「存到笔记」时给弹框的说明
export const clipLabel = (kind: "html" | "svg" | "code" | "file") =>
  kind === "html" || kind === "svg" ? t("会把源文件存进笔记附件，并截一张预览图放进笔记。") : kind === "file" ? t("会把这个文件复制进笔记附件。") : t("会把代码写进笔记，并存一份代码文件到附件。");
