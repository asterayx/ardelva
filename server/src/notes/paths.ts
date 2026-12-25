// 笔记库的路径规则和 Markdown 解析（标题、标签、双链）。
// 网页和服务器共用（不依赖 Workers 类型），iOS 端按同样的规则实现。

export const MAX_NOTE_BYTES = 1024 * 1024;        // 单篇 Markdown 上限 1 MB
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 笔记附件（图片等）上限 50 MiB
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;    // 导入的 ZIP 上限 100 MiB

/// 导入文档：ZIP 请求允许 100 MiB，单个文档与库内文件一样最多 50 MiB。
/// 导入的 Markdown 原文是否一定超过单篇笔记的上限（导入时按 UTF-8 存，上限 MAX_NOTE_BYTES）。
/// UTF-16 文件转成 UTF-8 可能变小，看不准，交给服务器判断；其余编码转成 UTF-8 不会变小。head：文件开头两个字节。
export function markdownTooLarge(name: string, size: number, head: Uint8Array): boolean {
  if (!isMarkdown(name) || size <= MAX_NOTE_BYTES) return false;
  const utf16 = head.length >= 2 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff));
  return !utf16;
}

export function importSizeLimit(name: string): number {
  return /\.zip$/i.test(name) ? MAX_IMPORT_BYTES : MAX_ATTACHMENT_BYTES;
}
export const MAX_PATH = 300;

