import { rangeRows } from "../tables/choiceRange";
import { Engine } from "../tables/engine";
import { isErr, toText } from "../tables/formula";
import type { PaintMap } from "../tables/paint";
import { presentation } from "../tables/presentation";
import { CHOICE_COLORS, type Column, type TableMeta, type TableRow, type TableView } from "../tables/types";
import { check, short } from "./spaceError";
import { fieldSpec, serialize, TeamEngine } from "./teamEngine";

type Snapshot = { meta: TableMeta; rows: TableRow[] };

function newRowId(used: Set<string>): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const bytes = new Uint8Array(9);
  for (;;) {
    crypto.getRandomValues(bytes);
    let id = "r";
    for (let i = 0; i < 9; i++) id += alphabet[bytes[i] % 36];
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
}

function remapViews(
  views: TableView[],
  keptColIds: Set<string>,
  relationColIds: Set<string>,
  rowIds: Map<string, string>,
): TableView[] {
  return views.map((v) => {
    const filters = (v.filters ?? [])
      .filter((f) => keptColIds.has(f.column))
      .map((f) => {
        if (!relationColIds.has(f.column)) return f;
        if (typeof f.value === "string" && rowIds.has(f.value)) return { ...f, value: rowIds.get(f.value) };
        if (Array.isArray(f.value)) {
          return { ...f, value: f.value.map((x) => (typeof x === "string" && rowIds.has(x) ? rowIds.get(x) : x)) };
        }
        return f;
      });
    const sorts = (v.sorts ?? []).filter((s) => keptColIds.has(s.column));
    const hidden = (v.hidden ?? []).filter((cid) => keptColIds.has(cid));
    const merges = v.merges
      ?.map((m) => ({
        rows: (m.rows ?? []).map((rid) => rowIds.get(rid)).filter((x): x is string => !!x),
        columns: (m.columns ?? []).filter((cid) => keptColIds.has(cid)),
      }))
      .filter((m, idx) => {
        const orig = v.merges![idx];
        return (
          orig &&
          m.rows.length === orig.rows.length &&
          m.columns.length === orig.columns.length &&
          m.rows.length * m.columns.length >= 2
        );
      });
    let paint: PaintMap | undefined;
    if (v.paint && typeof v.paint === "object" && !Array.isArray(v.paint)) {
      const nextPaint: PaintMap = {};
      for (const [k, val] of Object.entries(v.paint)) {
        if (k.startsWith("r/")) {
          const nr = rowIds.get(k.slice(2));
          if (nr) nextPaint["r/" + nr] = val;
        } else if (k.startsWith("c/")) {
          const cid = k.slice(2);
          if (keptColIds.has(cid)) nextPaint[k] = val;
        } else if (k.startsWith("s/")) {
          const parts = k.split("/");
          if (parts.length === 3) {
            const nr = rowIds.get(parts[1]);
            if (nr && keptColIds.has(parts[2])) nextPaint[`s/${nr}/${parts[2]}`] = val;
          }
        }
      }
      if (Object.keys(nextPaint).length > 0) paint = nextPaint;
    }
    return {
      ...v,
      filters,
      sorts,
      hidden,
      merges: merges?.length ? merges : undefined,
      paint,
    };
  });
}

