// 导入现有文档到知识库：Markdown、Word（docx）、Excel / CSV、附件或 zip（Obsidian / Notion / Typora 的导出、一个文件夹打的包）。
// - Markdown、纯文本（txt）原样存成笔记；文件里指向包内其他文件的相对链接（![](images/a.png)、[页面](sub/page.md)）改成双链，导入后照样能打开
// - docx 转成 Markdown（标题、列表、表格、粗体斜体、链接），图片存进「附件」文件夹并放回原来的位置
// - zip 保留目录结构；其他文件（图片、PDF 等）原样存成文件。包里只有一个顶层文件夹时就用它，否则用 zip 的文件名建一个
// - 和已有的同名时加编号，不覆盖已有内容
// 不引用 cloudflare:workers，可以在 Node 里做单元测试。
import { officeToMarkdown, xlsxSheets } from "../attach/office";
import { parseCSV } from "../tables/csv";
import { LIMITS } from "../tables/types";
import { viewSource, tableViewSpec } from "../views/protocol";
import { readZip } from "../attach/zip";
import { MAX_ATTACHMENT_BYTES, MAX_NOTE_BYTES, importSizeLimit, isMarkdown, parentDir, pathKey } from "./paths";

export { MAX_IMPORT_BYTES, importSizeLimit } from "./paths";
const MAX_ENTRIES = 2000;

export interface ImportDeps {
  /// 知识库里这个路径已经有笔记、文件或文件夹
  taken(path: string): boolean;
  saveNote(path: string, content: string): Promise<void>;
  saveFile(path: string, data: Uint8Array, type: string): Promise<void>;
  /// 由目标知识库提供表格存储；失败时回收本次创建的表，不能跨库写入。
  tables?: {
    workbook?(base: string, sheets: import("../attach/office").WorkbookSheet[]): {
      tables: {id:string;name:string}[]; summary: {linked:number;staticCells:number};
    };
    create(name: string, rows: string[][]): { id: string; name: string };
    remove(id: string): void;
  };
  /// 存进「附件」文件夹，返回附件的文件名（同样内容已经有了就用那个）
  storeAttachment(data: Uint8Array, filename: string, type: string): Promise<string>;
}

export interface ImportResult {
  document?: import("./types").NoteMeta;
  /// 导入后的笔记路径（按包里的顺序）
  notes: string[];
  files: string[];
  tables: { id: string; name: string; path: string; source: string }[];
  warnings: { name: string; reason: string }[];
  /// 持久化的本次导入清单，用于后续对话整理。
  report?: string;
  /// 导入到的顶层文件夹（zip）或笔记（单个文件）
  root: string;
  skipped: { name: string; reason: string }[];
}

export class ImportError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
  pdf: "application/pdf", txt: "text/plain", csv: "text/csv", html: "text/html", htm: "text/html", json: "application/json",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", mp4: "video/mp4", mov: "video/quicktime",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
/// docx 里能在网页、App 里直接显示的图片（EMF / WMF 等矢量图跳过）
const WEB_IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"]);
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/i;

const extOf = (n: string) => { const i = n.lastIndexOf("."); return i > 0 ? n.slice(i + 1).toLowerCase() : ""; };
const typeOf = (n: string) => TYPES[extOf(n)] ?? "application/octet-stream";

