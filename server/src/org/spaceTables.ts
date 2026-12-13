import type { Field, RecordData, EditLog, Sheet } from "./spaceTypes";

export class SpaceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly extra?: object,
  ) {
    super(message);
  }
}
export function check(ok: unknown, message = "没有操作权限", code = 403): asserts ok {
  if (!ok) throw new SpaceError(message, code);
}
export function short(v: unknown, max = 100) {
  check(typeof v === "string" && !!v.trim() && v.length <= max, "内容为空或过长", 400);
  return v.trim();
}
export type Form = Record<string, unknown>;
const uuid = () => crypto.randomUUID();
type Config = { fields: Field[]; ownOnly: boolean; sharedView: string };
export class SpaceTables {
  constructor(
    private db: SqlStorage,
    private item: string,
    private actor: string,
    private admin: boolean,
  ) {}
  static init(db: SqlStorage) {
    db.exec(`CREATE TABLE IF NOT EXISTS space_tables (item TEXT PRIMARY KEY, config TEXT NOT NULL, bytes INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS space_views (item TEXT, user TEXT, query TEXT, PRIMARY KEY(item,user));
      CREATE TABLE IF NOT EXISTS space_rows (item TEXT,id TEXT,owner TEXT,data TEXT,deleted INTEGER DEFAULT 0,PRIMARY KEY(item,id));
      CREATE TABLE IF NOT EXISTS space_edits(seq INTEGER PRIMARY KEY AUTOINCREMENT,item TEXT,rowId TEXT,field TEXT,author TEXT,created INTEGER,old TEXT,value TEXT);
      CREATE INDEX IF NOT EXISTS space_edits_item ON space_edits(item,seq);`);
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
    const fields = names.map((name) => ({ id: uuid(), name: short(name, 60), access: "edit" }));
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
    const c = this.config();
    const fields = c.fields.filter((f) => this.admin || f.access !== "hidden");
    const mine = !this.admin && c.ownOnly;
    for (const { data } of this.db.exec<{ data: string }>(
      "SELECT data FROM space_rows WHERE item=? AND deleted=0" + (mine ? " AND owner=?" : ""),
      this.item,
      ...(mine ? [this.actor] : []),
    )) {
      const { cells } = JSON.parse(data) as RecordData;
      if (fields.some((f) => cells[f.id]?.toLowerCase().includes(query))) return true;
    }
    return false;
  }
  read(): Sheet {
    const c = this.config();
    const fields = c.fields.filter((f) => this.admin || f.access !== "hidden");
    const ids = new Set(fields.map((f) => f.id));
    const rows = this.records().filter(
      (r) => (this.admin || !c.ownOnly || this.actor === r.owner) && (!r.deleted || this.admin),
    );
    for (const r of rows) {
      for (const k of Object.keys(r.cells))
        if (!ids.has(k)) {
          delete r.cells[k];
          delete r.versions[k];
        }
    }
    const visible = new Set(rows.map((r) => r.id));
    const changes = this.db
      .exec<EditLog & Record<string, SqlStorageValue>>(
        "SELECT seq,rowId,field,author,created,old,value FROM space_edits WHERE item=? ORDER BY seq DESC LIMIT 100",
        this.item,
      )
      .toArray()
      .filter((l) => visible.has(l.rowId) && ids.has(l.field));
    const view =
      this.db
        .exec<{ query: string }>("SELECT query FROM space_views WHERE item=? AND user=?", this.item, this.actor)
        .toArray()[0]?.query ?? "";
    return { fields, rows, changes, view, sharedView: c.sharedView, ownOnly: c.ownOnly };
  }
  change(op: string, b: Form, editor: boolean) {
    const c = this.config();
    if (op === "view") {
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
      const row = this.records(short(b.row))[0];
      check(row && (this.admin || !c.ownOnly || row.owner === this.actor), "记录不存在", 404);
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
      const field = c.fields.find((f) => f.id === b.field);
      check(field && (this.admin || field.access === "edit"));
      const key = field.id;
      const current = row.cells[key] ?? "";
      const version = row.versions[key] ?? 0;
      check(typeof b.value === "string" && b.value.length <= 4000, "内容过长", 400);
      if (current === b.value) return;
      if (version !== b.version) throw new SpaceError("单元格已被修改", 409, { current, version });
      const log = this.db
        .exec(
          "INSERT INTO space_edits(item,rowId,field,author,created,old,value) VALUES(?,?,?,?,?,?,?) RETURNING seq",
          this.item,
          row.id,
          key,
          this.actor,
          Date.now(),
          current,
          b.value,
        )
        .one();
      row.cells[key] = b.value;
      row.versions[key] = Number(log.seq);
      const data = JSON.stringify({ cells: row.cells, versions: row.versions });
      this.reserve(data, row.id);
      this.db.exec("UPDATE space_rows SET data=? WHERE item=? AND id=?", data, this.item, row.id);
      return;
    }
    this.db.exec("UPDATE space_tables SET config=? WHERE item=?", JSON.stringify(c), this.item);
  }
}
