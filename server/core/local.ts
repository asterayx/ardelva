import { reminders } from "../src/calendar/reminders";
import { NoteError } from "../src/notes/errors";
import { changeEntry, compareEventPaths, editEntry, project } from "../src/calendar/library";
import { instanceAt, originalKey, instances, readEntry, writeEntry, PlanError, zone } from "../src/calendar/personal";
import type { EventInput } from "../src/calendar";
import { inboxPath, organize, type Action } from "../src/notes/gtd";
import { localHits, localTerms } from "../src/notes/deviceEvidence";
// 本机的 /api/notes/…：App 里离线可用的页面（待办等）用的是网页端的同一份界面，它照常请求 /api/notes/…，
// 这里用设备上的笔记库（一个文件夹）回答，接口的样子和服务器（src/notes/index.ts 的 handleHTTP）一样，规则用的是同一份代码。
// 笔记库通过 Vault 读写：App 里是 JSCore 提供的本机文件（hostVault），测试里是内存里的假文件夹。
// 和服务器不一样的地方：笔记的 id 就是路径；没有版本历史和三方合并（本机只有一个写的人，和服务器的同步由 App 的 NotesStore 做）。
import type { NoteMeta, NoteSaveResult } from "../src/protocol";
import {
  baseName, isMarkdown, linkKey, normalizePath, normalizeStoredPath, noteTitle, parseAliases, parseIconProp, parseLinks, parseTags, pathKey,
} from "../src/notes/paths";
import {
  dateFromWord, dueInText, listedTasks, setTaskDateInNote, toggleTask, taskUndo, undoTaskChange, type TaskUndo, type DateField, type NoteTask,
} from "../src/notes/todo";
import { dailyPath, noteSettings, renderTemplate, templatePath, type DateParts, type NoteSettings } from "../src/notes/template";
import { CHAT_HEADING, JOT_HEADING, appendJot, appendJotItem, plannedTaskLines } from "../src/notes/journal";
import { excerptOf, parsePageQuery, runPageQuery, type PageEntry } from "../src/notes/pages";
import { noteProps, noteType, pageTypes } from "../src/notes/pagetypes";
import { localName } from "../src/notes/lang";
import type { PropValue } from "../src/notes/properties";
import { host } from "./host";

export interface VaultFile { path: string; dir: boolean; size: number; mtime: number; created?: number }

/// 笔记库（一个文件夹）。路径都相对笔记库，用 / 分隔
export interface Vault {
  /// 全部文件和文件夹
  list(): VaultFile[];
  /// 读一个文本文件；不存在返回 null
  read(path: string): string | null;
  /// 写一个文本文件（上级文件夹不存在时建好）
  write(path: string, content: string): void;
  remove?(path:string):void;
}

/// App 提供的笔记库（Ardelva/Notes/LocalNotesAPI.swift）
export const hostVault: Vault = {
  remove: path=>{host<null>("vault.remove",path)},
  list: () => host<VaultFile[]>("vault.list"),
  read: (path) => host<string | null>("vault.read", path),
  write: (path, content) => { host<null>("vault.write", path, content); },
};

export interface LocalRequest {
  vaultGeneration?: string;
  vaultRevision?: number;
  method: string;
  /// /api 后面的路径，带查询参数：/notes/tasks?all=1
  path: string;
  body?: string | null;
  /// 本机此刻的时间（时区是本机的事，由 App 给）
  now: DateParts;
  /// 账号设置里和笔记有关的几项（notesDailyFolder、language…），同 noteSettings 的参数
  settings?: Parameters<typeof noteSettings>[0];
}
export interface LocalReply { status: number; body: string }

class LocalError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

interface Cached {
  file: VaultFile;
  rev: number;
  seq: number;
  content?: string | null;
  meta?: NoteMeta;
  tasks?: NoteTask[];
  page?: Omit<PageEntry, "type">;
}

const pad = (n: number) => String(n).padStart(2, "0");
const day = (d: DateParts) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

type IndexedEvent = {
  c: Cached;
  e: NonNullable<ReturnType<typeof readEntry>>;
  row: { id: string; uid: string; rev: number; agent: number; data: string };
};

function eventBuckets(start: number, end: number) {
  const month = (t: number) => {
    const d = new Date(t);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };
  const first = month(start), last = month(end - 1);
  if (!Number.isFinite(first + last) || last - first > 24) return ["series"];
  return Array.from({ length: last - first + 1 }, (_, i) => String(first + i));
}

