import type { TableRow } from "../tables/types";
import type { Field, RecordData, EditLog, Sheet, PendingCell } from "./spaceTypes";
import { SpaceError, check, short, type Form } from "./spaceError";
export { SpaceError, check, type Form, short } from "./spaceError";
import { TeamEngine, fieldSpec, type Config } from "./teamEngine";
import { addMissingColumns } from "../schema";
import { aggregate, AGG_FNS, type AggFn } from "../tables/engine";
const uuid = () => crypto.randomUUID();
export class SpaceTables {
  constructor(
    private db: SqlStorage,
    private item: string,
    private actor: string,
    private admin: boolean,
    private pages?: Map<string, RecordData[]>,
  ) {}
  static init(db: SqlStorage) {
    db.exec(`CREATE TABLE IF NOT EXISTS space_tables (item TEXT PRIMARY KEY, config TEXT NOT NULL, bytes INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS space_views (item TEXT, user TEXT, query TEXT, PRIMARY KEY(item,user));
      CREATE TABLE IF NOT EXISTS space_rows (item TEXT,id TEXT,owner TEXT,data TEXT,deleted INTEGER DEFAULT 0,PRIMARY KEY(item,id));
      CREATE TABLE IF NOT EXISTS space_edits(seq INTEGER PRIMARY KEY AUTOINCREMENT,item TEXT,rowId TEXT,field TEXT,author TEXT,created INTEGER,old TEXT,value TEXT);
      CREATE INDEX IF NOT EXISTS space_edits_item ON space_edits(item,seq);`);
    addMissingColumns(db, "space_tables", ["generation INTEGER NOT NULL DEFAULT 0"]);
    db.exec(`CREATE TABLE IF NOT EXISTS space_deadlines(item TEXT,rowId TEXT,owner TEXT,due TEXT,sent INTEGER,PRIMARY KEY(item,rowId));
      CREATE INDEX IF NOT EXISTS deadline_pending ON space_deadlines(sent,due);
      CREATE TABLE IF NOT EXISTS space_pending(id TEXT PRIMARY KEY,item TEXT,rowId TEXT,field TEXT,author TEXT,value TEXT,created INTEGER,version INTEGER);
      CREATE INDEX IF NOT EXISTS space_pending_item ON space_pending(item,created);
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
  private config(): Config {
    return JSON.parse(
      this.db.exec<{ config: string }>("SELECT config FROM space_tables WHERE item=?", this.item).one().config,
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
    return this.engine().select(query, "", false, "").length > 0;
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
      c = this.config();
    const view = this.personal() ?? c.sharedView;
    const query = typeof b.query === "string" ? b.query.slice(0, 200) : "";
    const sort = fields.find((f) => f.id === b.sort)?.id ?? "",
      desc = !!b.desc;
    const selected = m.views.find((v) => v.id === b.view)?.id ?? "";
    const limit = Math.max(1, Math.min(100, Math.trunc(Number(b.limit) || 50)));
    const start = Math.max(0, Math.min(20000, Math.trunc(Number(b.offset) || 0)));
    const scope = e.scope();
    const selective = !!(query || sort || selected);
    const stamp = JSON.stringify([e.stamp(), query, sort, desc, selected, view, start, limit]);
    const cursor = { stamp, seq: m.seq };
    const prev = b.cursor as Form;
    const since =
      prev?.stamp === stamp && typeof prev.seq === "number" && prev.seq >= 0 && prev.seq <= m.seq ? prev.seq : -1;
    if (since === m.seq) return { unchanged: true, cursor };
    const delta = since >= 0 && !selective;
    const filtered = selective ? e.select(query, sort, desc, selected) : null;
    const total =
      filtered?.length ??
      this.db.exec<{ n: number }>("SELECT count(*) n FROM space_rows WHERE " + scope.where, ...scope.args).one().n;
    const offset = Math.min(start, Math.max(0, Math.floor((total - 1) / limit) * limit));
    // Restricted rows, per-user filters and approval data must never enter a shared cache.
    const cacheKey = !selective && !c.ownOnly && this.pages ? JSON.stringify([stamp, m.seq, since]) : "";
    let rows = cacheKey ? this.pages?.get(cacheKey) : undefined;
    if (!rows) {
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
      rows = page.map((r) => e.output(r));
      if (cacheKey && this.pages && JSON.stringify(rows).length < 128000) {
        if (this.pages.size >= 8) this.pages.delete(this.pages.keys().next().value!);
        this.pages.set(cacheKey, rows);
      }
    }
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
    if (delta) return { delta: true, cursor, rows, changes };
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
    return {
      fields,
      rows,
      changes,
      view,
      sharedView: c.sharedView,
      ownOnly: c.ownOnly,
      total,
      limit,
      offset,
      cursor,
      pending,
      views: m.views,
      remind: this.admin ? c.remind : undefined,
    } satisfies Sheet;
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
  change(op: string, b: Form, editor: boolean) {
    const c = this.config();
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
      } else {
        this.db.exec("INSERT OR REPLACE INTO space_views VALUES(?,?,?)", this.item, this.actor, query);
        return;
      }
    } else if (op === "columns") {
      check(this.admin);
      c.ownOnly = b.ownOnly === true;
      for (const f of c.fields) {
        const a = (b.access as Form)?.[f.id];
        check(a === "read" || a === "edit" || a === "hidden", "列权限无效", 400);
        f.access = a;
        if (b.approval)
          f.approval = (b.approval as Form)[f.id] === true && f.type !== "formula" && f.type !== "relation";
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
          this.db.exec<{ n: number }>("SELECT COUNT(*) n FROM space_rows WHERE item=?", this.item).one().n < 1000,
          "表格已满",
          400,
        );
        const data = JSON.stringify({ cells: {}, versions: {} });
        this.reserve(data);
        this.db.exec("INSERT INTO space_rows VALUES (?,?,?,?,0)", this.item, uuid(), this.actor, data);
        return;
      }
      let proposer: string | undefined;
      const reviewing = op === "acceptCell" || op === "rejectCell";
      if (reviewing) {
        check(this.admin);
        const proposal = this.db
          .exec<
            PendingCell & Record<string, SqlStorageValue>
          >("SELECT * FROM space_pending WHERE item=? AND id=?", this.item, short(b.id))
          .toArray()[0];
        check(proposal, "记录不存在", 404);
        this.db.exec("DELETE FROM space_pending WHERE item=? AND id=?", this.item, proposal.id);
        if (op === "rejectCell") return;
        proposer = proposal.author;
        b = { row: proposal.rowId, field: proposal.field, value: proposal.value, version: proposal.version };
      }
      const row = this.records(short(b.row))[0];
      check(row && (this.admin || !c.ownOnly || row.owner === this.actor), "记录不存在", 404);
      if(proposer && c.ownOnly)check(proposer===row.owner,"表格设置已变化，请刷新",409);
      if (op === "deleteRow" || op === "restoreRow") {
        check(this.admin);
        check(
          b.rev === Math.max(0, ...Object.values(row.versions)) && Number(b.deleted) === row.deleted,
          "记录已更改，请刷新",
          409,
        );
        this.db.exec(
          "UPDATE space_rows SET deleted=? WHERE item=? AND id=?",
          op === "deleteRow" ? Date.now() : 0,
          this.item,
          row.id,
        );
        return;
      }
      check(!row.deleted, "记录已删除", 409);
      const engine = this.engine();
      const field = engine.visible()!.columns.find((f) => f.id === b.field);
      check(field && (this.admin || field.access === "edit"));
      const key = field.id;
      const current = row.cells[key] ?? "";
      const version = row.versions[key] ?? 0;
      const value = engine.normalize(field, b.value);
      if (current === value && !reviewing) return;
      if (version !== b.version) throw new SpaceError("单元格已被修改", 409, { current, version });
      if (reviewing) check(field.approval && field.access === "edit", "表格设置已变化，请刷新", 409);
      if (field.approval && !this.admin) {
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
      const log = this.db
        .exec(
          "INSERT INTO space_edits(item,rowId,field,author,created,old,value) VALUES(?,?,?,?,?,?,?) RETURNING seq",
          this.item,
          row.id,
          key,
          this.actor,
          Date.now(),
          current,
          value,
        )
        .one();
      if (c.remind === key) this.deadline(row.id, row.owner, value);
      row.cells[key] = value;
      row.versions[key] = Number(log.seq);
      const data = JSON.stringify({ cells: row.cells, versions: row.versions });
      this.reserve(data, row.id);
      this.db.exec("UPDATE space_rows SET data=? WHERE item=? AND id=?", data, this.item, row.id);
      return { scheduled: c.remind === key };
    }
    this.db.exec("UPDATE space_tables SET config=? WHERE item=?", JSON.stringify(c), this.item);
    if (op === "addField") this.engine().validate();
  }
}
