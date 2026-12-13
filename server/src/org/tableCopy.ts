import type { TableMeta, TableRow } from "../tables/types";
import { check, short } from "./spaceError";
import { fieldSpec, serialize, TeamEngine } from "./teamEngine";

type Snapshot = { meta: TableMeta; rows: TableRow[] };
// Only invoked with a snapshot assembled by the authenticated UserAgent. Never
// resolve a personal ID on behalf of another user. All inserts share one transaction.
export function copyTables(db: SqlStorage, actor: string, space: string, snapshots: Snapshot[]) {
  const keys = new Map(snapshots.map(({ meta }) => [meta.id, crypto.randomUUID()]));
  const ids = new Map(snapshots.flatMap(({ rows }) => rows.map((r) => [r.id, crypto.randomUUID()] as const)));
  const now = Date.now();
  for (const { meta, rows } of snapshots) {
    const id = keys.get(meta.id)!;
    check(rows.length <= 10000 && meta.columns.length > 0 && meta.columns.length <= 40, "表格已满", 400);
    const fields = meta.columns.map((c) => {
      if (c.type === "relation")
        check(
          c.target && "table" in c.target && keys.has(c.target.table),
          "请一并选择关联表，个人笔记关联不能复制",
          400,
        );
      const f = fieldSpec(c, c.id);
      if (c.target && "table" in c.target) {
        const target = c.target.table;
        f.target = { table: keys.get(target)! };
        if (c.inverse) {
          const inverse = snapshots
            .find((s) => s.meta.id === target)
            ?.meta.columns.find((x) => x.id === c.inverse);
          check(inverse?.inverse === c.id, "无效的关联或公式", 400);
          f.inverse = c.inverse;
          // Prefer the single-valued side as the editable foreign key.
          f.reverse = !!f.single === !!inverse.single ? c.id > inverse.id : !f.single;
        }
      }
      return f;
    });
    db.exec(
      "INSERT INTO space_items VALUES(?,?,?,'table',1,?,?,0,'{}')",
      space,
      id,
      short(meta.name, 240),
      actor,
      now,
    );
    db.exec("INSERT INTO space_versions VALUES(?,1,'',?,?)", id, actor, now);
    db.exec(
      "INSERT INTO space_tables(item,config) VALUES(?,?)",
      id,
      JSON.stringify({ fields, views: meta.views, ownOnly: false, sharedView: "" }),
    );
    let bytes = 0;
    for (const r of rows) {
      const cells: Record<string, string> = {};
      for (const f of fields) {
        if (f.reverse || f.type === "formula") continue;
        const v = r.values[f.id];
        if (v == null) continue;
        const raw =
          f.type === "relation" && Array.isArray(v)
            ? v.map((k) => {
                check(ids.has(k), "无效的关联或公式", 400);
                return ids.get(k)!;
              })
            : v;
        cells[f.id] = serialize(raw);
        check(cells[f.id].length <= 4000, "内容过长", 400);
      }
      const json = JSON.stringify({ cells, versions: {} });
      bytes += new TextEncoder().encode(json).length;
      check(bytes <= 6 * 1024 * 1024, "表格已满", 400);
      db.exec("INSERT INTO space_rows VALUES (?,?,?,?,0)", id, ids.get(r.id)!, actor, json);
    }
    db.exec("UPDATE space_tables SET bytes=? WHERE item=?", bytes, id);
  }
  for (const key of keys.values()) new TeamEngine(db, key, actor, true).validate();
  return [...keys.values()];
}