export class LocalNotes {
  private lastRevision?: number;
  private dirty = new Set<string>();
  private indexedFolder?: string;
  private indexed = new Map<string, IndexedEvent>();
  private primary = new Map<string, IndexedEvent>();
  private byMonth = new Map<string, Set<IndexedEvent>>();
  private conflicts = new Map<string, Set<string>>();
  private invalid = new Map<string, string>();
  private owners = new Map<string, string>();

  private indexEvents() {
    const folder = this.settings.templateFolder;
    if (this.indexedFolder !== folder) {
      this.indexedFolder = folder;
      for (const path of this.cache.keys()) this.dirty.add(path);
    }
    const touched = new Set<string>();
    for (const path of this.dirty) {
      const prev = this.indexed.get(path);
      if (prev) {
        this.conflicts.get(prev.e.uid)?.delete(path);
        touched.add(prev.e.uid);
        this.indexed.delete(path);
      }
      this.invalid.delete(path);
      const c = this.cache.get(path);
      if (!c || this.kind(c.file) !== "md" || this.under(folder, path)) continue;
      try {
        // DATEs are indexed at UTC midnight and projected only for the requested display zone.
        const md = this.content(c);
        if (!md.startsWith("---")) continue;
        const e = readEntry(md, "UTC");
        if (!e) continue;
        if (e.exceptions.length) instances(e, e.start, e.start + 1);
        const row = { id: encodeURIComponent(path), uid: e.uid, rev: c.rev, agent: 0, data: "" };
        this.indexed.set(path, { c, e, row });
        const paths = this.conflicts.get(e.uid) ?? new Set<string>();
        paths.add(path);
        this.conflicts.set(e.uid, paths);
        touched.add(e.uid);
      } catch (err) {
        this.invalid.set(path, err instanceof PlanError ? err.message : "请检查日程属性");
      }
    }
    this.dirty.clear();
    const buckets = ({ e }: IndexedEvent) => (e.rrule ? ["series"] : eventBuckets(e.start, e.end));
    for (const uid of touched) {
      const previous = this.primary.get(uid);
      if (previous)
        for (const key of buckets(previous)) {
          const bucket = this.byMonth.get(key);
          bucket?.delete(previous);
          if (!bucket?.size) this.byMonth.delete(key);
        }
      this.primary.delete(uid);
      const paths = this.conflicts.get(uid)!;
      if (!paths.size) {
        this.conflicts.delete(uid);
        this.owners.delete(uid);
        continue;
      }
      const owner = this.owners.get(uid);
      // conflicts 里只有读得通的文件，它们身上的 invalid 只可能是上一轮标的「重复的日程标识」：
      // 原件删掉或不再带这个 UID 时要重新挑，和冷启动、服务器（原件彻底删除后交接）一致。
      const candidates = [...paths];
      const winner =
        owner && paths.has(owner)
          ? owner
          : candidates.sort((a, b) => {
              const x = this.cache.get(a)!.file,
                y = this.cache.get(b)!.file;
              return (x.created ?? x.mtime) - (y.created ?? y.mtime) || compareEventPaths(uid, a, b);
            })[0];
      if (!winner) continue;
      this.owners.set(uid, winner);
      for (const path of paths) {
        if (path !== winner) this.invalid.set(path, "重复的日程标识");
        else this.invalid.delete(path);
      }
      const item = this.indexed.get(winner)!;
      this.primary.set(uid, item);
      for (const key of buckets(item)) {
        const bucket = this.byMonth.get(key) ?? new Set<IndexedEvent>();
        bucket.add(item);
        this.byMonth.set(key, bucket);
      }
    }
  }

  private eventRange(from: number, to: number, tz: string) {
    const margin = 2 * 86400000;
    const selected = new Set<IndexedEvent>();
    for (const key of ["series", ...eventBuckets(from - margin, to + margin)])
      for (const item of this.byMonth.get(key) ?? []) selected.add(item);
    this.unexpanded.clear();
    return [...selected].flatMap(({ c, e, row }) => {
      try {
        if (e.allDay && e.tzid !== tz) e = readEntry(writeEntry("", e), tz)!;
        return [...instances(e, from, to)].map(([k, x]) => project(row, k, x));
      } catch (err) {
        // 一条重复日程展开失败只跳过它自己，不能让整个日历和提醒都失败
        if (!(err instanceof PlanError)) throw err;
        this.unexpanded.set(c.file.path, err.message);
        return [];
      }
    });
  }
  /// 最近一次查询里展开失败的重复日程（路径 → 原因）
  private unexpanded = new Map<string, string>();

