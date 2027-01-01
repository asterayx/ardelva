import {TableReader} from "../tables";
import {folderRank,grant} from "./documentAccess";
import {presentation,type Presentation} from "../tables/presentation";
// A request-local data source. Never let a personal note or a table from another room
// enter the engine, including during formula resolution, search, export and aggregation.
import { Engine, isComputed, normalizeValue, TableError, findColumn } from "../tables/engine";
import { parseFormula, type Node } from "../tables/formula";
import { COLUMN_TYPES, ROLLUP_FNS, isReadOnlyColumn, type TableMeta, type TableRow, type TableView, type CellValue, type LookupConfig, type RollupConfig } from "../tables/types";
import type { Field, RecordData } from "./spaceTypes";
import { check, short, SpaceError, type Form } from "./spaceError";

export type Config = {
  snapshotSchema?: string;
  fields: Field[];
  ownOnly: boolean;
  sharedView: string;
  presentation?:Presentation;
  remind?: string;
  views?: TableView[];
};
type Definition = { id: string; title: string; config: string; generation: number; seq: number; rev: number };
type Model = Omit<TableMeta, "columns"> & { columns: Field[] };
type Raw = { id: string; owner: string; data: string; deleted: number };
// hasMatch 的缓存：每个数据库（组织）最多存这么多字符的显示文字，超出时先丢最久没用的表
const MATCH_CACHE_CHARS = 8_000_000;
const matchTexts = new WeakMap<SqlStorage, Map<string, { key: string; texts: string[]; size: number }>>();
const asList = (v: string) => {
  if (!v) return [];
  if (v.startsWith("[")) {
    try {
      const list = JSON.parse(v);
      if (Array.isArray(list)) return list.map(String);
    } catch {}
  }
  return v
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
};
export function fieldSpec(input: unknown, id = crypto.randomUUID() as string): Field {
  const b = (typeof input === "string" ? { name: input } : input) as Form;
  const type = (b?.type ?? "text") as Field["type"];
  check(COLUMN_TYPES.includes(type), "列权限无效", 400);
  const f: Field = { id, name: short(b.name, 100), type, access: isReadOnlyColumn({ type }) ? "read" : "edit" };
  if (typeof b.description === "string" && b.description.trim()) f.description = b.description.trim().slice(0, 300);
  if (type === "formula") f.formula = short(b.formula, 2000);
  if (type === "relation") {
    f.target = { table: short((b.target as Form)?.table, 100) };
    f.single = !!b.single;
  }
  if (type === "date") f.time = !!b.time;
  if (type === "rating" && typeof b.max === "number" && Number.isInteger(b.max) && b.max >= 3 && b.max <= 10) f.max = b.max;
  if (type === "auto_number") {
    if (typeof b.prefix === "string" && b.prefix.trim()) f.prefix = b.prefix.trim().slice(0, 20);
    if (typeof b.pad === "number" && Number.isInteger(b.pad) && b.pad >= 0 && b.pad <= 8) f.pad = b.pad;
  }
  if (type === "lookup") {
    const lk = b.lookup as LookupConfig | undefined;
    check(!!lk && typeof lk.relationCol === "string" && typeof lk.targetCol === "string" && !!lk.relationCol.trim() && !!lk.targetCol.trim(), "查找列配置无效", 400);
    f.lookup = { relationCol: lk.relationCol.trim(), targetCol: lk.targetCol.trim() };
  }
  if (type === "rollup") {
    const rl = b.rollup as RollupConfig | undefined;
    check(!!rl && typeof rl.relationCol === "string" && !!rl.relationCol.trim() && (ROLLUP_FNS as readonly string[]).includes(rl.fn), "汇总列配置无效", 400);
    f.rollup = { relationCol: rl.relationCol.trim(), ...(rl.targetCol ? { targetCol: String(rl.targetCol).trim() } : {}), fn: rl.fn };
  }
  if (type === "select" || type === "multi") {
    check(Array.isArray(b.choices) && b.choices.length <= 100, "内容类型无效", 400);
    f.choices = b.choices.map((v) => ({
      name: short(typeof v === "string" ? v : v?.name),
      color: typeof v?.color === "string" ? v.color.slice(0, 15) : "blue",
    }));
  }
  if (!isReadOnlyColumn({ type })) {
    if (b.required === true) f.required = true;
    if (b.unique === true && !["checkbox", "multi", "relation", "attachment"].includes(type)) f.unique = true;
    if (b.defaultValue !== undefined && b.defaultValue !== null) f.defaultValue = b.defaultValue as CellValue;
  }
  const fmt = b.format as Form;
  if (
    (type === "number" || type === "formula" || type === "rollup" || type === "progress") &&
    fmt &&
    ["plain", "percent", "currency"].includes(String(fmt.style ?? "plain"))
  ) {
    f.format = {
      style: fmt.style as "plain" | "currency" | "percent",
      symbol: String(fmt.symbol ?? "¥").slice(0, 8),
      decimals: typeof fmt.decimals === "number" ? Math.min(12, Math.max(0, Math.trunc(fmt.decimals))) : undefined,
    };
  }
  return f;
}
export function serialize(v: CellValue | undefined) {
  return v == null ? "" : Array.isArray(v) ? JSON.stringify(v) : String(v);
}
export class TeamEngine {
  private models = new Map<string, Model>();
  private configs = new Map<string, Config>();
  private revisions = new Map<string, string>();
  private records = new Map<string, RecordData[]>();
  private generation = 0;
  private today = new Date().toISOString().slice(0, 16).replace("T", " ");
  private dynamic = false;
  private referencesRoot = false;
  readonly engine: Engine;
  constructor(
    private db: SqlStorage,
    private root: string,
    private actor: string,
    private admin: boolean,
  ) {
    this.engine = new Engine({
      table: (id) => this.visible(id),
      rows: (id) =>
        this.all(id)
          .filter((r) => !r.deleted)
          .map((r) => this.typed(id, r)),
      note: () => null,
      today: this.today.slice(0, 10),
      now: this.today,
    });
  }
  private folderRole?: number;
  private denied = new Set<string>();
  private load(id: string): Model | null {
    if (this.models.has(id)) return this.models.get(id)!;
    if (this.denied.has(id)) return null;
    if (id !== this.root) {
      // An editor grant on the root never implies access to its dependencies.
      // A folder admin must not bypass an explicit restriction on a second table.
      const room = this.db.exec<{id:string;owner:string;inherit:number}>(
        `SELECT s.id,s.owner,coalesce(a.inherit,1) AS inherit FROM space_items i
         JOIN spaces s ON s.id=i.space LEFT JOIN document_access a ON a.item=i.id
         WHERE i.id=? AND i.space=(SELECT space FROM space_items WHERE id=?)`, id, this.root
      ).toArray()[0];
      if (!room) return null;
      this.folderRole ??= folderRank(this.db,room,this.actor);
      const inherited = room.inherit || room.owner===this.actor ? this.folderRole : -1;
      if (inherited < 0 && grant(this.db,id,this.actor)<0) {
        this.denied.add(id);
        return null;
      }
    }
    const row = this.db
      .exec<Definition>(
        `SELECT i.id,i.title,i.rev,t.config,t.generation,
    coalesce((select max(seq) from space_edits where item=i.id),0) seq
    FROM space_tables t JOIN space_items i ON i.id=t.item WHERE i.id=? AND i.deleted=0
    AND i.space=(SELECT space FROM space_items WHERE id=?)`,
        id,
        this.root,
      )
      .toArray()[0];
    if (!row) return null;
    if (id === this.root) this.generation = row.generation;
    const c = JSON.parse(row.config) as Config;
    // A transactional relation must never treat a snapshot as an empty table.
    if (c.snapshotSchema && id !== this.root) return null;
    c.fields = c.fields.map((f) => ({ ...f, type: f.type ?? "text" }));
    const model: Model = {
      id,
      name: row.title,
      description: "",
      columns: c.fields,
      views: c.views ?? [],
      rev: row.rev,
      seq: row.seq,
      created: 0,
      mtime: 0,
      rows: 0,
    };
    this.models.set(id, model);
    this.configs.set(id, c);
    this.revisions.set(id, [id, row.rev, row.generation, id === this.root ? 0 : row.seq].join(":"));
    return model;
  }
  // Walk even indirect dependencies. Suppress entire derived columns on restricted
  // sources rather than showing a partial total or disclosing a hidden column name.
  private resolved = new Map<string, boolean>();
  private allowed(m: Model, f: Field, stack = new Set<string>(), strict = false): boolean {
    const id = m.id + ":" + f.id;
    if (this.resolved.has(id)) return this.resolved.get(id)!;
    const ok = this.checkDependencies(m, f, stack, strict);
    this.resolved.set(id, ok);
    return ok;
  }
  private checkDependencies(m: Model, f: Field, stack: Set<string>, strict: boolean): boolean {
    const key = m.id + ":" + f.id;
    if (stack.has(key) || stack.size >= 32) {
      if (strict) throw new SpaceError("公式循环引用");
      return false;
    }
    if (!this.admin && f.access === "hidden") return false;
    const next = new Set(stack).add(key);
    const target = (rel: Field) => (rel.target && "table" in rel.target ? this.load(rel.target.table) : null);
    if (f.type === "relation") {
      const t = target(f);
      if (!t || (!this.admin && this.configs.get(t.id)?.ownOnly)) return false;
      // Self-links and lookups returning to this table can change other rows.
      if (t.id === this.root) this.referencesRoot = true;
      const pair = f.inverse ? t.columns.find((x) => x.id === f.inverse) : null;
      if (!this.admin && pair?.access === "hidden") return false;
      return !!t.columns[0] && t.columns[0].type !== "relation" && this.allowed(t, t.columns[0], next, strict);
    }
    if (f.type !== "formula") return true;
    if (/\b(NOW|TODAY)\s*\(/i.test(f.formula ?? "")) this.dynamic = true;
    const find = (t: Model, name: string) => findColumn(t, name);
    const walk = (n: Node): boolean => {
      if (n.k === "col") return this.allowed(m, m.columns.find((x) => x.id === n.id)!, next, strict);
      if (n.k === "lookup") {
        const rel = m.columns.find((x) => x.id === n.rel)!;
        const t = target(rel);
        return (
          !!t &&
          this.allowed(m, rel, next, strict) &&
          this.allowed(t, t.columns.find((x) => x.id === n.target)!, next, strict)
        );
      }
      if (n.k === "un") return walk(n.a);
      if (n.k === "bin") return walk(n.a) && walk(n.b);
      return n.k !== "call" || n.args.every(walk);
    };
    try {
      return walk(
        parseFormula(f.formula!, {
          column: (name) => find(m, name),
          targetColumn: (r, name) => {
            const t = target(r as Field);
            return t ? find(t, name) : null;
          },
        }),
      );
    } catch (e) {
      if (strict) throw new SpaceError(e instanceof Error ? e.message : "内容类型无效");
      return false;
    }
  }
  private safe = new Map<string, Model>();
  visible(id = this.root): Model | null {
    if (this.safe.has(id)) return this.safe.get(id)!;
    const m = this.load(id);
    if (!m) return null;
    const columns = m.columns.filter((f) => this.allowed(m, f));
    const ids = new Set(columns.map((f) => f.id));
    const views = m.views
      .filter((v) => [...v.filters, ...v.sorts].every((f) => ids.has(f.column)))
      .map((v) => ({ ...v, groupBy:undefined, widths:undefined,...presentation(v,columns),hidden: v.hidden.filter((k) => ids.has(k)) }));
    const result = { ...m, columns, views };
    this.safe.set(id, result);
    return result;
  }
  validate() {
    const m = this.load(this.root)!;
    check(m.columns[0].type !== "relation", "无效的关联或公式", 400);
    for (const f of m.columns) check(this.allowed(m, f, new Set(), true), "无效的关联或公式", 400);
  }
  reviewVersion() {
    const model = this.load(this.root)!;
    return [model.rev, this.generation, model.seq].join(":");
  }
  config() {
    this.load(this.root);
    return this.configs.get(this.root)!;
  }
  stamp() {
    this.visible();
    return JSON.stringify([
      this.admin,
      this.configs.get(this.root)?.ownOnly ? this.actor : "",
      ...this.revisions.values(),
      this.dynamic ? this.today : "",
      this.referencesRoot ? this.models.get(this.root)?.seq : 0,
    ]);
  }
  normalize(f: Field, input: unknown): string {
    check(!isReadOnlyColumn(f) && !f.reverse, "没有操作权限");
    check(typeof input === "string" && input.length <= 4000, "内容过长", 400);
    const val = f.type === "relation" || f.type === "multi" ? asList(input) : input;
    try {
      const normalized = normalizeValue(f, val, {
        resolveLink: (col, ref) => {
          const id = col.target && "table" in col.target ? col.target.table : "";
          return this.visible(id) && this.engine.rowsOf(id).has(ref) ? ref : null;
        },
      });
      const result = serialize(normalized);
      check(result.length <= 4000, "内容过长", 400);
      return result;
    } catch (e) {
      if (e instanceof TableError) throw new SpaceError(e.message);
      throw e;
    }
  }
  scope(id = this.root) {
    this.load(id);
    const mine = !this.admin && this.configs.get(id)?.ownOnly;
    return {
      where: "item=?" + (!this.admin ? " AND deleted=0" : "") + (mine ? " AND owner=?" : ""),
      args: mine ? [id, this.actor] : [id],
    };
  }
  raw(id: string, tail = "", args: (string | number)[] = []): RecordData[] {
    const scope = this.scope(id);
    const fields = this.visible(id)!.columns;
    const ids = new Set(fields.map((f) => f.id));
    return this.db
      .exec<Raw>(
        "SELECT id,owner,data,deleted FROM space_rows WHERE " + scope.where + " " + tail,
        ...scope.args,
        ...args,
      )
      .toArray()
      .map(({ data, ...r }) => {
        const row: RecordData = { ...r, ...JSON.parse(data) };
        for (const k of Object.keys(row.cells))
          if (!ids.has(k)) {
            delete row.cells[k];
            delete row.versions[k];
          }
        return row;
      });
  }
  all(id = this.root) {
    if (!this.records.has(id)) this.records.set(id, this.raw(id, "ORDER BY rowid"));
    return this.records.get(id)!;
  }
  private reverse = new Map<string, Map<string, string[]>>();
  private backlinks(f: Field, row: string) {
    const table = (f.target as { table: string }).table;
    const key = table + ":" + f.inverse;
    if (!this.reverse.has(key)) {
      const pairs = new Map<string, string[]>();
      for (const r of this.all(table))
        if (!r.deleted)
          for (const id of asList(r.cells[f.inverse!] ?? "")) {
            if (!pairs.has(id)) pairs.set(id, []);
            pairs.get(id)!.push(r.id);
          }
      this.reverse.set(key, pairs);
    }
    return this.reverse.get(key)!.get(row) ?? [];
  }
  private typed(id: string, r: RecordData): TableRow {
    const values: TableRow["values"] = {};
    for (const f of this.visible(id)!.columns) {
      const v = r.cells[f.id];
      if (f.reverse) {
        values[f.id] = this.backlinks(f, r.id);
        continue;
      }
      if (!v || isComputed(f)) continue;
      values[f.id] =
        f.type === "number" || f.type === "rating" || f.type === "progress"
          ? Number(v)
          : f.type === "checkbox"
            ? v === "true"
            : f.type === "relation" || f.type === "multi" || f.type === "attachment"
              ? asList(v)
              : v;
    }
    return { id: r.id, values, rev: 0, seq: 0, mtime: r.mtime ?? r.created ?? 0, created: r.created ?? 0 };
  }
  output(row: RecordData) {
    const t = this.visible()!;
    const out = this.engine.out(t, this.typed(this.root, row));
    const cells = { ...row.cells },
      display: Record<string, string> = {};
    for (const f of t.columns) {
      const value = out.values[f.id];
      if (isComputed(f) || f.reverse) cells[f.id] = serialize(value);
      if (f.type === "relation")
        display[f.id] = (out.links[f.id] ?? [])
          .filter((l) => !l.missing)
          .map((l) => l.title)
          .join("、");
      else if (f.type !== "text") display[f.id] = out.errors?.[f.id] ?? this.engine.display(t, f, value ?? null);
    }
    return { ...row, cells, display };
  }
  // Existence search only. Avoid retaining every row and stop at the first visible match.
  /// 企业检索对每张表都要问一次「有没有行包含这些词」。大表逐行解析、算显示值要几十毫秒，
  /// 所以按表格版本缓存每行的显示文字（各列用换行隔开，检索词按空白切开、不含换行，不会跨列命中）。
  /// 版本：stamp() 覆盖列、关联表、权限、按日期变化的公式和成员目录表；seq 是单元格修改；
  /// 行数、最大 rowid、活动记录覆盖追加、删除、恢复（「只看自己的行」时行数也覆盖归属转移）。
  hasMatch(query: string) {
    const t = this.visible()!;
    const words = query.trim().toLowerCase().split(/\s+/);
    const scope = this.scope();
    // 槽位：表格和这个人能看到的列、行范围；版本：表格内容
    const slot = JSON.stringify([this.root, this.admin, t.columns.map((c) => c.id), scope.where, scope.args]);
    const rows = this.db.exec<{ n: number; last: number | null }>(
      "SELECT count(*) n, max(rowid) last FROM space_rows WHERE " + scope.where + " AND deleted=0", ...scope.args).one();
    const activity = this.db.exec<{ last: number | null }>("SELECT max(rowid) last FROM space_activity WHERE item=?", this.root).one().last;
    const key = JSON.stringify([this.stamp(), t.seq, rows.n, rows.last, activity]);
    let cache = matchTexts.get(this.db);
    if (!cache) matchTexts.set(this.db, (cache = new Map()));
    let hit = cache.get(slot);
    cache.delete(slot);
    if (hit?.key !== key) {
      const texts: string[] = [];
      let size = 0;
      for (const { data, ...r } of this.db.exec<Raw>(
        "SELECT id,owner,data,deleted FROM space_rows WHERE " + scope.where + " AND deleted=0", ...scope.args)) {
        const row = this.typed(this.root, { ...r, ...JSON.parse(data) });
        const text = t.columns.map((c) => this.engine.display(t, c, this.engine.value(t, row, c)).toLowerCase()).join("\n");
        texts.push(text);
        size += text.length;
      }
      hit = { key, texts, size };
      let total = size;
      for (const v of cache.values()) total += v.size;
      for (const [id, v] of cache) { if (total <= MATCH_CACHE_CHARS) break; cache.delete(id); total -= v.size; }
    }
    cache.set(slot, hit);
    return hit.texts.some((text) => words.every((w) => text.includes(w)));
  }
  select(query: string, sort: string, desc: boolean, view: string) {
    const t = this.visible()!;
    const v = t.views.find((x) => x.id === view);
    const selected = this.engine.select(t, {
      search: query,
      sorts: sort ? [{ column: sort, desc }] : v?.sorts,
      filters: v?.filters,
      match: v?.match,
    });
    const byId = new Map(this.all().map((r) => [r.id, r]));
    return selected.map((r) => byId.get(r.id)!);
  }
}

// The route checks the requested table before this reader is constructed.
// A name in a block cannot switch the source to another table or library.
export class AuthorizedTable extends TableReader {
  constructor(private team:TeamEngine,private lang:string){ super(); }
  protected language(){return this.lang;}
  engine(){return this.team.engine;}
  find(ref:string){
    const t=this.team.visible();
    return t && (t.id===ref || t.name.toLowerCase()===ref.toLowerCase()) ? t : null;
  }
  need(ref:string){
    const table=this.find(ref);
    check(table,"表格不存在",404);
    return table;
  }
}
