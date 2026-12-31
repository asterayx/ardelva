import { clock } from "./clock";
import {
  browserStore,
  commitLocal,
  configureSqlEngine,
  evictWarmSession,
  executeLocalCore,
  localRequestCore,
  prepare,
  readReplica,
  sqlAdapter,
  syncNativeTables,
  warmSessionGeneration,
  withLibrary,
  type Store,
} from "./deviceCore";
import { runInDeviceWorker } from "./deviceWorkerClient";
import { sqlite, type deviceRequest } from "./deviceService";
import { NotesAPI, resolveNoteFast, useNotes } from "./notes";
import { Tables, type CellValue, type Column, type FilterOp, type RowOut, type TableMeta, type ViewFilter, type ViewSort } from "./tables";
import { baseName, normalizePath, pathKey } from "../../src/notes/paths";
import { extractSubpath, parseSubpath } from "../../src/notes/structure";
import { formatNumber, parseAttachmentRef } from "../../src/tables/engine";

export const engine = configureSqlEngine(sqlite());

export {
  browserStore,
  commitLocal,
  evictWarmSession,
  prepare,
  readReplica,
  sqlAdapter,
  syncNativeTables,
  warmSessionGeneration,
  withLibrary,
  type Store,
};

function emitEvents(events: [string, string | null][]) {
  if (typeof window === "undefined") return;
  for (const [kind, id] of events) {
    window.dispatchEvent(new CustomEvent("device-library", { detail: { kind, id } }));
  }
}

export async function executeLocal(
  store: Store,
  path: string,
  init: RequestInit,
  apps?: Parameters<typeof deviceRequest>[6],
) {
  const { response, events } = await executeLocalCore(store, path, init, clock().main, apps);
  emitEvents(events);
  return response;
}

export async function localRequest(user: string, path: string, init: RequestInit) {
  const timeZone = clock().main;
  if (runInDeviceWorker) {
    const offloaded = await runInDeviceWorker(user, path, init, timeZone);
    if (offloaded) {
      emitEvents(offloaded.events);
      return offloaded.response;
    }
  }
  const { response, events } = await localRequestCore(user, path, init, timeZone);
  emitEvents(events);
  return response;
}

// MARK: 本机个人知识库（personalStorage=local）只读客户端工具执行（#541）

const LOCAL_READ_TOOL_NAMES = new Set([
  "note_list",
  "note_search",
  "note_read",
  "table_list",
  "table_query",
]);

export function isLocalReadTool(name: string): boolean {
  return LOCAL_READ_TOOL_NAMES.has(name);
}

const LOCAL_COL_TYPE_NAMES: Record<Column["type"], string> = {
  text: "文本",
  number: "数字",
  date: "日期",
  select: "单选",
  multi: "多选",
  checkbox: "勾选",
  relation: "关联",
  formula: "公式",
  url: "链接",
  email: "邮箱",
  phone: "电话",
  rating: "评分",
  progress: "进度",
  attachment: "附件",
  auto_number: "自动编号",
  created_time: "创建时间",
  updated_time: "更新时间",
  lookup: "查找",
  rollup: "汇总",
};

const VALID_FILTER_OPS = new Set<string>([
  "eq", "ne", "gt", "gte", "lt", "lte", "contains", "not_contains", "empty", "not_empty", "in",
]);

function findLocalTable(tables: TableMeta[], ref: string): TableMeta {
  const q = ref.trim();
  const hit =
    tables.find((t) => t.id === q) ??
    tables.find((t) => t.name === q) ??
    tables.find((t) => t.name.toLowerCase() === q.toLowerCase());
  if (!hit) throw new Error(`没有找到表格「${ref}」。可以先用 table_list 查看有哪些表格`);
  return hit;
}

function findLocalColumn(t: TableMeta, ref: string): Column {
  const q = ref.trim();
  const hit =
    t.columns.find((c) => c.id === q) ??
    t.columns.find((c) => c.name === q) ??
    t.columns.find((c) => c.name.toLowerCase() === q.toLowerCase());
  if (!hit) throw new Error(`表格「${t.name}」里没有列「${ref}」`);
  return hit;
}

function displayLocalCell(col: Column, row: RowOut): string {
  if (row.errors?.[col.id]) return row.errors[col.id];
  if (col.type === "relation") {
    return (row.links[col.id] ?? []).filter((l) => !l.missing).map((l) => l.title).join(", ");
  }
  const v: CellValue = row.values[col.id] ?? null;
  if (v === null || v === undefined) return "";
  if (col.type === "attachment") {
    const arr = Array.isArray(v) ? v : [String(v)];
    return arr.map((x) => parseAttachmentRef(x).name).filter(Boolean).join(", ");
  }
  if (Array.isArray(v)) return v.join(", ");
  if (col.type === "progress" && typeof v === "number") return `${Math.round(v * 100) / 100}%`;
  if (typeof v === "number") return formatNumber(v, col.format);
  if (typeof v === "boolean") return v ? "✓" : "";
  return String(v);
}