/// 路径里的一段：去掉知识库路径里不能用的字符（链接语法里的 # ^ [ ] | 也去掉），保留扩展名
export function cleanSegment(seg: string): string {
  const s = seg.normalize("NFC").replace(/[\u0000-\u001f<>:"|?*\\#^[\]]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  const i = s.lastIndexOf(".");
  const [stem, ext] = i > 0 ? [s.slice(0, i).trim(), s.slice(i)] : [s, ""];
  return ((stem.slice(0, 80).trim() || "未命名") + ext).trim();
}

/// 包里要跳过的条目：系统文件、隐藏文件
function junk(path: string): boolean {
  return path.split("/").some((s) => (s.startsWith(".") && s !== "." && s !== "..") || s === "__MACOSX" || /^(thumbs\.db|desktop\.ini)$/i.test(s));
}

function decodeText(data: Uint8Array): string {
  let s: string;
  try { s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data); } catch {
    try { s = new TextDecoder("gbk").decode(data); } catch { s = new TextDecoder().decode(data); }
  }
  return s.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

/// 相对路径解析："a/b" + "../c.png" → "a/c.png"；跳出包外返回 null
function join(dir: string, rel: string): string | null {
  const parts = dir ? dir.split("/") : [];
  for (const c of rel.split("/")) {
    if (c === "..") { if (!parts.length) return null; parts.pop(); }
    else if (c && c !== ".") parts.push(c);
  }
  return parts.join("/");
}

/// Markdown 里指向包内文件的相对链接改成双链（图片 ![[路径]]、页面 [[路径|文字]]）；网址、锚点、找不到的保持原样
export function relinkMarkdown(md: string, from: string, map: Map<string, string>): string {
  const lookup = (raw: string): string | null => {
    if (/^[a-z][\w+.-]*:/i.test(raw) || raw.startsWith("#") || raw.startsWith("/")) return null;
    let t = raw.replace(/[?#].*$/, "");
    try { t = decodeURIComponent(t); } catch { /* 保持原样 */ }
    const p = join(parentDir(from), t.normalize("NFC"));
    return p == null ? null : map.get(pathKey(p)) ?? null;
  };
  // 代码块里的不动
  return md.split(/(^```[\s\S]*?^```[ \t]*$|^~~~[\s\S]*?^~~~[ \t]*$|`[^`\n]+`)/m).map((part, i) => {
    if (i % 2 === 1) return part;
    return part.replace(/(!?)\[((?:[^\][\n]|\[[^\]\n]*\])*)\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g, (m, bang: string, text: string, target: string) => {
      const to = lookup(target.replace(/^<|>$/g, ""));
      if (!to) return m;
      const link = isMarkdown(to) ? to.replace(/\.md$/i, "") : to;
      if (bang || (IMAGE_EXT.test(to) && !text.trim())) return `![[${link}]]`;
      const label = text.replace(/\|/g, "/").trim();
      return label && label !== link.split("/").pop() ? `[[${link}|${label}]]` : `[[${link}]]`;
    });
  }).join("");
}

interface Entry { path: string; data: () => Promise<Uint8Array | null>; size: number }

/// 导入一个文件或 ZIP（Markdown、Word、Excel、CSV、附件）到 folder（"" 是知识库根目录）
export async function importDocuments(name: string, data: Uint8Array, folder: string, deps: ImportDeps): Promise<ImportResult> {
  if (!data.byteLength) throw new ImportError("文件是空的");
  const limit = importSizeLimit(name);
  if (data.byteLength > limit) throw new ImportError(`文件超过 ${limit / 1024 / 1024} MiB`, 413);
  const ext = extOf(name);
  const fileName = cleanSegment(name.split(/[\\/]/).pop() ?? name);
  let entries: Entry[];
  let wrap: string | null = null;
  if (ext === "zip") {
    let zip;
    try { zip = readZip(data); } catch { throw new ImportError("不是有效的 zip 文件"); }
    const names = zip.names().filter((n) => !n.replace(/\\/g, "/").endsWith("/") && !junk(n.replace(/\\/g, "/")));
    if (!names.length) throw new ImportError("压缩包里没有可以导入的文件");
    if (names.length > MAX_ENTRIES) throw new ImportError(`压缩包里的文件太多（最多 ${MAX_ENTRIES} 个）`);
    entries = names.map((n) => ({ path: n.replace(/\\/g, "/"), size: zip.size(n), data: () => zip.bytes(n) }));
    // 只有一个顶层文件夹时就用它，否则以 zip 的文件名建文件夹
    const tops = new Set(entries.map(({ path: n }) => (n.includes("/") ? n.slice(0, n.indexOf("/")) : "")));
    if (tops.size !== 1 || tops.has("")) wrap = fileName.replace(/\.zip$/i, "");
  } else {
    entries = [{ path: fileName, size: data.byteLength, data: async () => data }];
  }

  const base = folder.replace(/^\/+|\/+$/g, "");
  const under = (rel: string) => (base ? `${base}/${rel}` : rel);
  const skipped: ImportResult["skipped"] = [];
  const warnings: ImportResult["warnings"] = [];
  const tables: ImportResult["tables"] = [];

  // 包里的路径 → 知识库里的路径
  const planned = new Set<string>();
  const topRename = new Map<string, string>();
  const free = (p: string, isDir: boolean): string => {
    const m = isDir ? [p, p, ""] : /^(.*?)(\.[^./]*)?$/.exec(p)!;
    for (let i = 1; ; i++) {
      const c = i === 1 ? p : `${m[1]} ${i}${m[2] ?? ""}`;
      if (!deps.taken(c) && !planned.has(pathKey(c)) && ![...planned].some((x) => x.startsWith(pathKey(c) + "/"))) return c;
    }
  };
  const map = new Map<string, string>(); // pathKey(包内路径) → 知识库路径
  const plan: { src: Entry; to: string; kind: "md" | "docx" | "table" | "file"; original?: string }[] = [];
  for (const e of entries) {
    if (e.path.startsWith("/") || /^[a-z]:/i.test(e.path) || e.path.split("/").some((s) => s === ".." || s === ".")) {
      skipped.push({ name: e.path, reason: "不安全的压缩包路径" }); continue;
    }
    const segs = (wrap ? [wrap, ...e.path.split("/")] : e.path.split("/")).filter(Boolean).map(cleanSegment);
    const leafExt = extOf(segs[segs.length - 1]);
    // 纯文本（txt）和 Markdown 一样存成笔记、原文不动；超过单篇笔记上限的原样存成文件
    const text = leafExt === "txt" && e.size <= MAX_NOTE_BYTES;
    const kind = leafExt === "md" || leafExt === "markdown" || text ? "md" : leafExt === "docx" ? "docx" : /^(xlsx|csv|tsv)$/.test(leafExt) ? "table" : "file";
    if (kind !== "file") segs[segs.length - 1] = segs[segs.length - 1].replace(/\.(md|markdown|txt|docx|xlsx|csv|tsv)$/i, "") + ".md";
    // 顶层文件夹已经存在：整个导入换一个名字（「资料 2」），不和已有的混在一起
    if (segs.length > 1) {
      const top = segs[0];
      if (!topRename.has(top)) topRename.set(top, free(under(top), true).slice(base ? base.length + 1 : 0));
      segs[0] = topRename.get(top)!;
    }
    let to = under(segs.join("/"));
    if (to.length > 280) { skipped.push({ name: e.path, reason: "路径太长" }); continue; }
    to = free(to, false);
    planned.add(pathKey(to));
    map.set(pathKey(e.path.normalize("NFC")), to);
    const original = kind === "table" ? free(to.replace(/\.md$/i, `.${leafExt}`), false) : undefined;
    if (original) planned.add(pathKey(original));
    plan.push({ src: e, to, kind, original });
  }

  const notes: string[] = [], files: string[] = [];
  // 先存文件（图片等），笔记里的链接一存进去就能解析
  for (const p of plan.filter((x) => x.kind === "file" || x.kind === "table")) {
    if (p.src.size > MAX_ATTACHMENT_BYTES) { skipped.push({ name: p.src.path, reason: "超过 50 MiB" }); continue; }
    const bytes = await p.src.data().catch(() => null);
    if (!bytes) { skipped.push({ name: p.src.path, reason: "读不出来" }); continue; }
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) { skipped.push({ name: p.src.path, reason: "超过 50 MiB" }); continue; }
    const target = p.original ?? p.to;
    try { await deps.saveFile(target, bytes, typeOf(target)); files.push(target);
      if (/\.(doc|xls)$/i.test(target)) warnings.push({ name: p.src.path, reason: "旧版 Office 文件已保留为附件，请另存为 .docx 或 .xlsx 后转换" });
    } catch (err) { skipped.push({ name: p.src.path, reason: msg(err) }); }
  }
  for (const p of plan.filter((x) => x.kind !== "file").sort((a, b) => Number(b.kind === "table") - Number(a.kind === "table"))) {
    if (p.kind === "table" && !files.includes(p.original!)) { map.delete(pathKey(p.src.path.normalize("NFC"))); continue; }
    if (p.src.size > MAX_ATTACHMENT_BYTES) { skipped.push({ name: p.src.path, reason: "超过 50 MiB" }); continue; }
    const bytes = await p.src.data().catch(() => null);
    if (!bytes) {
      skipped.push({ name: p.src.path, reason: "读不出来" });
      if (p.original) map.set(pathKey(p.src.path.normalize("NFC")), p.original);
      continue;
    }
    if (p.kind === "table") {
      // 原文件保存成功后才转换；失败仍可从附件恢复，不把部分转换冒充完整成功。
      const created: { id: string; name: string }[] = [];
      try {
        if (!deps.tables) throw new Error("当前知识库暂不支持表格转换，已保留原文件");
        const excel = /\.xlsx$/i.test(p.src.path) ? await xlsxSheets(bytes) : null;
        const sheets = excel ?? [{ name: p.to.split("/").pop()!.replace(/\.md$/i, ""), rows: parseCSV(decodeText(bytes)) }];
        const usable = sheets.filter((s) => s.rows.some((r) => r.some((c) => c.trim())));
        if (!usable.length) throw new Error("没有非空工作表，已保留原文件");
        // importNew 会截断超限数据，这里提前拒绝，避免静默丢失。
        for (const sheet of usable) {
          if (sheet.rows.length > LIMITS.rowsPerTable + 1 || sheet.rows.some((r) => r.length > LIMITS.columns))
            throw new Error(`工作表「${sheet.name}」超过表格行列上限，已保留原文件`);
        }
        let report = "各非空工作表已转为表格，第一行作为列名；公式使用已保存的值，格式和原公式保留在原文件中";
        if (excel && usable.length > 1 && deps.tables.workbook) {
          const result = deps.tables.workbook(p.to.replace(/\.md$/i, ""), excel.filter(s => usable.includes(s)));
          created.push(...result.tables.map(({id,name}) => ({id,name})));
          report = `已将 ${created.length} 张工作表导入同一个工作簿，第一行作为列名。已转换 ${result.summary.linked} 个公式，${result.summary.staticCells} 个仅保留保存值或公式文本。原文件已保留。`;
        } else for (const sheet of usable) {
          const width = Math.max(...sheet.rows.map((r) => r.length));
          const rows = [Array.from({ length: width }, (_, i) => sheet.rows[0]?.[i] ?? ""), ...sheet.rows.slice(1)];
          created.push(deps.tables.create(`${p.to.replace(/\.md$/i, "")} - ${sheet.name}`, rows));
        }
        const content = `[[${p.original}]]\n\n` + created.map((t) => viewSource(tableViewSpec(t.id))).join("\n\n") + "\n";
        await deps.saveNote(p.to, content);
        notes.push(p.to);
        tables.push(...created.map((t) => ({ ...t, path: p.to, source: p.original! })));
        warnings.push({ name: p.src.path, reason: report });
      } catch (err) {
        for (const t of created) {
          try { deps.tables!.remove(t.id); }
          catch (cleanup) {
            tables.push({ ...t, path: p.original!, source: p.original! });
            warnings.push({ name: p.src.path, reason: `表格「${t.name}」回收失败：${msg(cleanup)}` });
          }
        }
        warnings.push({ name: p.src.path, reason: msg(err) });
        map.set(pathKey(p.src.path.normalize("NFC")), p.original!);
      }
      continue;
    }
    let content: string;
    try {
      content = p.kind !== "md" ? await docxToNote(bytes, p.to, deps)
        : extOf(p.src.path) === "txt" ? decodeText(bytes)
        : relinkMarkdown(decodeText(bytes), p.src.path.normalize("NFC"), map);
    } catch (err) { skipped.push({ name: p.src.path, reason: msg(err) }); continue; }
    if (new TextEncoder().encode(content).byteLength > MAX_NOTE_BYTES) { skipped.push({ name: p.src.path, reason: "超过 1 MB" }); continue; }
    try { await deps.saveNote(p.to, content); notes.push(p.to); } catch (err) { skipped.push({ name: p.src.path, reason: msg(err) }); }
  }
  if (!notes.length && !files.length) throw new ImportError(skipped.length ? `没有导入任何内容：${skipped.slice(0, 3).map((s) => `${s.name}（${s.reason}）`).join("、")}` : "没有可以导入的内容");
  const top = topRename.values().next().value;
  const first = plan[0];
  const root = plan.length === 1 || !top ? (notes.includes(first.to) ? first.to : first.original ?? first.to) : under(top);
  return { notes, files, tables, root, skipped, warnings };
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/// docx → 笔记：图片存进附件，在原来的位置放 ![[附件]]
async function docxToNote(data: Uint8Array, notePath: string, deps: ImportDeps): Promise<string> {
  const tokens: string[] = [];
  let res;
  try {
    res = await officeToMarkdown(data, "docx", { image: (p) => { tokens.push(p); return `\u0000IMG${tokens.length - 1}\u0000`; } });
  } catch (e) { throw new Error(`读不出 Word 内容：${msg(e)}`); }
  const names = new Map<number, string | null>();
  const stem = notePath.split("/").pop()!.replace(/\.md$/i, "");
  for (const [i, p] of tokens.entries()) {
    const ext = extOf(p);
    if (!WEB_IMAGES.has(ext) || res.zip.size(p) > MAX_ATTACHMENT_BYTES) { names.set(i, null); continue; }
    const bytes = await res.zip.bytes(p).catch(() => null);
    names.set(i, bytes ? await deps.storeAttachment(bytes, `${stem}-${p.split("/").pop()}`, TYPES[ext]).catch(() => null) : null);
  }
  // 表格里的图片留在格子里，其他的单独成段
  const md = res.out.markdown.split("\n").map((line) => line.replace(/\u0000IMG(\d+)\u0000/g, (_, n: string) => {
    const a = names.get(Number(n));
    if (!a) return "";
    return line.startsWith("|") ? `![[${a}]]` : `\n\n![[${a}]]\n\n`;
  })).join("\n").replace(/[ \t]*\n\n+[ \t]*/g, "\n\n").replace(/^(\s*- )\n\n/gm, "$1").trim();
  if (!md) throw new Error("文档里没有可以导入的内容");
  return md + "\n";
}
