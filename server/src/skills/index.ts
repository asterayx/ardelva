// 技能（Agent Skills）：笔记库「技能」文件夹里每个子文件夹是一个技能，里面的 SKILL.md 是说明
// （和 Anthropic Agent Skills 同一个格式：开头 YAML 写 name、description，正文是做法；同一个文件夹里可以有脚本、模板、Logo 等文件）。
// - 系统提示里只放每个技能的名字和一句说明；做相关的事之前助理调用 skill_load 读完整的 SKILL.md，
//   同时把这个技能的全部文件复制进对话的代码沙盒（/workspace/skills/<文件夹>/），run_python 可以直接用里面的脚本和模板。
// - 导入：上传 zip，或者填 GitHub 地址（公开仓库，可以指到仓库里的某个文件夹）。一个包里有几个 SKILL.md 就装几个技能，
//   同名的技能整个替换（技能文件夹里多出来的旧文件删掉）。来源记在 skill_sources 表里，「更新」时按原来的地址重新导入。
import { readZip } from "../attach/zip";
import { ToolError, argString, Schema, type AgentToolDef, type ToolContext } from "../tool";
import type { NotesService } from "../notes";
import { isMarkdown, normalizePath, parseLinks, pathKey, MAX_ATTACHMENT_BYTES } from "../notes/paths";
import { sandboxName, WORKDIR, type SandboxGetter } from "../tools/sandbox";
import { BUILTIN_SKILLS, builtinFiles, builtinSkill, builtinText, type BuiltinLang } from "./builtin";
import { brandHasContent, brandTheme, LOGO_TYPES, withDefaultFonts, type BrandConfig, type LogoRef } from "../notes/brand";
import { limitedBody } from "../requestLimit";
import { SkillSandboxSync } from "./sync";

/// 中文的技能文件夹名；实际用哪个见 SkillsService.dir()（英文账号是 Skills，已有「技能」文件夹时接着用它，见 notes/lang.ts 的 localName）
export const SKILLS_DIR = "技能";
const SKILL_FILE = "SKILL.md";
const MAX_SKILLS_PER_IMPORT = 50;
const MAX_FILES_PER_SKILL = 300;
const MAX_IMPORT_BYTES = 60 * 1024 * 1024;
const MAX_SKILL_BYTES = 50 * 1024 * 1024;
const MAX_DESCRIPTION = 1024;
const MAX_READ_CHARS = 60_000;
/// SKILL.md 里 [[链接]] 引用的知识库页面：最多带几篇、总共多少字
const MAX_REFS = 20;
const MAX_REF_CHARS = 40_000;

export interface SkillInfo {
  /// 技能文件夹名（「技能/」下面那一层）
  folder: string;
  name: string;
  description: string;
  /// SKILL.md 的路径和 id（打开用）
  path: string;
  id: string;
  files: number;
  size: number;
  mtime: number;
  /// 从哪里导入的（zip 文件名或 GitHub 地址）；自己写的没有
  source: string | null;
}

export interface ImportResult { imported: SkillInfo[]; errors: string[]; /** 新建的知识库页面（内置技能需要的资料页，例如品牌规范） */ created?: string[] }

/// 「知识库 → 技能」里的内置技能（随应用发布，一键添加）
export interface BuiltinSkillInfo {
  id: string;
  name: string;
  description: string;
  /// 装到「技能/」下的哪个文件夹
  folder: string;
  installed: boolean;
  /// 需要的知识库页面（[[名字]]），没有时添加会新建模板
  page: string | null;
}

/// skill_sources 里内置技能的来源写法
const BUILTIN_PREFIX = "builtin:";

export class SkillError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

interface Deps {
  sql: SqlStorage;
  bucket: R2Bucket;
  notes: NotesService;
  /// 沙盒（没部署沙盒时不提供）
  sandbox?: SandboxGetter | null;
  fetch?: typeof fetch;
  /// 设置里的品牌（设置 → 品牌）和读 Logo 文件：加载内置的「品牌」技能时附上，Logo 复制进沙盒
  resolveBrand?: () => Promise<import("../notes/brandChoice").BrandSource>;
  brand?: () => BrandConfig | null;
  brandLogo?: (ref: LogoRef) => Promise<Uint8Array | null>;
}