// Treat local snapshots as untrusted input even after authentication. Never
// resolve a personal ID on behalf of another user. All inserts share one transaction.
export function copyTables(
  db: SqlStorage,
  actor: string,
  space: string,
  snapshots: Snapshot[],
  noticesOut?: string[],
) {
  check(Array.isArray(snapshots) && snapshots.length > 0 && snapshots.length <= 10, "请选择表格", 400);
  const idsSeen = new Set<string>();
  const unique = (id: string) => {
    check(typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id) && !idsSeen.has(id), "表格标识无效", 400);
    idsSeen.add(id);
  };
  for (const s of snapshots) {
    check(
      s?.meta &&
        Array.isArray(s.meta.columns) &&
        Array.isArray(s.meta.views) &&
        Array.isArray(s.rows) &&
        s.rows.length <= 10000 &&
        s.meta.columns.length <= 40,
      "表格结构无效",
      400,
    );
    unique(s.meta.id);
    for (const r of s.rows) {
      check(r?.values && typeof r.values === "object" && !Array.isArray(r.values), "记录无效", 400);
      unique(r.id);
    }
    for (const c of s.meta.columns)
      check(
        c &&
          typeof c.id === "string" &&
          c.id.length <= 100 &&
          !Object.hasOwn(Object.prototype, c.id) &&
          (!c.target || typeof c.target === "object"),
        "字段无效",
        400,
      );
  }

  const byId = new Map(snapshots.map((s) => [s.meta.id, s]));
  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  const snapshotEngine = new Engine({
    table: (tid) => byId.get(tid)?.meta ?? null,
    rows: (tid) => byId.get(tid)?.rows ?? [],
    note: () => null,
    today: nowIso.slice(0, 10),
    now: nowIso.slice(0, 16).replace("T", " "),
  });

  const keys = new Map(snapshots.map(({ meta }) => [meta.id, crypto.randomUUID()]));
  const usedRowIds = new Set<string>();
  const ids = new Map(snapshots.flatMap(({ rows }) => rows.map((r) => [r.id, newRowId(usedRowIds)] as const)));
  const now = nowDate.getTime();

  for (const { meta, rows } of snapshots) {
    const id = keys.get(meta.id)!;
    const sheetRangeIds = new Set(meta.columns.filter((c) => c.sheetRange).map((c) => c.id));
    const sourceColumns = meta.columns.filter((c) => !c.sheetRange);
    check(rows.length <= 10000 && sourceColumns.length > 0 && sourceColumns.length <= 40, "表格已满", 400);

    const materializedValues = new Map<string, Map<string, string | number | null>>();
    const fields = sourceColumns.map((c) => {
      const referencesSheetRange =
        c.type === "formula" && [...sheetRangeIds].some((rid) => (c.formula ?? "").includes("{" + rid + "."));
      if (c.type === "formula" && (c.mixed || c.sheetOps || referencesSheetRange)) {
        const colVals = new Map<string, string | number | null>();
        let hasValue = false;
        let allNumeric = true;
        for (const r of rows) {
          const evaluated = snapshotEngine.value(meta, r, c);
          let v: string | number | null = null;
          if (evaluated !== null && evaluated !== undefined && !isErr(evaluated)) {
            if (typeof evaluated === "number" && Number.isFinite(evaluated)) {
              v = evaluated;
            } else {
              const s = toText(evaluated);
              v = s === "" ? null : s;
              if (v !== null) allNumeric = false;
            }
          } else {
            const raw = r.values[c.id];
            if (typeof raw === "number" && Number.isFinite(raw)) {
              v = raw;
            } else if (typeof raw === "string" && raw !== "") {
              v = raw;
              allNumeric = false;
            }
          }
          if (v !== null) hasValue = true;
          colVals.set(r.id, v);
        }
        materializedValues.set(c.id, colVals);
        noticesOut?.push(`${meta.name}.${c.name}`);
        const asNumber = allNumeric && (hasValue || !!c.format);
        const specInput: Column = {
          id: c.id,
          name: c.name,
          type: asNumber ? "number" : "text",
          ...(asNumber && c.format ? { format: c.format } : {}),
        };
        return fieldSpec(specInput, c.id);
      }

      if ((c.type === "select" || c.type === "multi") && (c.choiceRange || !Array.isArray(c.choices))) {
        const seenNames = new Set<string>();
        const ordered: { name: string; color: string }[] = [];
        const addName = (rawName: string, preferredColor?: string) => {
          const trimmed = rawName.trim();
          if (!trimmed || seenNames.has(trimmed) || ordered.length >= 100) return;
          seenNames.add(trimmed);
          ordered.push({
            name: trimmed,
            color: preferredColor ?? CHOICE_COLORS[ordered.length % CHOICE_COLORS.length],
          });
        };
        for (const existing of c.choices ?? []) {
          if (typeof existing === "string") addName(existing);
          else if (existing?.name) addName(existing.name, existing.color);
        }
        if (c.choiceRange) {
          const src = byId.get(c.choiceRange.table);
          const srcCol = src?.meta.columns.find((x) => x.id === c.choiceRange!.column);
          if (src && srcCol) {
            for (const sr of rangeRows(c.choiceRange, src.rows)) {
              const val = snapshotEngine.value(src.meta, sr, srcCol);
              if (val != null && !isErr(val)) addName(toText(val));
            }
          }
        }
        for (const r of rows) {
          const rv = r.values[c.id];
          if (typeof rv === "string") addName(rv);
          else if (Array.isArray(rv)) for (const item of rv) if (typeof item === "string") addName(item);
        }
        return fieldSpec({ ...c, choiceRange: undefined, choices: ordered }, c.id);
      }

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
            ?.meta.columns.find((x) => x.id === c.inverse && !x.sheetRange);
          check(inverse?.inverse === c.id, "无效的关联或公式", 400);
          f.inverse = c.inverse;
          // Prefer the single-valued side as the editable foreign key.
          f.reverse = !!f.single === !!inverse.single ? c.id > inverse.id : !f.single;
        }
      }
      return f;
    });

    const keptColIds = new Set(fields.map((f) => f.id));
    const relationColIds = new Set(fields.filter((f) => f.type === "relation").map((f) => f.id));
    const remappedViews = remapViews(meta.views, keptColIds, relationColIds, ids);
    const defaultPresentation = remappedViews[0] ? presentation(remappedViews[0], fields) : undefined;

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
      JSON.stringify({
        fields,
        views: remappedViews,
        ...(defaultPresentation && Object.keys(defaultPresentation).length ? { presentation: defaultPresentation } : {}),
        ownOnly: false,
        sharedView: "",
      }),
    );
    let bytes = 0;
    for (const r of rows) {
      const cells: Record<string, string> = {};
      for (const f of fields) {
        if (f.reverse || f.type === "formula" || f.type === "created_time" || f.type === "updated_time" || f.type === "lookup" || f.type === "rollup") continue;
        const materialized = materializedValues.get(f.id);
        const v = materialized ? materialized.get(r.id) : r.values[f.id];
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
      const json = JSON.stringify({ cells, versions: {}, created: r.created || now, mtime: r.mtime || r.created || now });
      bytes += new TextEncoder().encode(json).length;
      check(bytes <= 6 * 1024 * 1024, "表格已满", 400);
      db.exec("INSERT INTO space_rows VALUES (?,?,?,?,0)", id, ids.get(r.id)!, actor, json);
    }
    db.exec("UPDATE space_tables SET bytes=? WHERE item=?", bytes, id);
    const autoFields = fields.filter((f) => f.type === "auto_number");
    if (autoFields.length) {
      db.exec("CREATE TABLE IF NOT EXISTS space_table_counters (item TEXT, field TEXT, next INTEGER NOT NULL, PRIMARY KEY (item, field))");
      for (const af of autoFields) {
        const prefix = af.prefix ?? "";
        let maxN = 0;
        for (const r of rows) {
          const raw = r.values[af.id];
          if (typeof raw !== "string" || (prefix && !raw.startsWith(prefix))) continue;
          const tail = prefix ? raw.slice(prefix.length) : raw;
          if (/^\d+$/.test(tail)) {
            const n = Number(tail);
            if (Number.isSafeInteger(n) && n > maxN) maxN = n;
          }
        }
        db.exec("INSERT OR REPLACE INTO space_table_counters (item, field, next) VALUES (?, ?, ?)", id, af.id, maxN);
      }
    }
  }
  for (const key of keys.values()) new TeamEngine(db, key, actor, true).validate();
  return [...keys.values()];
}