  private cache = new Map<string, Cached>();
  /// 不在了的文件：告诉网页删掉（路径 → 是哪一次变化）
  private gone = new Map<string, { rev: number; seq: number; kind: NoteMeta["kind"] }>();
  private seq = 0;
  private settings: NoteSettings = noteSettings(null);
  private now: DateParts = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 };

  constructor(private vault: Vault) {}

  // MARK: 笔记库的样子

  /// 看一遍笔记库：大小或修改时间变了的文件当作改过（版本加一），不在了的记成删除
  private scan(force?: string) {
    const seen = new Set<string>();
    for (const f of this.vault.list()) {
      seen.add(f.path);
      const c = this.cache.get(f.path);
      if (c && f.path !== force && c.file.size === f.size && c.file.mtime === f.mtime && c.file.dir === f.dir) continue;
      this.dirty.add(f.path);
      this.cache.set(f.path, { file: f, rev: (c?.rev ?? this.gone.get(f.path)?.rev ?? 0) + 1, seq: ++this.seq });
      this.gone.delete(f.path);
    }
    for (const [path, c] of this.cache) {
      if (seen.has(path)) continue;
      this.dirty.add(path);
      this.cache.delete(path);
      this.gone.set(path, { rev: c.rev, seq: ++this.seq, kind: this.kind(c.file) });
    }
  }

  private kind(f: VaultFile): NoteMeta["kind"] { return f.dir ? "dir" : isMarkdown(f.path) ? "md" : "file"; }

  private content(c: Cached): string {
    if (c.content === undefined) c.content = this.vault.read(c.file.path);
    return c.content ?? "";
  }

  private meta(c: Cached): NoteMeta {
    if (c.meta) return c.meta;
    const f = c.file, kind = this.kind(f);
    const md = kind === "md" ? this.content(c) : "";
    const icon = kind === "md" && md ? parseIconProp(md) : null;
    return c.meta = {
      id: f.path, path: f.path, kind, rev: c.rev, seq: c.seq, hash: "", size: f.size, mtime: f.mtime, deleted: false,
      title: kind === "md" ? noteTitle(md, f.path) : baseName(f.path), tags: kind === "md" ? parseTags(md) : [],
      ...(kind === "md" && md.startsWith("---") ? { aliases: parseAliases(md) } : {}),
      ...(icon ? { icon } : {}),
    };
  }

  private live(): Cached[] { return [...this.cache.values()].sort((a, b) => (a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : 0)); }
  private mds(): Cached[] { return this.live().filter((c) => this.kind(c.file) === "md"); }

  private find(ref: { id?: string | null; path?: string | null }): Cached | null {
    const p = normalizeStoredPath(ref.id ?? ref.path ?? "");
    if (!p) return null;
    const hit = this.cache.get(p);
    if (hit) return hit;
    const k = pathKey(p);
    for (const c of this.cache.values()) if (pathKey(c.file.path) === k) return c;
    return null;
  }

  private exists = (path: string): boolean => {
    const p = normalizeStoredPath(path);
    if (!p) return false;
    const k = pathKey(p);
    for (const c of this.cache.values()) { const ck = pathKey(c.file.path); if (ck === k || ck.startsWith(k + "/")) return true; }
    return false;
  };

  private under(folder: string | null | undefined, path: string): boolean {
    const f = folder ? normalizeStoredPath(folder) : null;
    return !!f && pathKey(path).startsWith(pathKey(f) + "/");
  }

  private today(): string { return day(this.now); }

  /// 写一篇 Markdown，返回它现在的样子
  private save(path: string, content: string): NoteSaveResult {
    this.vault.write(path, content);
    this.scan(path);
    const c = this.cache.get(path);
    if (!c) throw new LocalError("保存失败", 500);
    c.content = content;
    return { note: this.meta(c) };
  }

  // MARK: 待办

  allTasks(): (NoteTask & { noteId: string; path: string; rev: number })[] {
    const out: (NoteTask & { noteId: string; path: string; rev: number })[] = [];
    for (const c of this.mds()) {
      if (this.under(this.settings.templateFolder, c.file.path)) continue;
      if (!c.tasks) { const md = this.content(c); c.tasks = md.includes("[") ? listedTasks(md) : []; }
      for (const t of c.tasks) out.push({ ...t, noteId: c.file.path, path: c.file.path, rev: c.rev });
    }
    return out;
  }

  /// 找到要改的那一行：行号对得上就用；否则按原文找（别处刚改过这篇时行号可能变了）
  private taskLine(md: string, line: number, raw: string | undefined): number {
    const lines = md.split("\n").map((l) => l.replace(/\r$/, ""));
    if (raw === undefined || lines[line] === raw) return line;
    const hits = lines.flatMap((l, i) => (l === raw ? [i] : []));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return hits.reduce((b, i) => (Math.abs(i - line) < Math.abs(b - line) ? i : b), hits[0]);
    throw new LocalError("这条待办在别处被改过了，请刷新后再试", 409);
  }

  private taskNote(input: { id?: string; path?: string }): Cached {
    const c = this.find(input);
    if (!c || this.kind(c.file) !== "md") throw new LocalError("笔记不存在", 404);
    return c;
  }

  private toggleTaskIn(input: { id?: string; path?: string; rev?: number; line: number; raw?: string }) {
    const c = this.taskNote(input), md = this.content(c);
    if (input.rev != null && c.rev !== input.rev) throw new LocalError("笔记已变化，请刷新", 409);
    const line = this.taskLine(md, Number(input.line), input.raw);
    const res = toggleTask(md, line, this.today());
    if (!res) throw new LocalError("那一行不是待办");
    const saved = this.save(c.file.path, res.text);
    return { ...saved, undo: taskUndo(saved.note.id, saved.note.rev, line, md, res.text, res.inserted) };
  }

  private setTaskDateIn(input: { id?: string; path?: string; rev?: number; line: number; raw?: string; field: DateField; value: string | null }) {
    const c = this.taskNote(input), md = this.content(c);
    if (input.rev != null && c.rev !== input.rev) throw new LocalError("笔记已变化，请刷新", 409);
    const line = this.taskLine(md, Number(input.line), input.raw);
    if (!["due", "scheduled", "start"].includes(input.field)) throw new LocalError("只能改到期、计划、开始日期");
    if (input.value !== null && !DATE.test(String(input.value))) throw new LocalError("日期格式应为 YYYY-MM-DD");
    const text = setTaskDateInNote(md, line, input.field, input.value);
    if (text === null) throw new LocalError("那一行不是待办");
    const saved = this.save(c.file.path, text);
    return { ...saved, undo: taskUndo(saved.note.id, saved.note.rev, line, md, text) };
  }

  private undoTask(input: TaskUndo) {
    const c = this.taskNote(input);
    const text = undoTaskChange(this.content(c), c.rev, input);
    if (text === null) throw new LocalError("笔记已变化，请刷新", 409);
    return this.save(c.file.path, text);
  }

  // MARK: 今天的手帐

  private dailyNotePath(): string {
    const p = normalizePath(dailyPath(this.settings, this.now));
    if (!p) throw new LocalError("日记的文件夹或文件名格式设置不合法");
    return p;
  }

  /// 按日记模板生成今天的手帐（模板不在时用空白）
  private renderDaily(p: string): string {
    const tpl = this.find({ path: templatePath(this.settings, this.settings.dailyTemplate) });
    return tpl && this.kind(tpl.file) === "md" ? renderTemplate(this.content(tpl), { title: baseName(p), date: this.now }).text : "";
  }

  private ensureToday(): NoteMeta {
    const p = this.dailyNotePath();
    const c = this.find({ path: p });
    if (c && this.kind(c.file) === "md") return this.meta(c);
    return this.save(p, this.renderDaily(p)).note;
  }

  /// 往今天手帐的「随手记」里加东西（没有手帐就按日记模板新建）
  private intoToday(edit: (md: string) => string): NoteSaveResult {
    const p = this.dailyNotePath();
    const c = this.find({ path: p });
    return c && this.kind(c.file) === "md" ? this.save(c.file.path, edit(this.content(c))) : this.save(p, edit(this.renderDaily(p)));
  }

  /// 首页说的话：记进「随心聊」（「随手记」留给用户自己写）
  private jot(text: string): NoteSaveResult {
    const t = text.trim();
    if (!t) throw new LocalError("内容是空的");
    if (t.length > 20000) throw new LocalError("太长了：随手记一条不超过 2 万字，长内容请新建笔记");
    const time = `${pad(this.now.hour)}:${pad(this.now.minute)}`;
    return this.intoToday((md) => appendJot(md, t, time, CHAT_HEADING, this.settings.lang));
  }

  /// 快速添加待办：规则同服务器的 addTask，只是不问模型（离线）
  private addTask(text: string, due: string | null, defaultDue: string | null): NoteSaveResult & { line: string } {
    let t = text.replace(/\s+/g, " ").trim();
    if (due != null && !DATE.test(due)) throw new LocalError("日期格式应为 YYYY-MM-DD");
    if (due == null) {
      const m = /\s*@(\S+)$/.exec(t);
      const d = m ? dateFromWord(m[1], this.today()) : null;
      if (m && d) { t = t.slice(0, m.index).trim(); due = d; }
      else due = dueInText(t, this.today());
      if (due == null && defaultDue && DATE.test(defaultDue)) due = defaultDue;
    }
    if (!t) throw new LocalError("内容是空的");
    if (t.length > 2000) throw new LocalError("太长了：一条待办不超过 2000 字");
    const line = `- [ ] ${t}${due ? ` 📅 ${due}` : ""}`;
    return { ...this.intoToday((md) => appendJotItem(md, line, JOT_HEADING, this.settings.lang)), line };
  }

  // MARK: 页面

  private defaultType(path: string): string {
    const df = normalizePath(this.settings.dailyFolder);
    return df && pathKey(path).startsWith(pathKey(df) + "/") && !pathKey(path).slice(pathKey(df).length + 1).includes("/") ? "手帐" : "";
  }

  pageIndex(): PageEntry[] {
    const dayOf = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
    return this.mds().map((c) => {
      const md = this.content(c), m = this.meta(c);
      if (!c.page) {
        const props: Record<string, PropValue> = {};
        for (const p of noteProps(md) ?? []) props[p.key] = p.value;
        const pd = [props.date, props["日期"], props.start].map((v) => (typeof v === "string" ? v : "")).find((v) => /^\d{4}-\d{2}-\d{2}/.test(v));
        const created = c.file.created ?? c.file.mtime;
        c.page = {
          id: m.id, path: m.path, title: m.title, props, tags: m.tags,
          links: [...new Set(parseLinks(md).map((l) => linkKey(l.target)).filter(Boolean))],
          date: pd ? pd.slice(0, 10) : dayOf(created), mtime: c.file.mtime, created, excerpt: excerptOf(md),
        };
      }
      return { ...c.page, type: noteType(md) || this.defaultType(m.path) };
    });
  }

  private types() {
    const tpls = this.mds().filter((c) => this.under(this.settings.templateFolder, c.file.path)).map((c) => ({ path: c.file.path, content: this.content(c) }));
    return pageTypes(tpls, this.settings.lang, this.exists);
  }

  private exclude(): string[] { return [this.settings.templateFolder, localName("skills", this.settings.lang, this.exists)]; }

  private queryPages(src: string, selfPath?: string | null) {
    const self = selfPath ? this.find({ path: selfPath }) : null;
    const props: Record<string, PropValue> = {};
    for (const p of (self ? noteProps(this.content(self)) : null) ?? []) props[p.key] = p.value;
    return runPageQuery(this.pageIndex(), parsePageQuery(src), { self: self ? { path: self.file.path, props } : null, today: this.today(), exclude: this.exclude() });
  }

  // MARK: 接口

  handle(req: LocalRequest): LocalReply {
    try {
      this.now = req.now;
      this.settings = noteSettings(req.settings ?? null);
      if (req.vaultRevision === undefined || req.vaultRevision !== this.lastRevision) this.scan();
      this.lastRevision = req.vaultRevision;
      const out = this.route(req);
      return out === undefined ? { status: 404, body: JSON.stringify({ error: "not found" }) } : { status: 200, body: JSON.stringify(out) };
    } catch (e) {
      if (e instanceof LocalError || e instanceof PlanError || e instanceof NoteError) return { status: e.status, body: JSON.stringify({ error: e.message }) };
      return { status: 500, body: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) };
    }
  }

  private route(req: LocalRequest): unknown {
    const [route, query = ""] = req.path.split("?");
    const q = new Map(query.split("&").filter(Boolean).map((kv) => {
      const [k, v = ""] = kv.split("=");
      const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));
      return [dec(k), dec(v)] as [string, string];
    }));
    const m = req.method.toUpperCase();
    const body = <T>(): T => {
      try { return (req.body ? JSON.parse(req.body) : {}) as T; } catch { throw new LocalError("请求内容不是 JSON"); }
    };
    const ref = () => ({ id: q.get("id"), path: q.get("path") });

    // Internal JSCore call from the native notification scheduler. No notes leave the vault.
    if (route === "/notes/_plan-alerts" && m === "GET") {
      const now = Number(q.get("now"));
      if (!Number.isFinite(now)) throw new LocalError("时间范围不对");
      const tz = zone(q.get("tz") || Intl.DateTimeFormat().resolvedOptions().timeZone);
      this.indexEvents();
      const events = this.eventRange(now, now + 38 * 86400000, tz);
      return reminders(events, this.allTasks(), tz)
        .filter((x) => x.at > now && x.at <= now + 30 * 86400000)
        .slice(0, 50)
        .map(({ key, at }) => ({ key, at }));
    }
    if (route === "/notes/_events") {
      const b = body<EventInput & { id?: string; scope?: "single" | "series" }>();
      const tz = zone(q.get("tz") || Intl.DateTimeFormat().resolvedOptions().timeZone);
      this.indexEvents();
      const primary = this.primary;
      if (m === "GET") {
        const from = Number(q.get("from")),
          to = Number(q.get("to"));
        if (!isFinite(from) || !isFinite(to) || to <= from || to - from > 100 * 86400000)
          throw new LocalError("时间范围不对");
        const events = this.eventRange(from, to, tz);
        const problems = [];
        for (const [path, reason] of [...this.invalid, ...this.unexpanded]) {
          problems.push({ id: path, path, reason });
          if (problems.length === 50) break;
        }
        return { problems, events, incomplete: this.unexpanded.size > 0 };
      }
      if (m === "POST") {
        const uid = typeof b.requestId === "string" && b.requestId.toUpperCase();
        if (!uid || !/^[A-F0-9-]{36}$/.test(uid)) throw new LocalError("日程标识无效");
        const e = editEntry(b, tz, uid);
        const old = primary.get(uid);
        if (old) {
          if (writeEntry("", old.e) === writeEntry("", e)) return { event: project(old.row, originalKey(e), e) };
          throw new LocalError("日程已存在", 409);
        }
        const path =
          (this.settings.lang === "en" ? "Events" : "日程") +
          "/" +
          this.today().slice(0, 7).replace("-", "/") +
          "/" +
          uid +
          ".md";
        if (this.exists(path)) throw new LocalError("文件已存在", 409);
        const { note } = this.save(path, writeEntry("", e));
        return {
          event: project({ id: encodeURIComponent(path), uid, agent: 0, rev: note.rev, data: "" }, originalKey(e), e),
        };
      }
      if (m === "PATCH" || m === "DELETE") {
        const [, id, rev, original] = String(b.id ?? q.get("id")).split(":");
        const found = this.indexed.get(decodeURIComponent(id));
        if (!found || found.row.rev !== +rev || primary.get(found.e.uid) !== found)
          throw new LocalError("日程已变化，请刷新", 409);
        const { c } = found,
          e = found.e.allDay ? readEntry(this.content(c), tz)! : found.e,
          key = Number(original);
        if (!Number.isSafeInteger(key)) throw new LocalError("日程标识无效");
        const current = instanceAt(e, key);
        if (!current) throw new LocalError("日程已变化，请刷新", 409);
        const next = changeEntry(
          e,
          current,
          key,
          m === "DELETE" ? null : b,
          { scope: b.scope ?? (q.get("scope") === "series" ? "series" : "single") },
          tz,
        );
        if (this.vault.read(c.file.path) !== this.content(c)) throw new LocalError("日程已变化，请刷新", 409);
        if (!next) {
          if (!this.vault.remove) throw new LocalError("设备不支持移除日程", 409);
          this.vault.remove(c.file.path);
          this.scan();
          return { ok: true };
        }
        const { note } = this.save(c.file.path, writeEntry(this.content(c), next));
        return { id: "internal:" + id + ":" + note.rev + ":" + (e.rrule || !next ? key : originalKey(next)) };
      }
    }
    if (route === "/notes/_evidence" && m === "GET") {
      const terms=localTerms(q.get("q")??"");
      if(!terms.length)return [];
      const files=this.live().filter(c=>this.kind(c.file)==="md" && c.file.path!==q.get("exclude"));
      return localHits(files.map(c=>({path:c.file.path,content:this.content(c)})),terms);
    }
    if (route === "/notes" && m === "GET") {
      const since = Number(q.get("since")) || 0;
      const changes: NoteMeta[] = this.live().filter((c) => c.seq > since).map((c) => this.meta(c));
      for (const [path, g] of this.gone) {
        if (g.seq > since && since > 0) changes.push({ id: path, path, kind: g.kind, rev: 0, seq: g.seq, hash: "", size: 0, mtime: 0, deleted: true, title: baseName(path), tags: [] });
      }
      return { seq: this.seq, changes };
    }
    if (route === "/notes/file") {
      if (m === "GET") {
        const c = this.find(ref());
        if (!c) throw new LocalError("笔记不存在", 404);
        return { note: this.meta(c), content: this.kind(c.file) === "md" ? this.content(c) : null };
      }
      if (m === "PUT") {
        const b = body<{ id?: string | null; path?: string; content?: string }>();
        const raw = b.id ?? b.path ?? "";
        const p = this.find({path:raw})?.file.path ?? normalizePath(raw);
        if (!p || !isMarkdown(p)) throw new LocalError("路径不合法");
        return this.save(p, String(b.content ?? ""));
      }
    }
    if (route === "/notes/today" && m === "POST") return { note: this.ensureToday() };
    if (route === "/notes/journal" && m === "POST") return this.jot(String(body<{ text?: unknown }>().text ?? ""));
    if (route === "/notes/pages" && m === "GET") return { today: this.today(), exclude: this.exclude(), pages: this.pageIndex() };
    if (route === "/notes/types" && m === "GET") return { types: this.types() };
    if (route === "/notes/pages/query" && m === "POST") {
      const b = body<{ source?: string; path?: string | null }>();
      return this.queryPages(String(b.source ?? ""), b.path);
    }
    if (route === "/notes/tasks" && m === "GET") {
      const all = this.allTasks();
      return { today: this.today(), tasks: q.get("all") === "1" ? all : all.filter((t) => !t.done && !t.cancelled) };
    }
    if (route === "/notes/tasks/add" && m === "POST") {
      const b = body<{ text?: unknown; due?: unknown; defaultDue?: unknown; items?: unknown }>();
      if (b.items !== undefined) {
        const line = plannedTaskLines(b.items);
        if (!line) throw new LocalError("未识别到明确的日程或待办");
        return { ...this.intoToday(md => appendJotItem(md, line, JOT_HEADING, this.settings.lang)), line };
      }
      return this.addTask(String(b.text ?? ""), typeof b.due === "string" && b.due ? b.due : null, typeof b.defaultDue === "string" && b.defaultDue ? b.defaultDue : null);
    }
    if(route==="/notes/tasks/organize"&&m==="POST"){
      const a=body<Action>();
      const c=a.id?this.taskNote(a):this.find({path:inboxPath(a)});
      const old=c?this.content(c):"",content=organize(old,a);
      if(c&&content===old)return {note:this.meta(c)};
      return this.save(c?.file.path??inboxPath(a),content);
    }
    if (route === "/notes/tasks/undo" && m === "POST") return this.undoTask(body());
    if (route === "/notes/tasks/toggle" && m === "POST") return this.toggleTaskIn(body());
    if (route === "/notes/tasks/date" && m === "POST") return this.setTaskDateIn(body());
    return undefined;
  }
}

let shared: LocalNotes | null = null;
let generation: string | undefined;
/// 忘掉记着的笔记库状态（换了笔记库：换账号、测试）
export function resetLocal() { shared = null; }
/// App 用的入口：用 App 提供的笔记库回答一个请求
export function localRequest(req: LocalRequest): LocalReply {
  if (req.vaultGeneration !== generation) {
    resetLocal();
    generation = req.vaultGeneration;
  }
  shared ??= new LocalNotes(hostVault);
  return shared.handle(req);
}