/// SKILL.md 开头的 name、description（支持引号、`>` / `|` 多行写法）
export function parseSkillHeader(md: string): { name: string; description: string; body: string } {
  const m = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(md);
  if (!m) return { name: "", description: "", body: md };
  const lines = m[1].split(/\r?\n/);
  const fields: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const km = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!km) continue;
    let v = km[2].trim();
    if (/^[>|][+-]?$/.test(v)) {
      const folded = v.startsWith(">");
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1].trim() === "")) block.push(lines[++i].trim());
      v = folded ? block.filter(Boolean).join(" ") : block.join("\n").trim();
    } else {
      // 普通标量后面缩进的续行
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s*-/.test(lines[i + 1])) v += " " + lines[++i].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.startsWith('"') ? v.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n") : v.slice(1, -1).replace(/''/g, "'");
      }
    }
    fields[km[1].toLowerCase()] = v;
  }
  return { name: fields.name ?? "", description: fields.description ?? "", body: md.slice(m[0].length) };
}

/// 技能文件夹名：用 name（去掉不能当路径的字符），没有时用原来的文件夹名
export function skillFolderName(name: string, fallback: string): string {
  const clean = (s: string) => s.normalize("NFC").replace(/[\u0000-\u001f<>:"|?*\\/]/g, "-").replace(/^\.+/, "").trim().slice(0, 80);
  return clean(name) || clean(fallback) || "skill";
}

/// GitHub 地址 → 下载 zip 的地址和仓库里的子路径。支持
/// github.com/o/r、github.com/o/r/tree/<分支>/<路径>、github.com/o/r/blob/<分支>/<路径>/SKILL.md、o/r
export function parseGitHubURL(raw: string): { owner: string; repo: string; ref: string | null; sub: string; zip: string; display: string } | null {
  let s = raw.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) s = `https://github.com/${s}`;
  let u: URL;
  try { u = new URL(s.startsWith("http") ? s : `https://${s}`); } catch { return null; }
  if (!/^(www\.)?github\.com$/i.test(u.hostname)) return null;
  const seg = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (seg.length < 2) return null;
  const [owner, repo] = seg;
  let ref: string | null = null;
  let sub = "";
  if ((seg[2] === "tree" || seg[2] === "blob") && seg[3]) {
    ref = seg[3];
    const rest = seg.slice(4);
    if (seg[2] === "blob" && rest.length && /\.md$/i.test(rest[rest.length - 1])) rest.pop();
    sub = rest.join("/");
  }
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
  const zip = `https://codeload.github.com/${owner}/${repo}/zip/${ref ? encodeURIComponent(ref) : "HEAD"}`;
  return { owner, repo, ref, sub, zip, display: `https://github.com/${owner}/${repo}${ref ? `/tree/${ref}${sub ? `/${sub}` : ""}` : ""}` };
}

/// zip 里的技能：每个 SKILL.md 所在的文件夹是一个技能（嵌在别的技能里面的不算单独的技能）
export function findSkillRoots(names: string[], sub = ""): string[] {
  const prefix = sub ? sub.replace(/^\/|\/$/g, "") + "/" : "";
  const roots = names
    .filter((n) => !n.endsWith("/") && !n.startsWith("__MACOSX/") && n.split("/").pop()!.toUpperCase() === SKILL_FILE.toUpperCase())
    .map((n) => n.slice(0, n.length - SKILL_FILE.length).replace(/\/$/, ""))
    .filter((r) => !prefix || (r + "/").startsWith(prefix) || r + "/" === prefix);
  roots.sort((a, b) => a.length - b.length);
  const out: string[] = [];
  for (const r of roots) if (!out.some((o) => o === "" || (r + "/").startsWith(o + "/"))) out.push(r);
  return out;
}

export class SkillsService {
  private readonly sandboxSync = new SkillSandboxSync();
  constructor(private d: Deps) {}

  init() {
    this.d.sql.exec(`CREATE TABLE IF NOT EXISTS skill_sources (folder_key TEXT PRIMARY KEY, folder TEXT NOT NULL, source TEXT NOT NULL, imported_at INTEGER NOT NULL)`);
  }

  private sources(): Map<string, string> {
    const m = new Map<string, string>();
    for (const r of this.d.sql.exec("SELECT folder_key, source FROM skill_sources").toArray()) m.set(String(r.folder_key), String(r.source));
    return m;
  }

  /// 装好的技能（「技能/<文件夹>/SKILL.md」）
  /// 技能文件夹（按账号语言；规则见 notes/lang.ts 的 localName）
  dir(): string { return this.d.notes.folder?.("skills") ?? SKILLS_DIR; }

  private inferBuiltinSource(folder: string): string | null {
    const key = pathKey(folder);
    const match = BUILTIN_SKILLS.find((b) => Object.values(b.folder).some((f) => pathKey(f) === key));
    return match ? BUILTIN_PREFIX + match.id : null;
  }

  list(): SkillInfo[] {
    const dir = this.dir();
    const entries = this.d.notes.entriesUnder(dir);
    const src = this.sources();
    const out: SkillInfo[] = [];
    for (const e of entries) {
      const rel = e.path.slice(dir.length + 1).split("/");
      if (rel.length !== 2 || e.kind !== "md" || rel[1].toUpperCase() !== SKILL_FILE.toUpperCase()) continue;
      const folder = rel[0];
      const h = parseSkillHeader(e.content ?? "");
      const inside = entries.filter((x) => x.kind !== "dir" && pathKey(x.path).startsWith(pathKey(`${dir}/${folder}/`)));
      out.push({
        folder, name: h.name || folder, description: h.description.slice(0, MAX_DESCRIPTION), path: e.path, id: e.id,
        files: inside.length, size: inside.reduce((a, x) => a + (x.size || 0), 0), mtime: Math.max(...inside.map((x) => x.mtime)),
        source: src.get(pathKey(folder)) ?? this.inferBuiltinSource(folder),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  private find(name: string): SkillInfo | undefined {
    const k = name.trim().toLowerCase();
    const all = this.list();
    return all.find((s) => s.name.toLowerCase() === k) ?? all.find((s) => s.folder.toLowerCase() === k);
  }

  /// 系统提示里的技能列表（只在有技能时出现）
  section(lang: "zh" | "en" = "zh"): string {
    const all = this.list();
    if (!all.length) return "";
    if (lang === "en") {
      // 英文账号的系统提示（English system prompt）
      const lines = all.map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, " ").slice(0, 600) || "(no description)"}`);
      return `\n\n## Skills\nThe user has installed the skills below (the "${this.dir()}" folder in their notes). When the task matches a skill's description, call skill_load first to read its full instructions, then follow them; scripts, templates and other files mentioned there are copied into the code sandbox under skills/<skill folder>/, where run_python can run or read them. Don't load skills you don't need.\n${lines.join("\n")}`;
    }
    const lines = all.map((s) => `- ${s.name}：${s.description.replace(/\s+/g, " ").slice(0, 600) || "（没有说明）"}`);
    return `\n\n## 技能\n用户装了下面这些技能（笔记库「${this.dir()}」文件夹）。要做的事和某个技能的说明对得上时，先调用 skill_load 读它的完整说明，再按说明做；说明里提到的脚本、模板等文件会复制到代码沙盒的 skills/<技能文件夹>/ 下，用 run_python 运行或读取。用不上的技能不要加载。\n${lines.join("\n")}`;
  }

  tools(): AgentToolDef[] {
    if (!this.list().length) return [];
    return [{
      name: "skill_load",
      description: `加载一个技能：返回它的 SKILL.md 全文和技能文件夹里的文件列表，并把这些文件复制到代码沙盒的 ${WORKDIR}/skills/<技能文件夹>/（有沙盒时）。传 file 时只读技能里的那个文件（文本），用于说明里让你「再看某某文件」的情况。`,
      schema: Schema.object({
        name: Schema.string("技能名（系统提示「技能」一节里的名字）"),
        file: Schema.string("可选：只读技能文件夹里的这个文件（相对路径，例如 reference.md、scripts/build.py）"),
      }, ["name"]),
      where: "server",
      sideEffect: false,
      untrusted: false,
      run: (args, ctx) => this.load(argString(args, "name") ?? "", argString(args, "file"), ctx),
    }];
  }

  private async bytesOf(e: { kind: string; content: string | null; blobKey: string | null }): Promise<Uint8Array | null> {
    if (e.kind === "md") return new TextEncoder().encode(e.content ?? "");
    if (!e.blobKey) return null;
    const obj = await this.d.bucket.get(e.blobKey);
    return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
  }

  private async load(name: string, file: string | undefined, ctx: ToolContext) {
    const s = this.find(name);
    if (!s) throw new ToolError(`没有叫「${name}」的技能。已装的：${this.list().map((x) => x.name).join("、") || "无"}`);
    const base = `${this.dir()}/${s.folder}/`;
    const files = this.d.notes.entriesUnder(`${this.dir()}/${s.folder}`).filter((e) => e.kind !== "dir");
    if (file) {
      const want = pathKey(base + file.replace(/^\/+/, "").replace(/^skills\/[^/]+\//, ""));
      const e = files.find((x) => pathKey(x.path) === want);
      if (!e) throw new ToolError(`技能「${s.name}」里没有 ${file}。有这些文件：${files.map((x) => x.path.slice(base.length)).join("、")}`);
      const b = await this.bytesOf(e);
      if (!b) throw new ToolError("文件内容读不到");
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b); } catch { return { text: `${file} 不是文本文件（${b.byteLength} 字节），请在沙盒里用 run_python 处理：${WORKDIR}/skills/${s.folder}/${file}` }; }
      return { text: text.length > MAX_READ_CHARS ? text.slice(0, MAX_READ_CHARS) + `\n…（只显示了前 ${MAX_READ_CHARS} 字）` : text };
    }
    const skill = files.find((x) => pathKey(x.path) === pathKey(s.path));
    const md = skill?.content ?? "";
    const lines = [`# 技能：${s.name}`, "", md.length > MAX_READ_CHARS ? md.slice(0, MAX_READ_CHARS) + "\n…（后面省略）" : md];
    const others = files.filter((x) => x !== skill);
    if (others.length) lines.push("", "## 技能里的其他文件", ...others.map((x) => `- ${x.path.slice(base.length)}（${x.size} 字节）`));
    // SKILL.md 里的 [[链接]]：引用知识库里的页面（品牌规范、产品介绍等）和附件（模板、Logo），资料只在知识库放一份
    const refs = this.refsOf(md, s.path, base);
    let budget = MAX_REF_CHARS;
    const refFiles: { rel: string; e: (typeof files)[number] }[] = [];
    // 引用的页面里再链到的附件（品牌规范页里的 Logo、模板）也一起放进沙盒
    for (const r of [...refs.found]) {
      if (r.kind !== "md") continue;
      for (const l of parseLinks(r.content ?? "")) {
        const e = this.d.notes.linkedEntry(l.target, r.path);
        if (e && e.kind !== "md" && !pathKey(e.path).startsWith(pathKey(base)) && !refs.found.some((x) => x.id === e.id) && refs.found.length < MAX_REFS * 2) refs.found.push(e);
      }
    }
    for (const r of refs.found) {
      if (r.kind === "md") {
        const text = r.content ?? "";
        const shown = budget > 0 ? (text.length > budget ? text.slice(0, budget) + "\n…（后面省略，需要时用 note_read 读全文）" : text) : "（篇幅超了，需要时用 note_read 读）";
        budget -= Math.min(text.length, Math.max(budget, 0));
        lines.push("", `## 引用的知识库页面：${r.path.replace(/\.md$/i, "")}`, "", shown);
      } else {
        refFiles.push({ rel: `refs/${r.path.split("/").pop()}`, e: r });
      }
    }
    if (refFiles.length) lines.push("", "## 引用的知识库附件", ...refFiles.map((f) => `- ${f.e.path}（${f.e.size} 字节）→ 沙盒里是 skills/${s.folder}/${f.rel}`));
    if (refs.missing.length) lines.push("", `注意：SKILL.md 里这些链接在知识库里找不到：${refs.missing.map((t) => `[[${t}]]`).join("、")}`);
    const copies: { rel: string; read: () => Promise<Uint8Array | null> }[] = [...files.map((e) => ({ rel: e.path.slice(base.length), e })), ...refFiles]
      .map(({ rel, e }) => ({ rel, read: () => this.bytesOf(e) }));
    // 内置的「品牌」技能：附上设置里的品牌（颜色、字体、公司名、THEME），Logo 复制成 refs/logo-light.<扩展名>、refs/logo-dark.<扩展名>
    const brandDir = this.builtinFolder("brand");
    if (brandDir && pathKey(s.folder) === pathKey(brandDir)) copies.push(...await this.brandSection(lines, s.folder));
    const getter = this.d.sandbox;
    if (getter && ctx.env?.SANDBOX) {
      try {
        const box = getter(ctx.env, sandboxName(ctx.userId, ctx.convId));
        const dir = `${WORKDIR}/skills/${s.folder}`;
        const syncRes = await this.sandboxSync.sync(box, ctx.convId, dir, copies, ctx.signal);
        if (syncRes.cleanupFailed || syncRes.listingTruncated) {
          lines.push("", `技能文件已复制到沙盒：${dir}/（run_python 的工作目录是 ${WORKDIR}，所以相对路径是 skills/${s.folder}/…）。注意：沙盒中可能仍有旧文件未能完整枚举或清理，执行脚本时请核对目标路径；要交给用户的文件照常存到 output/。`);
        } else {
          lines.push("", `技能文件已复制到沙盒：${dir}/（run_python 的工作目录是 ${WORKDIR}，所以相对路径是 skills/${s.folder}/…）。说明里写的脚本路径按这个目录理解；要交给用户的文件照常存到 output/。`);
        }
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        lines.push("", `注意：技能文件没能复制进沙盒（${(e as Error).message}），需要脚本时可以用 skill_load 的 file 参数读出来再在 run_python 里写出。`);
      }
    } else if (others.length || copies.length > files.length) {
      lines.push("", "注意：这里没有代码沙盒，技能里的脚本不能运行；需要时用 file 参数读文件内容。");
    }
    return { text: lines.join("\n") };
  }

  /// 「品牌」技能加载时附上的「设置里的品牌」一节；返回要复制进沙盒的 Logo 文件
  private async brandSection(lines: string[], folder: string) {
    const source = await this.d.resolveBrand?.();
    const b = source ? source.brand : this.d.brand?.() ?? null;
    if (!brandHasContent(b)) {
      const f = withDefaultFonts(undefined);
      lines.push("", "## 设置里的品牌", "", "「设置 → 品牌」里还没有填品牌资料（颜色、Logo）。",
        `- 字体用默认规范：标题 西文 ${f.heading.latin}，中文 ${f.heading.cjk}；正文 西文 ${f.body.latin}，中文 ${f.body.cjk}`);
      return [];
    }
    const c = b.colors;
    const font = (f?: { latin?: string; cjk?: string }) => (f ? [f.latin && `西文 ${f.latin}`, f.cjk && `中文 ${f.cjk}`].filter(Boolean).join("，") : "");
    const out = ["", "## 设置里的品牌（设置 → 品牌，以这里为准）", ""];
    if (b.company) out.push(`- 公司全称：${b.company}`);
    const colors = [["主色", c.primary], ["标题", c.heading], ["正文", c.text], ["链接", c.link], ["浅色底纹", c.tint]].filter(([, v]) => v).map(([k, v]) => `${k} ${v}`);
    if (colors.length) out.push(`- 颜色（6 位十六进制，不带 #）：${colors.join("，")}`);
    if (c.accents?.length) out.push(`- 强调色（图表系列按这个顺序）：${c.accents.join("、")}`);
    if (b.fonts.heading) out.push(`- 标题字体：${font(b.fonts.heading)}`);
    if (b.fonts.body) out.push(`- 正文字体：${font(b.fonts.body)}`);
    if (b.footer.text) out.push(`- 页脚文字：${b.footer.text}`);
    const copies: { rel: string; read: () => Promise<Uint8Array | null> }[] = [];
    for (const [k, label] of [["light", "浅色背景用（白底页面、PDF、Word）"], ["dark", "深色背景用（深色封面、深色版式）"]] as const) {
      const ref = b.logo[k];
      const read = source?.readLogo ?? this.d.brandLogo;
      if (!ref || !read) continue;
      const rel = `refs/logo-${k}.${LOGO_TYPES[ref.mime]}`;
      copies.push({ rel, read: () => read(ref) });
      out.push(`- Logo，${label}：沙盒里是 skills/${folder}/${rel}（原文件名 ${ref.name}）`);
    }
    if (!b.logo.light && !b.logo.dark) out.push("- 没有上传 Logo：不要放 Logo。");
    out.push("", "THEME（pptx / xlsx 技能的 apply_theme 直接用；缺的槽位按技能说明补齐）：", "```json", JSON.stringify(brandTheme(b)), "```");
    lines.push(...out);
    return copies;
  }

  /// SKILL.md 里 [[链接]] 指向技能文件夹以外的知识库页面和附件（技能自己的文件已经在列表里）
  private refsOf(md: string, from: string, base: string) {
    const found: NonNullable<ReturnType<NotesService["linkedEntry"]>>[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    // 只看 [[链接]]：导入的技能里常有指向自己文件的普通 Markdown 链接（reference.md），不当成知识库引用
    for (const l of parseLinks(md).filter((x) => md.includes(`[[${x.target}`))) {
      const t = l.target.trim();
      if (!t || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      const e = this.d.notes.linkedEntry(t, from);
      if (!e) { missing.push(t); continue; }
      if (pathKey(e.path).startsWith(pathKey(base)) || found.some((x) => x.id === e.id)) continue;
      if (found.length < MAX_REFS) found.push(e);
    }
    return { found, missing };
  }

  // MARK: 导入

  /// 从 zip 导入（一个包里可以有多个技能）
  async importZip(data: Uint8Array, source: string, device: string | null, sub = "", sourceFor?: (root: string) => string): Promise<ImportResult> {
    return this.d.notes.publishChanges(() => this.importZipBatch(data, source, device, sub, sourceFor));
  }

  private async importZipBatch(data: Uint8Array, source: string, device: string | null, sub = "", sourceFor?: (root: string) => string): Promise<ImportResult> {
    if (data.byteLength > MAX_IMPORT_BYTES) throw new SkillError(`压缩包太大（超过 ${MAX_IMPORT_BYTES / 1024 / 1024} MB）`);
    let zip;
    try { zip = readZip(data); } catch { throw new SkillError("不是有效的 zip 文件"); }
    let names = zip.names();
    // GitHub 下载的包外面套一层「仓库名-分支/」
    const tops = new Set(names.map((n) => n.split("/")[0]));
    const strip = tops.size === 1 && names.every((n) => n.includes("/")) && !names.some((n) => n.toUpperCase() === SKILL_FILE.toUpperCase()) ? [...tops][0] + "/" : "";
    const rel = (n: string) => (strip && n.startsWith(strip) ? n.slice(strip.length) : n);
    const all = names.map((n) => ({ raw: n, rel: rel(n) })).filter((x) => x.rel);
    names = all.map((x) => x.rel);
    let roots = findSkillRoots(names, sub);
    if (!roots.length) throw new SkillError(sub ? `「${sub}」下面没有找到 SKILL.md` : "包里没有找到 SKILL.md（每个技能是一个带 SKILL.md 的文件夹）");
    const errors: string[] = [];
    if (roots.length > MAX_SKILLS_PER_IMPORT) {
      errors.push(`包里有 ${roots.length} 个技能，只导入了前 ${MAX_SKILLS_PER_IMPORT} 个`);
      roots = roots.slice(0, MAX_SKILLS_PER_IMPORT);
    }
    const imported: SkillInfo[] = [];
    const used = new Set<string>();
    for (const root of roots) {
      const pre = root ? root + "/" : "";
      const mine = all.filter((x) => !x.rel.endsWith("/") && x.rel.startsWith(pre) && !roots.some((o) => o !== root && o.length > root.length && x.rel.startsWith(o + "/")));
      const skillEntry = mine.find((x) => x.rel.slice(pre.length).toUpperCase() === SKILL_FILE.toUpperCase())!;
      const md = (await zip.text(skillEntry.raw)) ?? "";
      const h = parseSkillHeader(md);
      const fallback = root.split("/").pop() || source.replace(/\.zip$/i, "").split("/").pop() || "skill";
      let folder = skillFolderName(h.name, fallback);
      if (used.has(folder.toLowerCase())) folder = skillFolderName(`${folder}-${fallback}`, fallback);
      used.add(folder.toLowerCase());
      try {
        const files: { path: string; data: Uint8Array }[] = [];
        let total = 0;
        for (const x of mine) {
          const r = x.rel.slice(pre.length);
          if (r.split("/").some((s) => s.startsWith(".") || s === "__MACOSX")) continue;
          const name = r.toUpperCase() === SKILL_FILE.toUpperCase() ? SKILL_FILE : r;
          const path = normalizePath(`${this.dir()}/${folder}/${name}`);
          if (!path) { errors.push(`${folder}：跳过了不能当路径的文件 ${r}`); continue; }
          if (zip.size(x.raw) > MAX_ATTACHMENT_BYTES) { errors.push(`${folder}：${r} 超过 50 MiB，跳过`); continue; }
          if (files.length >= MAX_FILES_PER_SKILL) { errors.push(`${folder}：文件超过 ${MAX_FILES_PER_SKILL} 个，其余跳过`); break; }
          const b = await zip.bytes(x.raw);
          if (!b) continue;
          total += b.byteLength;
          if (total > MAX_SKILL_BYTES) throw new SkillError(`技能「${folder}」超过 ${MAX_SKILL_BYTES / 1024 / 1024} MB`);
          files.push({ path, data: b });
        }
        await this.write(folder, files, device);
        this.d.sql.exec(`INSERT INTO skill_sources (folder_key, folder, source, imported_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(folder_key) DO UPDATE SET folder = excluded.folder, source = excluded.source, imported_at = excluded.imported_at`,
          pathKey(folder), folder, sourceFor ? sourceFor(root) : source, Date.now());
        const info = this.list().find((s) => s.folder.toLowerCase() === folder.toLowerCase());
        if (info) imported.push(info);
      } catch (e) {
        errors.push(`${folder}：${(e as Error).message}`);
      }
    }
    if (!imported.length && errors.length) throw new SkillError(errors.join("；"));
    return { imported, errors };
  }

  /// 写进笔记库：同名技能整个替换（文件内容没变的不动，多出来的旧文件删掉）
  private async write(folder: string, files: { path: string; data: Uint8Array }[], device: string | null) {
    const existing = this.d.notes.entriesUnder(`${this.dir()}/${folder}`).filter((e) => e.kind !== "dir");
    const keep = new Set(files.map((f) => pathKey(f.path)));
    const dec = new TextDecoder();
    for (const f of files) {
      const cur = existing.find((e) => pathKey(e.path) === pathKey(f.path));
      if (isMarkdown(f.path)) {
        const content = dec.decode(f.data);
        if (cur?.kind === "md" && cur.content === content) continue;
        await this.d.notes.saveMd({ id: cur?.kind === "md" ? cur.id : undefined, path: cur?.path ?? f.path, baseRev: cur?.kind === "md" ? cur.rev : 0, content }, device);
      } else {
        await this.d.notes.saveBlob(cur?.path ?? f.path, f.data, contentTypeOf(f.path), device);
      }
    }
    for (const e of existing) if (!keep.has(pathKey(e.path))) await this.d.notes.remove({ id: e.id }, null, device).catch(() => undefined);
  }

  /// 从 GitHub 导入（公开仓库）
  async importGitHub(url: string, device: string | null): Promise<ImportResult> {
    const g = parseGitHubURL(url);
    if (!g) throw new SkillError("看不懂这个地址。请填 GitHub 仓库地址，例如 https://github.com/anthropics/skills 或 …/tree/main/skills/pptx");
    const f = this.d.fetch ?? fetch;
    let res: Response;
    try { res = await f(g.zip, { headers: { "user-agent": "Ardelva-Skills" } }); } catch (e) { throw new SkillError(`连不上 GitHub：${(e as Error).message}`, 502); }
    if (res.status === 404) throw new SkillError("找不到这个仓库或分支（只支持公开仓库）", 404);
    if (!res.ok) throw new SkillError(`GitHub 返回 ${res.status}`, 502);
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > MAX_IMPORT_BYTES) throw new SkillError(`仓库压缩包太大（${Math.round(len / 1024 / 1024)} MB），请指到具体的技能文件夹`);
    const buf = await limitedBody(res, MAX_IMPORT_BYTES);
    if (!buf) throw new SkillError(`仓库压缩包超过 ${Math.round(MAX_IMPORT_BYTES / 1024 / 1024)} MB 上限，请指到具体的技能文件夹`, 413);
    const data = new Uint8Array(buf);
    const ref = g.ref ?? "HEAD";
    return this.importZip(data, g.display, device, g.sub, (root) => `https://github.com/${g.owner}/${g.repo}/tree/${ref}${root ? `/${root}` : ""}`);
  }

  /// 按原来的来源重新导入
  async update(folder: string, device: string | null): Promise<ImportResult> {
    const src = this.sources().get(pathKey(folder)) ?? this.inferBuiltinSource(folder);
    if (src?.startsWith(BUILTIN_PREFIX)) return this.addBuiltin(src.slice(BUILTIN_PREFIX.length), device);
    if (!src || !src.startsWith("https://github.com/")) throw new SkillError("这个技能不是从 GitHub 导入的，请重新上传");
    return this.importGitHub(src, device);
  }

  // MARK: 内置技能

  private lang(): BuiltinLang { return this.d.notes.lang?.() === "en" ? "en" : "zh"; }

  /// 已经装过的内置技能在哪个文件夹（按来源记录找；没有记录时看同名文件夹）
  private builtinFolder(id: string): string | null {
    const skill = builtinSkill(id);
    if (!skill) return null;
    const have = this.list();
    const bySource = have.find((s) => s.source === BUILTIN_PREFIX + id);
    if (bySource) return bySource.folder;
    const names = new Set(Object.values(skill.folder).map((f) => pathKey(f)));
    return have.find((s) => names.has(pathKey(s.folder)))?.folder ?? null;
  }

  builtin(): BuiltinSkillInfo[] {
    const lang = this.lang();
    return BUILTIN_SKILLS.map((s) => {
      const folder = this.builtinFolder(s.id);
      return { id: s.id, name: s.title[lang], description: s.description[lang], folder: folder ?? s.folder[lang], installed: !!folder, page: s.starter?.[lang].name ?? null };
    });
  }

  /// 添加（或恢复成内置版本）：文件复制进技能文件夹，技能需要的知识库页面没有时用模板新建（已有的不动）
  async addBuiltin(id: string, device: string | null): Promise<ImportResult> {
    return this.d.notes.publishChanges(() => this.addBuiltinBatch(id, device));
  }

  private async addBuiltinBatch(id: string, device: string | null): Promise<ImportResult> {
    const skill = builtinSkill(id);
    if (!skill) throw new SkillError("没有这个内置技能", 404);
    const existing = this.builtinFolder(id);
    // 装过的接着用原来的文件夹，文件的语言跟着文件夹走（中文账号装的「品牌」切到英文后更新仍是中文版）
    let lang = this.lang();
    if (existing && pathKey(existing) !== pathKey(skill.folder[lang])) {
      if (pathKey(existing) === pathKey(skill.folder.zh)) lang = "zh";
      else if (pathKey(existing) === pathKey(skill.folder.en)) lang = "en";
    }
    const folder = existing ?? skill.folder[lang];
    const files: { path: string; data: Uint8Array }[] = [];
    for (const f of builtinFiles(skill, lang)) {
      const path = normalizePath(`${this.dir()}/${folder}/${f.rel}`);
      if (path) files.push({ path, data: f.data });
    }
    await this.write(folder, files, device);
    this.d.sql.exec(`INSERT INTO skill_sources (folder_key, folder, source, imported_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(folder_key) DO UPDATE SET folder = excluded.folder, source = excluded.source, imported_at = excluded.imported_at`,
      pathKey(folder), folder, BUILTIN_PREFIX + id, Date.now());
    const created: string[] = [];
    const starter = skill.starter?.[lang];
    if (starter && !this.d.notes.linkedEntry(starter.name)) {
      const content = builtinText(starter.src);
      const path = normalizePath(`${starter.name}.md`);
      if (content !== null && path && !this.d.notes.exists(path)) {
        await this.d.notes.saveMd({ path, baseRev: 0, content }, device);
        created.push(path);
      }
    }
    const info = this.list().find((s) => pathKey(s.folder) === pathKey(folder));
    return { imported: info ? [info] : [], errors: [], created };
  }

  async remove(folder: string, device: string | null) {
    const p = normalizePath(`${this.dir()}/${folder}`);
    if (!p || p.split("/").length !== 2) throw new SkillError("技能不存在", 404);
    await this.d.notes.remove({ path: p }, null, device);
    this.d.sql.exec("DELETE FROM skill_sources WHERE folder_key = ?", pathKey(folder));
  }

  async handleHTTP(req: Request, seg: string[], url: URL, device: string | null): Promise<Response> {
    const json = (v: unknown, status = 200) => Response.json(v, { status });
    try {
      const m = req.method;
      if (m === "GET" && seg.length === 1) return json({ dir: this.dir(), skills: this.list(), builtin: this.builtin() });
      if (m === "POST" && seg[1] === "builtin") {
        const body = (await req.json().catch(() => ({}))) as { id?: string };
        if (!body.id) throw new SkillError("缺少 id");
        return json(await this.addBuiltin(String(body.id), device));
      }
      if (m === "POST" && seg[1] === "import") {
        const type = req.headers.get("content-type") ?? "";
        if (type.includes("application/json")) {
          const body = (await req.json().catch(() => ({}))) as { url?: string };
          if (!body.url) throw new SkillError("缺少 url");
          return json(await this.importGitHub(String(body.url), device));
        }
        const data = new Uint8Array(await req.arrayBuffer());
        if (!data.byteLength) throw new SkillError("没有文件");
        return json(await this.importZip(data, url.searchParams.get("filename") || "skill.zip", device));
      }
      if (m === "POST" && seg[1] === "update") {
        const body = (await req.json().catch(() => ({}))) as { folder?: string };
        return json(await this.update(String(body.folder ?? ""), device));
      }
      if (m === "DELETE" && seg.length === 1) {
        await this.remove(url.searchParams.get("folder") ?? "", device);
        return json({ ok: true });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      const status = e instanceof SkillError ? e.status : (e as { status?: number }).status ?? 500;
      return json({ error: (e as Error).message }, status);
    }
  }
}

function contentTypeOf(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", webp: "image/webp",
    pdf: "application/pdf", json: "application/json", txt: "text/plain", py: "text/x-python", js: "text/javascript", ts: "text/plain",
    sh: "text/x-shellscript", html: "text/html", css: "text/css", csv: "text/csv", yaml: "text/yaml", yml: "text/yaml", xml: "application/xml",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    potx: "application/vnd.openxmlformats-officedocument.presentationml.template",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    dotx: "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ttf: "font/ttf", otf: "font/otf", woff2: "font/woff2",
  };
  return map[ext] ?? "application/octet-stream";
}

