import {presentation} from "../tables/presentation";
import { record } from "./activity";
import { isReadOnlyColumn, type TableRow } from "../tables/types";
import type { Field, RecordData, EditLog, Sheet, PendingCell } from "./spaceTypes";
import { SpaceError, check, short, type Form } from "./spaceError";
export { SpaceError, check, type Form, short } from "./spaceError";
import { TeamEngine, fieldSpec, serialize } from "./teamEngine";
import { addMissingColumns } from "../schema";
import { aggregate, AGG_FNS, type AggFn } from "../tables/engine";
const uuid = () => crypto.randomUUID();
export type CachedPage = Sheet | { delta: true; cursor: Sheet["cursor"]; rows: RecordData[]; changes: EditLog[] };
export class SpaceTables {
  constructor(
    private db: SqlStorage,
    private item: string,
    private actor: string,
    private admin: boolean,
    private pages?: Map<string, CachedPage>,
  ) {}
  static init(db: SqlStorage) {
    db.exec(`CREATE TABLE IF NOT EXISTS space_tables (item TEXT PRIMARY KEY, config TEXT NOT NULL, bytes INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS user_layouts(item TEXT,user TEXT,settings TEXT,PRIMARY KEY(item,user));
      CREATE TABLE IF NOT EXISTS space_views (item TEXT, user TEXT, query TEXT, PRIMARY KEY(item,user));
      CREATE TABLE IF NOT EXISTS space_rows (item TEXT,id TEXT,owner TEXT,data TEXT,deleted INTEGER DEFAULT 0,PRIMARY KEY(item,id));
      CREATE TABLE IF NOT EXISTS space_edits(seq INTEGER PRIMARY KEY AUTOINCREMENT,item TEXT,rowId TEXT,field TEXT,author TEXT,created INTEGER,old TEXT,value TEXT);
      CREATE INDEX IF NOT EXISTS live_records ON space_rows(item,deleted);
      CREATE INDEX IF NOT EXISTS owned_records ON space_rows(item,owner,deleted);
      CREATE INDEX IF NOT EXISTS space_edits_item ON space_edits(item,seq);`);
    addMissingColumns(db, "space_tables", ["generation INTEGER NOT NULL DEFAULT 0"]);
    db.exec(`CREATE TABLE IF NOT EXISTS space_deadlines(item TEXT,rowId TEXT,owner TEXT,due TEXT,sent INTEGER,PRIMARY KEY(item,rowId));
      CREATE INDEX IF NOT EXISTS deadline_pending ON space_deadlines(sent,due);
      CREATE TABLE IF NOT EXISTS space_pending(id TEXT PRIMARY KEY,item TEXT,rowId TEXT,field TEXT,author TEXT,value TEXT,created INTEGER,version INTEGER);
      CREATE INDEX IF NOT EXISTS space_pending_item ON space_pending(item,created);
      CREATE TABLE IF NOT EXISTS space_table_counters(item TEXT,field TEXT,next INTEGER NOT NULL,PRIMARY KEY(item,field));
      CREATE TRIGGER IF NOT EXISTS sheet_new AFTER INSERT ON space_rows BEGIN UPDATE space_tables SET generation=generation+1 WHERE item=NEW.item; END;
      CREATE TRIGGER IF NOT EXISTS sheet_delete AFTER UPDATE OF deleted ON space_rows BEGIN UPDATE space_tables SET generation=generation+1 WHERE item=NEW.item; END;
      CREATE TRIGGER IF NOT EXISTS sheet_pending AFTER INSERT ON space_pending BEGIN UPDATE space_tables SET generation=generation+1 WHERE item=NEW.item; END;
      CREATE TRIGGER IF NOT EXISTS sheet_resolved AFTER DELETE ON space_pending BEGIN UPDATE space_tables SET generation=generation+1 WHERE item=OLD.item; END;`);
  }
  private engine() {
    return new TeamEngine(this.db, this.item, this.actor, this.admin);
  }
  private deadline(id: string, owner: string, value: string) {
    if (!value) {
      this.db.exec("DELETE FROM space_deadlines WHERE item=? AND rowId=?", this.item, id);
      return;
    }
    this.db.exec(
      `INSERT INTO space_deadlines VALUES(?,?,?,?,0) ON CONFLICT(item,rowId)
      DO UPDATE SET due=excluded.due,sent=0 WHERE due<>excluded.due`,
      this.item,
      id,
      owner,
      value.slice(0, 10),
    );
  }
  // 调用者在一个事务中更新计数、版本和记录。只读当前行，避免每改一个字扫描整张表。
  private reserve(data: string, row: string | null = null) {
    const size = new TextEncoder().encode(data).byteLength;
    const used = this.db
      .exec<{ bytes: number }>(
        `UPDATE space_tables SET bytes=bytes+?-coalesce(
         (SELECT length(cast(data AS BLOB)) FROM space_rows WHERE item=? AND id=?),0)
       WHERE item=? RETURNING bytes`,
        size,
        this.item,
        row,
        this.item,
      )
      .one().bytes;
    check(used <= 6 * 1024 * 1024, "表格已满", 400);
  }
  create(names: unknown) {
    check(Array.isArray(names) && names.length > 0 && names.length <= 40, "列数应在 1 到 40 之间", 400);
    const fields = names.map((name) => fieldSpec(name));
    check(new Set(fields.map((f) => f.name)).size === fields.length, "列名重复", 400);
    this.db.exec(
      "INSERT INTO space_tables(item,config) VALUES (?,?)",
      this.item,
      JSON.stringify({ fields, ownOnly: false, sharedView: "" }),
    );
  }
  private records(id?: string) {
    const rows = this.db.exec<{ id: string; owner: string; data: string; deleted: number }>(
      "SELECT * FROM space_rows WHERE item=?" + (id ? " AND id=?" : "") + " ORDER BY rowid",
      this.item,
      ...(id ? [id] : []),
    );
    return rows
      .toArray()
      .map(({ id, owner, data, deleted }): RecordData => ({ id, owner, deleted, ...JSON.parse(data) }));
  }
  matches(query: string) {
    return this.engine().hasMatch(query);
  }
  private personal() {
    return this.db
      .exec<{ query: string }>("SELECT query FROM space_views WHERE item=? AND user=?", this.item, this.actor)
      .toArray()[0]?.query;
  }
  // Cursors are hints, never credentials. Validate the role, schema, referenced
  // tables and page parameters before reusing a previously authorized page.
  read(b: Form = {}) {
    const e = this.engine(),
      m = e.visible()!,
      fields = m.columns,
      c = e.config();
    const personal = this.personal();
    const view = personal ?? c.sharedView;
    const stored=personal===undefined?undefined:this.db.exec<{settings:string}>(
      "SELECT settings FROM user_layouts WHERE item=? AND user=?",this.item,this.actor).toArray()[0];
    const layout=presentation(stored?JSON.parse(stored.settings):c.presentation,fields);
    // Shared formatting must not reveal IDs of rows hidden by owner-only access.
    if (layout.paint && !stored && c.ownOnly && !this.admin)
      layout.paint=Object.fromEntries(Object.entries(layout.paint).filter(([key])=>key.startsWith("c/")));
    const query = typeof b.query === "string" ? b.query.slice(0, 200) : "";
    const sort = fields.find((f) => f.id === b.sort)?.id ?? "",
      desc = !!b.desc;
    const selected = m.views.find((v) => v.id === b.view)?.id ?? "";
    const limit = Math.max(1, Math.min(100, Math.trunc(Number(b.limit) || 50)));
    const start = Math.max(0, Math.min(20000, Math.trunc(Number(b.offset) || 0)));
    const scope = e.scope();
    const selective = !!(query || sort || selected);
    const stamp = JSON.stringify([e.stamp(), query, sort, desc, selected, view, start, limit,layout]);
    const cursor = { stamp, seq: m.seq, tableVersion: e.reviewVersion() };
    const prev = b.cursor as Form;
    const since =
      prev?.stamp === stamp && typeof prev.seq === "number" && prev.seq >= 0 && prev.seq <= m.seq ? prev.seq : -1;
    if (since === m.seq) return { unchanged: true, cursor };
    const delta = since >= 0 && !selective;
    const cacheKey =
      !selective && !c.ownOnly && personal === undefined && this.pages
        ? JSON.stringify([stamp, m.seq, since])
        : "";
    const cached = cacheKey ? this.pages?.get(cacheKey) : undefined;
    if (cached) return cached;
    const remember = (result: CachedPage) => {
      if (cacheKey && this.pages && JSON.stringify(result).length < 128000) {
        if (this.pages.size >= 8) this.pages.delete(this.pages.keys().next().value!);
        this.pages.set(cacheKey, result);
      }
      return result;
    };
    const filtered = selective ? e.select(query, sort, desc, selected) : null;
    const total =
      filtered?.length ??
      this.db.exec<{ n: number }>("SELECT count(*) n FROM space_rows WHERE " + scope.where, ...scope.args).one().n;
    const offset = Math.min(start, Math.max(0, Math.floor((total - 1) / limit) * limit));
    // Restricted rows, per-user filters and approval data must never enter a shared cache.
    const page = filtered
      ? filtered.slice(offset, offset + limit)
      : delta
        ? e.raw(
            this.item,
            "AND id IN (SELECT id FROM space_rows WHERE " +
              scope.where +
              " ORDER BY rowid LIMIT ? OFFSET ?) AND id IN (SELECT rowId FROM space_edits WHERE item=? AND seq>?) ORDER BY rowid",
            [...scope.args, limit, offset, this.item, since],
          )
        : e.raw(this.item, "ORDER BY rowid LIMIT ? OFFSET ?", [limit, offset]);
    let remaining = 4_000_000;
    const rows = page.map((r) => {
      const row = e.output(r);
      remaining -= JSON.stringify(row).length;
      check(remaining >= 0, "内容过长", 413);
      return row;
    });
    const ids = new Set(fields.filter((f) => f.type !== "relation").map((f) => f.id));
    const visible = new Set(rows.map((r) => r.id));
    const changes = this.db
      .exec<EditLog & Record<string, SqlStorageValue>>(
        "SELECT seq,rowId,field,author,created,old,value FROM space_edits WHERE item=? AND seq>? ORDER BY seq DESC LIMIT 100",
        this.item,
        since,
      )
      .toArray()
      .filter((l) => visible.has(l.rowId) && ids.has(l.field));
    if (delta) return remember({ delta: true, cursor, rows, changes });
    const pending = this.db
      .exec<PendingCell & Record<string, SqlStorageValue>>(
        "SELECT id,rowId,field,author,value,created,version FROM space_pending WHERE item=? AND rowId IN (SELECT value FROM json_each(?))" +
          (this.admin ? "" : " AND author=?") +
          " ORDER BY created DESC LIMIT 100",
        this.item,
        JSON.stringify([...visible]),
        ...(this.admin ? [] : [this.actor]),
      )
      .toArray()
      .filter((l) => ids.has(l.field));
    const result = {
      fields,
      rows,
      changes,
      view,
      sharedView: c.sharedView,presentation:layout,
      ownOnly: c.ownOnly,
      total,
      limit,
      offset,
      cursor,
      pending,
      views: m.views,
      remind: this.admin ? c.remind : undefined,
    } satisfies Sheet;
    // Even a page with no proposals for this viewer may have some for a colleague.
    return cacheKey &&
      !this.db.exec("SELECT 1 FROM space_pending WHERE item=? LIMIT 1", this.item).toArray().length
      ? remember(result)
      : result;
  }
  summary(b: Form) {
    const e = this.engine(),
      m = e.visible()!;
    const group = m.columns.find((f) => f.id === b.group);
    const field = m.columns.find((f) => f.id === b.field);
    const fn = (b.fn ?? "count") as AggFn;
    check(
      (!b.group || group) && (!b.field || field) && AGG_FNS.includes(fn) && (fn === "count" || field),
      "列权限无效",
      400,
    );
    const groups = new Map<string, TableRow[]>();
    const v = m.views.find((v) => v.id === b.view);
    const records = e.engine.select(m, {
      search: String(b.query ?? "").slice(0, 200),
      filters: v?.filters,
      match: v?.match,
    });
    for (const row of records) {
      const k = group ? e.engine.display(m, group, e.engine.value(m, row, group)) : "";
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(row);
    }
    const sum = (rows: TableRow[]) =>
      fn === "count"
        ? rows.length
        : aggregate(
            fn,
            rows.map((r) => e.engine.value(m, r, field!)),
          );
    return {
      title: m.name,
      field: field?.name,
      group: group?.name,
      fn,
      total: sum(records),
      count: records.length,
      groups: [...groups].map(([label, rs]) => ({ label, count: rs.length, value: sum(rs) })),
    };
  }
  private isEmptyTeamCell(f: Field, raw: string | undefined): boolean {
    if (!raw || raw.trim() === "") return true;
    if (f.type === "checkbox" && raw === "false") return true;
    if (f.type === "multi" || f.type === "relation" || f.type === "attachment") {
      if (raw.startsWith("[")) {
        try {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) return arr.length === 0;
        } catch {}
      }
      return raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean).length === 0;
    }
    return false;
  }

  private normTeamUnique(f: Field, raw: string): string {
    if (f.type === "number" || f.type === "rating" || f.type === "progress") {
      const n = Number(raw);
      if (Number.isFinite(n)) return String(n);
    }
    return raw.trim().toLowerCase();
  }

  private allocTeamAutoNumbers(fields: Field[], count: number): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const autoFields = fields.filter((f) => f.type === "auto_number");
    if (!autoFields.length || count <= 0) return out;
    this.db.exec("CREATE TABLE IF NOT EXISTS space_table_counters(item TEXT,field TEXT,next INTEGER NOT NULL,PRIMARY KEY(item,field))");
    const allRows = this.records();
    for (const af of autoFields) {
      const prefix = af.prefix ?? "";
      const pad = af.pad && af.pad > 0 ? af.pad : 0;
      const liveTaken = new Set<string>();
      let maxSeen = 0;
      for (const r of allRows) {
        const raw = r.cells[af.id];
        if (typeof raw !== "string" || !raw) continue;
        if (!r.deleted) liveTaken.add(raw);
        if (!prefix || raw.startsWith(prefix)) {
          const tail = prefix ? raw.slice(prefix.length) : raw;
          if (/^\d+$/.test(tail)) {
            const n = Number(tail);
            if (Number.isSafeInteger(n) && n > maxSeen) maxSeen = n;
          }
        }
      }
      const stored = this.db.exec<{ next: number }>(
        "SELECT next FROM space_table_counters WHERE item=? AND field=?",
        this.item,
        af.id,
      ).toArray()[0]?.next;
      let cur = Math.max(Number(stored ?? 0), maxSeen);
      const list: string[] = [];
      for (let i = 0; i < count; i++) {
        let candidate = "";
        for (;;) {
          cur++;
          candidate = `${prefix}${pad ? String(cur).padStart(pad, "0") : String(cur)}`;
          if (!liveTaken.has(candidate)) { liveTaken.add(candidate); break; }
        }
        list.push(candidate);
      }
      this.db.exec("INSERT OR REPLACE INTO space_table_counters(item,field,next) VALUES(?,?,?)", this.item, af.id, cur);
      out.set(af.id, list);
    }
    return out;
  }

  private validateTeamRows(fields: Field[], touched: { id: string; cells: Record<string, string> }[]) {
    if (!touched.length) return;
    const reqFields = fields.filter((f) => f.required && !isReadOnlyColumn(f) && !f.reverse);
    const uniqFields = fields.filter((f) => f.unique && !isReadOnlyColumn(f) && !f.reverse);
    const autoFields = fields.filter((f) => f.type === "auto_number");
    for (const row of touched) {
      for (const f of reqFields) {
        if (this.isEmptyTeamCell(f, row.cells[f.id])) {
          throw new SpaceError(`「${f.name}」为必填列，不能为空`, 400);
        }
      }
    }
    if (!uniqFields.length && !autoFields.length) return;
    const touchedIds = new Set(touched.map((r) => r.id));
    const live = this.records().filter((r) => !r.deleted && !touchedIds.has(r.id));
    for (const f of uniqFields) {
      const seen = new Set<string>();
      for (const r of live) {
        const v = r.cells[f.id];
        if (!this.isEmptyTeamCell(f, v)) seen.add(this.normTeamUnique(f, v));
      }
      for (const r of touched) {
        const v = r.cells[f.id];
        if (this.isEmptyTeamCell(f, v)) continue;
        const k = this.normTeamUnique(f, v);
        if (seen.has(k)) throw new SpaceError(`「${f.name}」要求唯一，值「${v}」已存在`, 409);
        seen.add(k);
      }
    }
    for (const f of autoFields) {
      const seen = new Set<string>();
      for (const r of live) {
        const v = r.cells[f.id];
        if (v) seen.add(v);
      }
      for (const r of touched) {
        const v = r.cells[f.id];
        if (!v || !v.trim()) throw new SpaceError(`「${f.name}」自动编号不能为空`, 400);
        if (seen.has(v)) throw new SpaceError(`「${f.name}」编号「${v}」已被其他记录占用`, 409);
        seen.add(v);
      }
    }
  }

  private applyFieldDefaults(fields: Field[], cells: Record<string, string>) {
    for (const f of fields) {
      if (isReadOnlyColumn(f) || f.reverse) continue;
      if (f.defaultValue !== undefined && f.defaultValue !== null && !(f.id in cells)) {
        cells[f.id] = serialize(f.defaultValue);
      }
    }
  }

  change(op: string, b: Form, editor: boolean, engine = this.engine(), batchTouched?: Map<string, Record<string, string>>) {
    const c = engine.config();
    if (op === "batch") {
      check(editor && Array.isArray(b.edits) && b.edits.length > 0 && b.edits.length <= 100, "无效请求", 400);
      const touched = new Map<string, Record<string, string>>();
      for (const edit of b.edits) {
        check(edit && typeof edit === "object");
        this.change("cell", edit, editor, engine, touched);
      }
      this.validateTeamRows(c.fields, [...touched.entries()].map(([id, cells]) => ({ id, cells })));
      return;
    }
    if (op === "append") {
      check(editor);
      const rows = b.rows;
      check(Array.isArray(rows) && rows.length > 0 && rows.length <= 500, "无效请求", 400);
      check(
        this.db.exec<{ n: number }>("SELECT count(*) n FROM space_rows WHERE item=?", this.item).one().n +
          rows.length <=
          10000,
        "表格已满",
        400,
      );
      const fields = engine.visible()!.columns;
      const now = Date.now();
      const prepared: { id: string; cells: Record<string, string> }[] = rows.map((raw) => {
        check(raw && typeof raw === "object" && !Array.isArray(raw));
        const cells: Record<string, string> = {};
        for (const [key, value] of Object.entries(raw)) {
          const f = fields.find((f) => f.id === key);
          check(f && (this.admin || (!f.approval && f.access === "edit")));
          cells[key] = engine.normalize(f, value);
        }
        this.applyFieldDefaults(c.fields, cells);
        return { id: uuid(), cells };
      });
      // 先在预校验前分配自动编号（若校验失败事务回滚或未落盘；为避免无事务环境下浪费号段，仅在校验必填/唯一后推进计数）
      const nonAutoFields = c.fields.filter((f) => f.type !== "auto_number");
      this.validateTeamRows(nonAutoFields, prepared);
      const autoBatches = this.allocTeamAutoNumbers(c.fields, prepared.length);
      prepared.forEach((p, idx) => {
        for (const [fid, nums] of autoBatches) p.cells[fid] = nums[idx];
      });
      this.validateTeamRows(c.fields, prepared);
      let size = 0;
      const data = prepared.map(({ id, cells }) => {
        const json = JSON.stringify({ cells, versions: {}, created: now, mtime: now });
        if (c.remind && cells[c.remind]) this.deadline(id, this.actor, cells[c.remind]);
        size += new TextEncoder().encode(json).length;
        return [id, json];
      });
      check(size <= 800000, "内容过长", 400);
      check(
        this.db
          .exec<{
            bytes: number;
          }>("UPDATE space_tables SET bytes=bytes+? WHERE item=? RETURNING bytes", size, this.item)
          .one().bytes <=
          6 * 1024 * 1024,
        "表格已满",
        400,
      );
      this.db.exec(
        "INSERT INTO space_rows SELECT ?,json_extract(value,'$[0]'),?,json_extract(value,'$[1]'),0 FROM json_each(?)",
        this.item,
        this.actor,
        JSON.stringify(data),
      );
      record(this.db, this.item, this.actor, op, String(rows.length), 0, { restrictedTo: this.actor });
      return;
    }
    if (op === "addField") {
      check(this.admin);
      const f = fieldSpec(b.field);
      check(c.fields.length < 40 && !c.fields.some((x) => x.name === f.name), "列名重复", 400);
      c.fields.push(f);
    } else if (op === "view") {
      const query = String(b.query ?? "").slice(0, 200);
      if (b.shared === true) {
        check(this.admin);
        c.sharedView = query;
        c.presentation=presentation(b.presentation,engine.visible()!.columns);
      } else {
        this.db.exec("INSERT OR REPLACE INTO user_layouts VALUES(?,?,?)",this.item,this.actor,JSON.stringify(presentation(b.presentation,engine.visible()!.columns)));
        this.db.exec("INSERT OR REPLACE INTO space_views VALUES(?,?,?)", this.item, this.actor, query);
        return;
      }
    } else if (op === "columns") {
      check(this.admin);
      c.ownOnly = b.ownOnly === true;
      for (const f of c.fields) {
        // A trashed target can temporarily hide relation and dependent columns.
        // Keep their stored permissions, never default them to a more permissive value.
        if (!engine.visible()!.columns.some(field => field.id === f.id)) continue;
        const a = (b.access as Form)?.[f.id];
        check(a === "read" || a === "edit" || a === "hidden", "列权限无效", 400);
        f.access = a;
        if (b.approval)
          f.approval = (b.approval as Form)[f.id] === true && !isReadOnlyColumn(f) && f.type !== "relation";
      }
      const dateId = typeof b.remind === "string" ? b.remind : c.remind;
      const date = c.fields.find((f) => f.id === dateId && f.type === "date" && f.access !== "hidden");
      if ((date?.id ?? "") !== (c.remind ?? "")) {
        c.remind = date?.id;
        this.db.exec("DELETE FROM space_deadlines WHERE item=?", this.item);
        if (date) for (const row of this.records()) this.deadline(row.id, row.owner, row.cells[date.id]);
      }
    } else {
      check(editor);
      if (op === "addRow") {
        check(
          this.db.exec<{ n: number }>("SELECT COUNT(*) n FROM space_rows WHERE item=?", this.item).one().n < 10000,
          "表格已满",
          400,
        );
        const now = Date.now();
        const added = uuid();
        const cells: Record<string, string> = {};
        if (b.cells && typeof b.cells === "object" && !Array.isArray(b.cells)) {
          const visibleFields = engine.visible()!.columns;
          for (const [key, value] of Object.entries(b.cells as Form)) {
            const f = visibleFields.find((x) => x.id === key);
            check(f && (this.admin || (!f.approval && f.access === "edit")));
            cells[key] = engine.normalize(f, value);
          }
        }
        this.applyFieldDefaults(c.fields, cells);
        // 校验必填与唯一后再分配自动编号，防止校验失败造成跳号
        this.validateTeamRows(c.fields.filter((f) => f.type !== "auto_number"), [{ id: added, cells }]);
        const autoBatches = this.allocTeamAutoNumbers(c.fields, 1);
        for (const [fid, nums] of autoBatches) cells[fid] = nums[0];
        this.validateTeamRows(c.fields, [{ id: added, cells }]);
        const data = JSON.stringify({ cells, versions: {}, created: now, mtime: now });
        this.reserve(data);
        if (c.remind && cells[c.remind]) this.deadline(added, this.actor, cells[c.remind]);
        this.db.exec("INSERT INTO space_rows VALUES (?,?,?,?,0)", this.item, added, this.actor, data);
        record(this.db, this.item, this.actor, "addRow", "", 0, { target: added });
        return { id: added };
      }
      let proposer: string | undefined;
      let pendingProposal: (PendingCell & Record<string, SqlStorageValue>) | undefined;
      const reviewing = op === "acceptCell" || op === "rejectCell";
      if (reviewing) {
        check(this.admin);
        const proposal = this.db
          .exec<
            PendingCell & Record<string, SqlStorageValue>
          >("SELECT * FROM space_pending WHERE item=? AND id=?", this.item, short(b.id))
          .toArray()[0];
        check(proposal, "记录不存在", 404);
        if (op === "rejectCell") {
          this.db.exec("DELETE FROM space_pending WHERE item=? AND id=?", this.item, proposal.id);
          record(
            this.db,
            this.item,
            this.actor,
            op,
            JSON.stringify([proposal.author, proposal.value, b.reason ? short(b.reason, 2000) : ""]),
            0,
            { target: proposal.rowId, field: proposal.field, restrictedTo: proposal.author },
          );
          return;
        }
        pendingProposal = proposal;
        proposer = proposal.author;
        b = { row: proposal.rowId, field: proposal.field, value: proposal.value, version: proposal.version, reason: b.reason };
      }
      const row = this.records(short(b.row))[0];
      check(row && (this.admin || !c.ownOnly || row.owner === this.actor), "记录不存在", 404);
      if (proposer && c.ownOnly) check(proposer === row.owner, "表格设置已变化，请刷新", 409);
      if (op === "deleteRow" || op === "restoreRow") {
        check(this.admin);
        check(
          b.rev === Math.max(0, ...Object.values(row.versions)) && Number(b.deleted) === row.deleted,
          "记录已更改，请刷新",
          409,
        );
        if (op === "restoreRow") {
          this.validateTeamRows(c.fields, [{ id: row.id, cells: row.cells }]);
        }
        record(this.db, this.item, this.actor, op, "", 0, { target: row.id });
        const now = Date.now();
        if (op === "restoreRow") {
          const nextData = JSON.stringify({
            cells: row.cells,
            versions: row.versions,
            created: row.created ?? now,
            mtime: now,
          });
          this.reserve(nextData, row.id);
          this.db.exec("UPDATE space_rows SET deleted=0, data=? WHERE item=? AND id=?", nextData, this.item, row.id);
        } else {
          this.db.exec("UPDATE space_rows SET deleted=? WHERE item=? AND id=?", now, this.item, row.id);
        }
        return;
      }
      check(!row.deleted, "记录已删除", 409);
      // An ordinary stored value has no formula dependencies. Relations still require
      // the full visibility walk, including the target title and inverse permissions.
      const field = c.fields.find((f) => f.id === b.field);
      check(field && !isReadOnlyColumn(field) && !field.reverse && (this.admin || field.access === "edit"));
      if (field.type === "relation") check(engine.visible()!.columns.some((f) => f.id === field.id));
      const key = field.id;
      const current = row.cells[key] ?? "";
      const version = row.versions[key] ?? 0;
      const value = engine.normalize(field, b.value);
      if (current === value && !reviewing) return;
      if (version !== b.version) throw new SpaceError("单元格已被修改", 409, { current, version });
      if (reviewing) check(field.approval && field.access === "edit", "表格设置已变化，请刷新", 409);
      const candidateCells = { ...row.cells, [key]: value };
      if (!batchTouched && (!field.approval || this.admin)) {
        this.validateTeamRows(c.fields, [{ id: row.id, cells: candidateCells }]);
      }
      if (field.approval && !this.admin) {
        // 提案提交前同样核对必填/唯一，减少必失败的无效待审项
        this.validateTeamRows(c.fields, [{ id: row.id, cells: candidateCells }]);
        record(this.db, this.item, this.actor, "propose", JSON.stringify([this.actor, value, ""]), 0, {
          target: row.id,
          field: key,
          restrictedTo: this.actor,
        });
        this.db.exec(
          "INSERT INTO space_pending VALUES(?,?,?,?,?,?,?,?)",
          uuid(),
          this.item,
          row.id,
          key,
          this.actor,
          value,
          Date.now(),
          version,
        );
        return { pending: true };
      }
      if (pendingProposal) {
        this.db.exec("DELETE FROM space_pending WHERE item=? AND id=?", this.item, pendingProposal.id);
        record(
          this.db,
          this.item,
          this.actor,
          op,
          JSON.stringify([pendingProposal.author, pendingProposal.value, b.reason ? short(b.reason, 2000) : ""]),
          0,
          { target: pendingProposal.rowId, field: pendingProposal.field, restrictedTo: pendingProposal.author },
        );
      }
      const now = Date.now();
      const log = this.db
        .exec(
          "INSERT INTO space_edits(item,rowId,field,author,created,old,value) VALUES(?,?,?,?,?,?,?) RETURNING seq",
          this.item,
          row.id,
          key,
          this.actor,
          now,
          current,
          value,
        )
        .one();
      if (c.remind === key) this.deadline(row.id, row.owner, value);
      row.cells[key] = value;
      row.versions[key] = Number(log.seq);
      if (batchTouched) batchTouched.set(row.id, { ...row.cells });
      const data = JSON.stringify({
        cells: row.cells,
        versions: row.versions,
        created: row.created ?? now,
        mtime: now,
      });
      this.reserve(data, row.id);
      this.db.exec("UPDATE space_rows SET data=? WHERE item=? AND id=?", data, this.item, row.id);
      return { scheduled: c.remind === key };
    }
    this.db.exec("UPDATE space_tables SET config=? WHERE item=?", JSON.stringify(c), this.item);
    if (op === "addField") this.engine().validate();
  }
}
