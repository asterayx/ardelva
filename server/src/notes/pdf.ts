import type { PrintSources, QueryBlockLang } from "./print";
// 服务器导出 PDF：笔记整理成通用 Markdown（和网页同一套 print.ts），在沙盒容器里用 Chromium 打开网页端的排版页
// （镜像里的 /opt/print-web，构建时从 dist/client 复制，见 sandbox/copy-web.mjs），paged.js 按 A4 分页后存成 PDF。
// 容器不联网：页面、字体、脚本都从镜像里读，图片附件作为文件写进容器。网页、iOS 都调这一个接口，各端结果一致。
// 不引用 cloudflare:workers，可以在 Node 里做单元测试。
import { baseName } from "./paths";
import { IMAGE_EXT, printableMarkdown, withTitle } from "./print";
import { LOGO_TYPES, printBrand, type BrandConfig, type LogoRef, type PrintBrand } from "./brand";
import { inSandbox, type SandboxDeps } from "../attach";
import { PRIORITY_SIGN, runTaskQuery, type NoteTask } from "./todo";
import { pageResultText, type PageQueryResult } from "./pages";
import type { NoteLang } from "./lang";

/// 排版页读到的数据（和 web/ui/PrintNote.tsx 的 PrintJob 一致）。brand：设置里打开了「导出 PDF 时套用品牌」时才有（Logo 是任务文件的地址）
export interface PrintJob { md: string; title: string; path: string; updated: number; today: string; brand?: PrintBrand }

/// 容器里给排版页用的虚拟地址（请求被 Chromium 拦下，从镜像和这次的任务目录里读文件）
export const PRINT_ORIGIN = "https://print.local";
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_PDF_QUERY_TASKS = 200;

/// 供服务端 PDF 导出展开 tasks / pages 查询块的最小笔记库接口（与 NotesService 兼容）
export interface PrintQueryNotes {
  allTasks(): (NoteTask & { path: string })[];
  queryPages(src: string, self?: { path: string; content: string } | null): PageQueryResult;
  lang?: () => NoteLang;
}

/// 为 PDF 导出构造查询块求值器：将 tasks 块展开为 Markdown 待办列表，将 pages 块展开为页面列表
export function createPrintQuery(
  notes: PrintQueryNotes,
  self: { path: string; content: string },
  today: string,
): NonNullable<PrintSources["query"]> {
  const lang: NoteLang = notes.lang?.() ?? "zh";
  const en = lang === "en";
  return (kind: QueryBlockLang, body: string) => {
    const src = body.trim();
    if (kind === "tasks") {
      const r = runTaskQuery(notes.allTasks(), src, today);
      if (!r.tasks.length) return en ? "*(No matching tasks)*" : "*（没有符合条件的待办）*";
      const shown = r.tasks.slice(0, MAX_PDF_QUERY_TASKS);
      const lines = shown.map((t) => {
        const mark = t.done ? "x" : t.cancelled ? "-" : " ";
        const due = t.due ? ` 📅 ${t.due}` : "";
        const prio = t.priority ? ` ${PRIORITY_SIGN[t.priority]}` : "";
        const from = t.path !== self.path ? ` — ${baseName(t.path)}` : "";
        return `- [${mark}] ${t.text}${due}${prio}${from}`;
      });
      if (r.total > shown.length) {
        lines.push(en ? `…${r.total} tasks in total, showing first ${shown.length}` : `…共 ${r.total} 条，仅展示前 ${shown.length} 条`);
      }
      return lines.join("\n");
    }
    if (kind === "pages") {
      const r = notes.queryPages(src, self);
      if (!r.pages.length) return en ? "*(No matching pages)*" : "*（没有符合条件的页面）*";
      return pageResultText(r, lang);
    }
    return null;
  };
}

export interface PrintSource {
  view?: PrintSources["view"];
  query?: PrintSources["query"];
  /// 传入 NotesService 时自动展开 tasks / pages 查询块
  notes?: PrintQueryNotes;
  content: string;
  path: string;
  updated: number;
  today: string;
  /// 全部笔记和附件的路径（解析链接用）
  paths: string[];
  read(path: string): Promise<string | null>;
  readBlob(path: string): Promise<Uint8Array | null>;
  /// 设置里的品牌（settings.brand）；没有或没打开时不加品牌
  brand?: BrandConfig | null;
  /// 读上传的 Logo 文件（R2 里 brand/ 下）
  readLogo?(ref: LogoRef): Promise<Uint8Array | null>;
}