function bucketDateValue(raw: string, bucket: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!m) return raw;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (bucket === "year") return `${year}`;
  if (bucket === "quarter") return `${year}-Q${Math.floor((month - 1) / 3) + 1}`;
  if (bucket === "month") return `${m[1]}-${m[2]}`;
  if (bucket === "day") return `${m[1]}-${m[2]}-${m[3]}`;
  if (bucket === "week") {
    const dt = new Date(Date.UTC(year, month - 1, day));
    const wd = (dt.getUTCDay() + 6) % 7;
    dt.setUTCDate(dt.getUTCDate() - wd);
    return dt.toISOString().slice(0, 10);
  }
  return raw;
}

function describeLocalTable(t: TableMeta, allTables: TableMeta[]): string {
  const lines = [
    `表格「${t.name}」（id ${t.id}，${t.rows} 行）${t.description ? `：${t.description}` : ""}`,
    "列：",
  ];
  for (const c of t.columns) {
    let s = `- ${c.name}：${LOCAL_COL_TYPE_NAMES[c.type] ?? c.type}`;
    if (c.type === "select" || c.type === "multi") {
      s += `，选项：${(c.choices ?? []).map((x) => x.name).join("、") || "（无）"}`;
    }
    if (c.type === "date" && c.time) s += "，带时间";
    if (c.type === "relation" && c.target) {
      const targetName = "note" in c.target ? "笔记" : (allTables.find((x) => x.id === (c.target as { table: string }).table)?.name ?? "（已删除的表）");
      s += `，关联到 ${targetName}${c.single ? "（只能一条）" : ""}`;
    }
    if (c.type === "formula" && c.formula) s += `，公式 ${c.formula}`;
    if (c.format?.style === "percent") s += "，百分比";
    if (c.format?.style === "currency") s += `，货币 ${c.format.symbol ?? "¥"}`;
    if (c.description) s += `。${c.description}`;
    lines.push(s);
  }
  if (t.columns[0]) lines.push(`（第一列「${t.columns[0].name}」是每条记录的名字，关联时按它找记录）`);
  return lines.join("\n");
}

function formatLocalRowsTable(cols: Column[], rows: RowOut[]): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const header = `| id | ${cols.map((c) => esc(c.name)).join(" | ")} |`;
  const sep = `|---|${cols.map(() => "---").join("|")}|`;
  const body = rows.map((r) => {
    const cells = cols.map((c) => {
      const text = displayLocalCell(c, r);
      return esc(text.length > 300 ? text.slice(0, 300) + "…" : text);
    });
    return `| ${r.id} | ${cells.join(" | ")} |`;
  });
  return [header, sep, ...body].join("\n");
}