/// 规范化并校验路径：NFC、用 / 分隔、不以 / 开头、没有 . / .. / 空段 / 隐藏段 / 非法字符。
/// 不合法返回 null
export function normalizePath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const p = raw.normalize("NFC").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "").trim();
  if (!p || p.length > MAX_PATH) return null;
  for (const s of p.split("/")) {
    if (!s || s !== s.trim() || s.startsWith(".")) return null;
    if (/[\u0000-\u001f<>:"|?*]/.test(s)) return null;
  }
  return p;
}

/// 大小写不敏感的唯一键（iOS 的文件系统默认不区分大小写）
export const pathKey = (p: string) => p.normalize("NFC").toLowerCase();

export const isMarkdown = (p: string) => /\.(md|markdown)$/i.test(p);

/// 文件名去掉扩展名
export function baseName(p: string): string {
  const name = p.split("/").pop() ?? p;
  return isMarkdown(name) ? name.replace(/\.(md|markdown)$/i, "") : name;
}

export const parentDir = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/// 把任意文字变成可用的文件名（去掉非法字符，限制长度）
export function safeFileName(title: string, fallback = "未命名"): string {
  const s = title.normalize("NFC").replace(/[\u0000-\u001f<>:"|?*\\/#^[\]]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  return (s || fallback).slice(0, 80).trim();
}

/// 从 Markdown 正文提取默认标题：剥离行内格式（粗体、链接、代码等）并按 Unicode 码点截断，避免半截 `**` 或文件名与标题不一致
export function plainMarkdownTitle(s: string, max = 40): string {
  const line = s
    .split("\n")
    .map((l) => l
      .trim()
      .replace(/^#+\s*/, "")
      .replace(/^>+\s*/, "")
      .replace(/^(?:[-*+]|\d+\.)\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
      .replace(/\[\[([^\]]+)\]\]/g, "$1")
      .replace(/[`*_~]+/g, "")
      .replace(/\s+/g, " ")
      .trim())
    .find(Boolean) ?? "";
  return Array.from(line).slice(0, max).join("").trim();
}

export interface WikiLink {
  /// 链接目标（不含 #标题 和 |别名），原样
  target: string;
  heading?: string;
  alias?: string;
  embed: boolean;
}

/// 去掉代码块和行内代码，避免把代码里的 [[ ]] / #tag 当真
function stripCode(md: string): string {
  return md.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "").replace(/`[^`\n]*`/g, "");
}

/// 解析 [[目标#标题|别名]]、![[嵌入]]、以及指向 .md 的普通链接 [文字](相对路径.md)
export function parseLinks(md: string): WikiLink[] {
  const body = stripCode(md);
  const out: WikiLink[] = [];
  for (const m of body.matchAll(/(!?)\[\[([^\[\]\n]+?)\]\]/g)) {
    const [raw, alias] = m[2].split("|", 2);
    const hash = raw.indexOf("#");
    const target = hash >= 0 ? raw.slice(0, hash) : raw;
    const heading = hash >= 0 ? raw.slice(hash + 1) : undefined;
    if (!target.trim() && !heading) continue;
    out.push({ target: target.trim(), heading: heading?.trim() || undefined, alias: alias?.trim() || undefined, embed: m[1] === "!" });
  }
  for (const m of body.matchAll(/(!?)\[[^\]\n]*\]\(([^)\s]+\.(?:md|markdown))(#[^)\s]*)?\)/gi)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(m[2])) continue; // 外部网址
    let t: string;
    try { t = decodeURIComponent(m[2]); } catch { t = m[2]; }
    out.push({ target: t.replace(/^\.\//, ""), heading: m[3]?.slice(1) || undefined, embed: m[1] === "!" });
  }
  return out;
}

/// 链接目标的匹配键：取最后一段、去掉 .md、小写。按文件名解析，和 Obsidian 的「最短路径」一致
export function linkKey(target: string): string {
  return baseName(target.replace(/\\/g, "/")).normalize("NFC").toLowerCase();
}

/// 在一组笔记路径里解析链接目标：先精确匹配路径，再按文件名，同名多个时取离来源最近（同目录优先）、路径最短的
export function resolveLink(target: string, paths: string[], from?: string): string | null {
  const t = target.replace(/^\/+/, "");
  const withExt = isMarkdown(t) ? t : `${t}.md`;
  const exact = paths.find((p) => pathKey(p) === pathKey(withExt) || pathKey(p) === pathKey(t));
  if (exact) return exact;
  const key = linkKey(t);
  const hits = paths.filter((p) => linkKey(p) === key);
  if (!hits.length) return null;
  const dir = from ? parentDir(from) : "";
  hits.sort((a, b) => Number(parentDir(b) === dir) - Number(parentDir(a) === dir) || a.split("/").length - b.split("/").length || a.length - b.length);
  return hits[0];
}

/// 去掉开头的 YAML frontmatter，返回 [frontmatter 原文, 正文]
export function splitFrontmatter(md: string): [string, string] {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  return m ? [m[1], md.slice(m[0].length)] : ["", md];
}

/// 标题：frontmatter 的 title，或第一个一级标题，否则用文件名
export function noteTitle(md: string, path: string): string {
  const [fm, body] = splitFrontmatter(md);
  const t = fm.match(/^title:\s*["']?(.+?)["']?\s*$/m)?.[1];
  if (t) return t.trim();
  const h = stripCode(body).match(/^#\s+(.+?)\s*#*\s*$/m)?.[1];
  return h?.trim() || baseName(path);
}

/// frontmatter 里的列表属性：「key: [a, b]」「key:\n  - a」「key: a」三种写法
export function frontmatterList(fm: string, key: string): string[] {
  const out: string[] = [];
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const inline = new RegExp(`^${k}:\\s*\\[(.*)\\]\\s*$`, "m").exec(fm)?.[1];
  if (inline !== undefined) inline.split(",").forEach((t) => out.push(t));
  const block = new RegExp(`^${k}:[ \\t]*\\n((?:[ \\t]*-[ \\t]*.+\\n?)+)`, "m").exec(fm)?.[1];
  if (block) block.split("\n").forEach((l) => out.push(l.replace(/^\s*-\s*/, "")));
  const single = new RegExp(`^${k}:[ \\t]*([^\\[\\s].*)$`, "m").exec(fm)?.[1];
  if (single) out.push(single);
  return out.map((t) => t.trim().replace(/^["']+|["']+$/g, "").trim()).filter(Boolean);
}

/// 别名：frontmatter 的 aliases（或 alias）
export function parseAliases(md: string): string[] {
  if (!md.startsWith("---")) return [];
  const [fm] = splitFrontmatter(md);
  return [...new Set([...frontmatterList(fm, "aliases"), ...frontmatterList(fm, "alias")])];
}

/// 图标：frontmatter 的 icon（emoji 或内置图标名，见 icons.ts）；没有时为 null
export function parseIconProp(md: string): string | null {
  if (!md.startsWith("---")) return null;
  const [fm] = splitFrontmatter(md);
  const v = /^icon:[ \t]*(.+?)[ \t]*$/m.exec(fm)?.[1]?.replace(/^["']+|["']+$/g, "").trim();
  return v || null;
}

/// 标签：正文里的 #标签（支持中文和 a/b 层级）+ frontmatter 的 tags
export function parseTags(md: string): string[] {
  const [fm, body] = splitFrontmatter(md);
  const tags = new Set<string>();
  const inline = fm.match(/^tags:\s*\[(.*)\]\s*$/m)?.[1];
  if (inline) inline.split(",").forEach((t) => add(t));
  const block = fm.match(/^tags:\s*\n((?:\s*-\s*.+\n?)+)/m)?.[1];
  if (block) block.split("\n").forEach((l) => add(l.replace(/^\s*-\s*/, "")));
  const single = fm.match(/^tags:[ \t]*([^\[\s].*)$/m)?.[1];
  if (single) single.split(/[,\s]+/).forEach((t) => add(t));
  // 行首或空白后的 #，后面不是空格、不是 #（排除标题）
  const visible=stripCode(body).replace(/^([ \t]*(?:[-*+]|\d+[.)])\s+\[.\]\s+.*)$/gm,line=>line.replace(/\s#gtd\/(inbox|next|waiting|someday|reference)(?=\s|$)/g,""));
  for (const m of visible.matchAll(/(?:^|[\s(（，,。])#(?!(?=[0-9A-Fa-f]{0,7}\d)(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})(?![\p{L}\p{N}_\-/]))([\p{L}\p{N}_][\p{L}\p{N}_\-/]*)/gu)) add(m[1]);
  return [...tags];
  function add(t: string) {
    const v = t.trim().replace(/^["'#]+|["']+$/g, "");
    if (v && !/^\d+$/.test(v)) tags.add(v);
  }
}

/// 预建路径索引，供批量移动目录时 O(1) 解析短链接
export function createLinkResolver(paths: string[]): (target: string, from?: string) => string | null {
  const byPath = new Map<string, string>();
  const byKey = new Map<string, string[]>();
  for (const p of paths) {
    const pk = pathKey(p);
    if (!byPath.has(pk)) byPath.set(pk, p);
    const lk = linkKey(p);
    const list = byKey.get(lk);
    if (list) list.push(p);
    else byKey.set(lk, [p]);
  }
  return (target: string, from?: string): string | null => {
    const t = target.replace(/^\/+/, "");
    const withExt = isMarkdown(t) ? t : `${t}.md`;
    const exact = byPath.get(pathKey(withExt)) ?? byPath.get(pathKey(t));
    if (exact) return exact;
    const hits = byKey.get(linkKey(t));
    if (!hits || !hits.length) return null;
    if (hits.length === 1) return hits[0];
    const dir = from ? parentDir(from) : "";
    let best = hits[0];
    let bestSame = parentDir(best) === dir ? 1 : 0;
    let bestDepth = best.split("/").length;
    for (let i = 1; i < hits.length; i++) {
      const h = hits[i];
      const same = parentDir(h) === dir ? 1 : 0;
      const depth = h.split("/").length;
      if (same > bestSame || (same === bestSame && (depth < bestDepth || (depth === bestDepth && h.length < best.length)))) {
        best = h;
        bestSame = same;
        bestDepth = depth;
      }
    }
    return best;
  };
}

/// 批量把笔记里指向 oldPath → newPath 的链接单遍改写，避免目录移动时 O(K*P*L*N) 重复扫描
export function rewriteLinksBatch(
  md: string,
  renames: ReadonlyMap<string, string>,
  resolve: (target: string) => string | null,
): string | null {
  if (!renames.size) return null;
  const byOldNoExt = new Map<string, { oldPath: string; newPath: string }>();
  const byOldKey = new Map<string, { oldPath: string; newPath: string }[]>();
  for (const [oldPath, newPath] of renames) {
    byOldNoExt.set(oldPath.replace(/\.(md|markdown)$/i, "").toLowerCase(), { oldPath, newPath });
    const k = linkKey(oldPath);
    const list = byOldKey.get(k);
    if (list) list.push({ oldPath, newPath });
    else byOldKey.set(k, [{ oldPath, newPath }]);
  }
  let changed = false;
  const out = md.split(/(^```[\s\S]*?^```[ \t]*$|^~~~[\s\S]*?^~~~[ \t]*$|`[^`\n]+`)/m).map((part, i) => i % 2 ? part : part.replace(/(!?)\[\[([^\[\]\n]+?)\]\]/g, (all, bang: string, inner: string) => {
    const bar = inner.indexOf("|");
    const raw = bar >= 0 ? inner.slice(0, bar) : inner;
    const alias = bar >= 0 ? inner.slice(bar + 1) : undefined;
    const hash = raw.indexOf("#");
    const target = hash >= 0 ? raw.slice(0, hash) : raw;
    const heading = hash >= 0 ? raw.slice(hash + 1) : undefined;
    const t = target.trim();
    if (!t) return all;
    let hit: { oldPath: string; newPath: string } | undefined;
    if (t.includes("/")) {
      const candidate = byOldNoExt.get(t.replace(/\.(md|markdown)$/i, "").toLowerCase());
      if (candidate && resolve(t) === candidate.oldPath) hit = candidate;
    } else {
      const candidates = byOldKey.get(linkKey(t));
      if (candidates?.length) {
        const resolved = resolve(t);
        if (resolved) hit = candidates.find((c) => c.oldPath === resolved);
      }
    }
    if (!hit) return all;
    changed = true;
    const nt = t.includes("/") ? hit.newPath.replace(/\.(md|markdown)$/i, "") : baseName(hit.newPath);
    return `${bang}[[${nt}${heading !== undefined ? `#${heading}` : ""}${alias !== undefined ? `|${alias}` : ""}]]`;
  })).join("");
  return changed ? out : null;
}

/// 把笔记里指向 oldPath 的链接改成指向 newPath（重命名/移动后用）。返回改过的文本，没改返回 null
export function rewriteLinks(md: string, oldPath: string, newPath: string, resolve?: (target: string) => string | null): string | null {
  const oldKey = linkKey(oldPath);
  const newName = baseName(newPath);
  const oldNoExt = oldPath.replace(/\.(md|markdown)$/i, "").toLowerCase();
  let changed = false;
  const out = md.split(/(^```[\s\S]*?^```[ \t]*$|^~~~[\s\S]*?^~~~[ \t]*$|`[^`\n]+`)/m).map((part, i) => i % 2 ? part : part.replace(/(!?)\[\[([^\[\]\n]+?)\]\]/g, (all, bang: string, inner: string) => {
    const bar = inner.indexOf("|");
    const raw = bar >= 0 ? inner.slice(0, bar) : inner;
    const alias = bar >= 0 ? inner.slice(bar + 1) : undefined;
    const hash = raw.indexOf("#");
    const target = hash >= 0 ? raw.slice(0, hash) : raw;
    const heading = hash >= 0 ? raw.slice(hash + 1) : undefined;
    const t = target.trim();
    if (!t) return all;
    // 写了路径的必须路径一致；只写文件名的按文件名
    const match = t.includes("/") ? t.replace(/\.(md|markdown)$/i, "").toLowerCase() === oldNoExt : linkKey(t) === oldKey;
    if (!match || (resolve && resolve(t) !== oldPath)) return all;
    changed = true;
    const nt = t.includes("/") ? newPath.replace(/\.(md|markdown)$/i, "") : newName;
    return `${bang}[[${nt}${heading !== undefined ? `#${heading}` : ""}${alias !== undefined ? `|${alias}` : ""}]]`;
  })).join("");
  return changed ? out : null;
}

/// 冲突副本的文件名：「名字（冲突副本 设备 MM-DD HHmm）.md」
/// 冲突副本的原文路径（「名字（冲突副本 设备 MM-DD HHmm）.md」→「名字.md」），不是冲突副本时为 null
export function conflictOriginal(p: string): string | null {
  const m = /^(.*)（冲突副本 [^（）]*）(\.[^./]+)$/.exec(p);
  return m ? m[1] + m[2] : null;
}

export function conflictPath(p: string, device: string, now: Date, tz: string, exists: (p: string) => boolean): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(now).reduce<Record<string, string>>((o, x) => ((o[x.type] = x.value), o), {});
  const stamp = `${parts.month}-${parts.day} ${parts.hour}${parts.minute}`;
  const dir = parentDir(p);
  const ext = p.match(/\.[^./]+$/)?.[0] ?? "";
  const name = baseName(p);
  const dev = safeFileName(device || "其他设备").slice(0, 20);
  for (let i = 1; ; i++) {
    const n = `${name}（冲突副本 ${dev} ${stamp}${i > 1 ? ` ${i}` : ""}）${ext}`;
    const full = dir ? `${dir}/${n}` : n;
    if (!exists(full)) return full;
  }
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const h = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