/// 整理好的 Markdown 和要一起写进容器的图片
export async function buildPrintJob(src: PrintSource): Promise<{ job: PrintJob; files: { name: string; data: Uint8Array }[] }> {
  const files: { name: string; data: Uint8Array }[] = [];
  const byPath = new Map<string, string>();
  let total = 0;
  const image = async (p: string) => {
    const hit = byPath.get(p);
    if (hit) return hit;
    const data = await src.readBlob(p);
    if (!data || total + data.byteLength > MAX_IMAGE_BYTES * 4 || data.byteLength > MAX_IMAGE_BYTES) return null;
    total += data.byteLength;
    const name = `img-${files.length + 1}${(IMAGE_EXT.exec(p)?.[0] ?? ".png").toLowerCase()}`;
    files.push({ name, data });
    const url = `${PRINT_ORIGIN}/_job/${name}`;
    byPath.set(p, url);
    return url;
  };
  const query = src.query ?? (src.notes ? createPrintQuery(src.notes, { path: src.path, content: src.content }, src.today) : undefined);
  const md = await printableMarkdown(src.content, src.path, { paths: src.paths, today: src.today, read: src.read, image, view: src.view, query });
  const t = withTitle(md, src.path);
  // 公司的品牌（颜色、字体、Logo、页眉页脚）：设置里的品牌，浅色背景用的 Logo 写成任务文件 logo-light.<扩展名>
  let brand: PrintBrand | null = null;
  if (src.brand?.enabled) {
    let logo: string | null = null;
    const ref = src.brand.logo.light;
    const data = ref && src.readLogo ? await src.readLogo(ref).catch(() => null) : null;
    if (ref && data) {
      const name = `logo-light.${LOGO_TYPES[ref.mime]}`;
      files.push({ name, data });
      logo = `${PRINT_ORIGIN}/_job/${name}`;
    }
    brand = printBrand(src.brand, logo);
  }
  return { job: { md: t.md, title: t.title, path: src.path, updated: src.updated, today: src.today, ...(brand ? { brand } : {}) }, files };
}

/// PDF 的文件名：标题去掉文件名里不能用的字符
export function pdfFileName(title: string, path: string): string {
  const s = (title || baseName(path)).replace(/[\\/:*?"<>|\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return (s || "note") + ".pdf";
}

/// 容器里运行的脚本（导出给测试：本机用 PRINT_CHROMIUM 指定现成的 Chromium 跑一遍）
export const PRINT_PDF = `
import json, mimetypes, os
from pathlib import Path
from urllib.parse import unquote, urlsplit
os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/pw-browsers")
from playwright.sync_api import sync_playwright

job = json.load(open(os.environ.get("JOB", "job.json")))
d = Path(job["dir"])
web = Path(job["web"]).resolve()
data = json.loads(Path(job["src"]).read_text("utf-8"))
TYPES = {".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".woff": "font/woff",
         ".ttf": "font/ttf", ".svg": "image/svg+xml", ".html": "text/html; charset=utf-8", ".json": "application/json"}

def serve(route):
    url = route.request.url
    if not url.startswith(job["origin"] + "/"):
        return route.abort()
    path = unquote(urlsplit(url).path).lstrip("/")
    if path.startswith("_job/"):
        f = d / Path(path[5:]).name
    else:
        f = (web / path).resolve()
        if not str(f).startswith(str(web)) or not f.is_file():
            f = web / "index.html"
    if not f.is_file():
        return route.fulfill(status=404, body="")
    ctype = TYPES.get(f.suffix.lower()) or mimetypes.guess_type(str(f))[0] or "application/octet-stream"
    route.fulfill(status=200, body=f.read_bytes(), headers={"content-type": ctype})

if not (web / "index.html").is_file():
    raise SystemExit("镜像里没有排版页（/opt/print-web）")
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get("PRINT_CHROMIUM") or None, args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"])
    ctx = b.new_context(timezone_id=job["tz"], locale="zh-CN", viewport={"width": 1000, "height": 1400})
    ctx.route("**/*", serve)
    page = ctx.new_page()
    page.add_init_script("window.__ARDELVA_PRINT__ = " + json.dumps(data, ensure_ascii=False) + ";")
    page.goto(job["origin"] + "/print/export", wait_until="domcontentloaded")
    page.wait_for_function("() => window.__PRINT_STATE__", timeout=job["timeout"] * 1000)
    state = page.evaluate("() => window.__PRINT_STATE__")
    if state != "done":
        raise SystemExit("排版失败：" + str(state))
    page.emulate_media(media="print")
    page.pdf(path=str(d / "out.pdf"), prefer_css_page_size=True, print_background=True)
    b.close()
json.dump({"pdf": str(d / "out.pdf")}, open(d / "result.json", "w"))
`;

/// 在沙盒里生成 PDF；没有沙盒或失败时返回 null
export async function renderPDF(deps: SandboxDeps, job: PrintJob, files: { name: string; data: Uint8Array }[], timeZone: string): Promise<Uint8Array | null> {
  const res = await inSandbox<{ pdf: string }>(deps, new TextEncoder().encode(JSON.stringify(job)), "print.json", PRINT_PDF,
    { web: "/opt/print-web", origin: PRINT_ORIGIN, tz: timeZone, timeout: 90 }, 150, files);
  if (!res) return null;
  try {
    return await res.box.readFile(res.result.pdf);
  } finally {
    await res.cleanup();
  }
}