export async function runLocalReadTool(name: string, rawArgs: string): Promise<string> {
  let a: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(rawArgs || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) a = parsed as Record<string, unknown>;
  } catch {
    a = {};
  }

  switch (name) {
    case "note_list": {
      await useNotes.getState().refresh();
      const folder = normalizePath(typeof a.folder === "string" ? a.folder : "");
      const all = Object.values(useNotes.getState().notes)
        .filter((r) => !r.deleted && (!folder || pathKey(r.path).startsWith(pathKey(folder) + "/")))
        .sort((x, y) => x.path.localeCompare(y.path));
      if (!all.length) return "笔记库是空的。";
      const offset = a.offset ?? 0;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error("offset 必须是非负整数");
      }
      const lines = all.slice(offset, offset + 300).map((r) =>
        r.kind === "dir"
          ? `- ${r.path}/`
          : `- ${r.path}${r.kind === "md" && r.title !== baseName(r.path) ? `（${r.title}）` : ""}${r.tags.length ? ` ${r.tags.map((tg) => "#" + tg).join(" ")}` : ""}`,
      );
      return lines.join("\n") + (all.length > offset + 300 ? `\n…共 ${all.length} 项，继续请传 offset=${offset + 300}` : "");
    }

    case "note_search": {
      const query = typeof a.query === "string" ? a.query.trim() : "";
      if (!query) return "没有找到。";
      const hits = await NotesAPI.search(query);
      const top = hits.slice(0, 15);
      return top.length ? top.map((h) => `- ${h.note.path}（${h.note.title}）\n  ${h.snippet}`).join("\n") : "没有找到。";
    }

    case "note_read": {
      const full = typeof a.path === "string" ? a.path.trim() : "";
      const hash = full.indexOf("#");
      const raw = (hash >= 0 ? full.slice(0, hash) : full).trim();
      const sub = hash >= 0 ? full.slice(hash + 1) : undefined;
      if (!raw) throw new Error("请提供笔记路径");
      if (!useNotes.getState().loaded) await useNotes.getState().refresh();
      const lookupNote = () => {
        const notes = useNotes.getState().notes;
        const resolved = resolveNoteFast(notes, raw);
        if (resolved) return resolved;
        const targetKey = pathKey(raw.replace(/^\/+/, ""));
        return Object.values(notes).find((n) => !n.deleted && pathKey(n.path) === targetKey) ?? null;
      };
      let note = lookupNote();
      if (!note) {
        await useNotes.getState().refresh();
        note = lookupNote();
      }
      if (!note || note.deleted) throw new Error(`没有找到笔记「${raw}」`);
      if (note.kind === "dir") return `「${note.path}」是文件夹，可以用 note_list 看里面有什么。`;
      if (note.kind !== "md") return `「${note.path}」是附件，当前本机模式仅支持读取 Markdown 笔记正文。`;
      const { content } = await NotesAPI.read(note.id);
      let body = content ?? "";
      let header = `# ${note.path}\n`;
      if (sub && (parseSubpath(sub).heading || parseSubpath(sub).block)) {
        const part = extractSubpath(body, sub);
        if (part === null) throw new Error(`「${note.path}」里没有「${sub}」`);
        body = part;
        header = `# ${note.path}#${sub}\n`;
      }
      const offset = typeof a.offset === "number" && Number.isFinite(a.offset) && a.offset > 0 ? Math.floor(a.offset) : 0;
      const limit = typeof a.length === "number" && Number.isFinite(a.length) && a.length > 0 ? Math.min(24000, Math.floor(a.length)) : 12000;
      const slice = body.slice(offset, offset + limit);
      const more = offset + slice.length < body.length
        ? `\n\n…（已显示 ${offset}–${offset + slice.length} / 共 ${body.length} 字，继续请传 offset=${offset + slice.length}）`
        : "";
      return header + slice + more;
    }

    case "table_list": {
      const { tables } = await Tables.active();
      const ref = typeof a.table === "string" ? a.table.trim() : "";
      if (ref) return describeLocalTable(findLocalTable(tables, ref), tables);
      if (!tables.length) return "用户还没有表格。";
      return tables
        .map((t) => `- ${t.name}（${t.rows} 行，${t.columns.length} 列，id ${t.id}）${t.description ? `：${t.description}` : ""}\n  列：${t.columns.map((c) => `${c.name}（${LOCAL_COL_TYPE_NAMES[c.type] ?? c.type}）`).join("、")}`)
        .join("\n");
    }

    case "table_query": {
      const { tables } = await Tables.active();
      const t = findLocalTable(tables, typeof a.table === "string" ? a.table : "");
      const filters: ViewFilter[] = (Array.isArray(a.filters) ? a.filters : []).map((f) => {
        const item = f as { column?: unknown; op?: unknown; value?: unknown } | null;
        if (!item || typeof item.column !== "string") throw new Error("筛选条件要写 column");
        if (typeof item.op !== "string" || !VALID_FILTER_OPS.has(item.op)) {
          throw new Error(`不支持的筛选条件 op：${String(item.op)}`);
        }
        return { column: findLocalColumn(t, item.column).id, op: item.op as FilterOp, value: item.value as ViewFilter["value"] };
      });
      const match: "all" | "any" = a.match === "any" ? "any" : "all";
      const search = typeof a.search === "string" && a.search.trim() ? a.search.trim() : undefined;
      const ids = Array.isArray(a.ids) ? a.ids.map(String) : undefined;
      const sorts: ViewSort[] = (Array.isArray(a.sort) ? a.sort : [])
        .map((s) => s as { column?: unknown; desc?: unknown } | null)
        .filter((s): s is { column: string; desc?: unknown } => !!s && typeof s.column === "string" && !!s.column.trim())
        .map((s) => ({ column: findLocalColumn(t, s.column).id, desc: !!s.desc }));
      const groupBySpecs = Array.isArray(a.group_by) ? a.group_by.map(String).filter(Boolean) : [];
      const aggs = (Array.isArray(a.aggregates) ? a.aggregates : [])
        .map((x) => x as { fn?: unknown; column?: unknown } | null)
        .filter((x): x is { fn: string; column?: unknown } => !!x && typeof x.fn === "string")
        .map((x) => ({ fn: x.fn, column: typeof x.column === "string" && x.column ? findLocalColumn(t, x.column) : undefined }));

      if (groupBySpecs.length || aggs.length) {
        const groupCols = groupBySpecs.map((spec) => {
          const m = /^(.*):(day|week|month|quarter|year)$/.exec(spec);
          return { col: findLocalColumn(t, m ? m[1] : spec), bucket: m?.[2], label: m ? `${findLocalColumn(t, m[1]).name}（${m[2]}）` : findLocalColumn(t, spec).name };
        });
        const metrics = aggs.length ? aggs : [{ fn: "count", column: undefined }];
        const allRows: RowOut[] = [];
        for (let off = 0; ; off += 1000) {
          const page = await Tables.query(t.id, { ids, filters, match, search, offset: off, limit: 1000 });
          allRows.push(...page.rows);
          if (allRows.length >= page.total || !page.rows.length) break;
        }
        const groups = new Map<string, { key: string[]; rows: RowOut[] }>();
        for (const row of allRows) {
          const key = groupCols.map(({ col, bucket }) => {
            const text = displayLocalCell(col, row);
            return bucket && text ? bucketDateValue(text, bucket) : text;
          });
          const k = JSON.stringify(key);
          const entry = groups.get(k);
          if (entry) entry.rows.push(row);
          else groups.set(k, { key, rows: [row] });
        }
        if (!groups.size && !groupCols.length) groups.set("[]", { key: [], rows: [] });
        const metricVal = (fn: string, col: Column | undefined, list: RowOut[]): string => {
          if (fn === "count") return String(list.length);
          if (!col) return "—";
          const vals = list.map((r) => r.values[col.id]);
          const nonEmpty = vals.filter((v) => v !== null && v !== undefined && v !== "" && (!Array.isArray(v) || v.length > 0));
          if (fn === "count_empty") return String(list.length - nonEmpty.length);
          if (fn === "count_filled") return String(nonEmpty.length);
          if (fn === "count_distinct") return String(new Set(nonEmpty.map((v) => JSON.stringify(v))).size);
          const nums = nonEmpty.map((v) => (typeof v === "number" ? v : Number(v))).filter((n) => Number.isFinite(n));
          if (!nums.length) return "—";
          const num =
            fn === "sum" ? nums.reduce((acc, n) => acc + n, 0) :
            fn === "avg" ? nums.reduce((acc, n) => acc + n, 0) / nums.length :
            fn === "min" ? Math.min(...nums) :
            fn === "max" ? Math.max(...nums) : NaN;
          if (!Number.isFinite(num)) return "—";
          return formatNumber(num, col.format);
        };
        const metricHeaders = metrics.map((m) => (m.column ? `${m.fn}(${m.column.name})` : m.fn));
        const head = [...groupCols.map((g) => g.label), ...metricHeaders];
        const groupList = [...groups.values()].slice(0, 500);
        const lines = [
          `| ${head.join(" | ")} |`,
          `|${head.map(() => "---").join("|")}|`,
          ...groupList.map((g) => `| ${[...g.key.map((k) => k || "（空）"), ...metrics.map((m) => metricVal(m.fn, m.column, g.rows))].join(" | ")} |`),
        ];
        return `表格「${t.name}」${filters.length || search ? "符合条件的" : ""}汇总（${groups.size} 组）：\n${lines.join("\n")}`;
      }

      const limit = Math.min(200, Math.max(1, typeof a.limit === "number" && Number.isFinite(a.limit) ? Math.floor(a.limit) : 50));
      const offset = Math.max(0, typeof a.offset === "number" && Number.isFinite(a.offset) ? Math.floor(a.offset) : 0);
      const res = await Tables.query(t.id, { ids, filters, match, search, sorts, limit, offset });
      const cols = Array.isArray(a.columns) && a.columns.length
        ? a.columns.map((c) => findLocalColumn(t, String(c)))
        : t.columns;
      if (!res.total) return `表格「${t.name}」里没有符合条件的行。`;
      const range = res.rows.length < res.total ? `，下面是第 ${offset + 1}–${offset + res.rows.length} 行（用 offset 看后面的）` : "";
      return `表格「${t.name}」共 ${res.total} 行符合条件${range}：\n${formatLocalRowsTable(cols, res.rows)}`;
    }

    default:
      throw new Error(`不支持的本机只读工具：${name}`);
  }
}

