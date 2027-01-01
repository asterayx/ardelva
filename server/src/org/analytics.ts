import type { Env } from "../types";
import type { Field, Sheet } from "./spaceTypes";
import { SpaceError, check, type Form } from "./spaceError";
import { VIEW_MESSAGES, validateView, ViewError, type ViewResultV1 } from "../views/protocol";
import { snapshotMarkdown } from "../views/snapshot";

export class Snapshot {
  constructor(
    readonly tableId: string,
    readonly title: string,
    readonly space: string,
    readonly revision: string,
    readonly admin: boolean,
  ) {}
}
type Data = {
  revision: string;
  source: string;
  license: string;
  hash: string;
  created: string;
  count: number;
  columns: { id: string; name: string; type: string; access?: string; scale?: number }[];
  rows: Record<string, string | boolean | null>[];
  matched: number;
  total: number;
  truncated: boolean;
  limit: number;
  offset: number;
  cursor?: unknown;
  error?: string;
};

async function request(env: Env, input: Form, signal?: AbortSignal) {
  if (!env.ANALYTICS) throw new SpaceError("分析表未启用", 503, { code: "ANALYTICS_DISABLED" });
  let data: Data;
  try {
    const response = await env.ANALYTICS.fetch("https://analytics/query", {
      method: "POST",
      body: JSON.stringify(input),
      signal,
    });
    data = await response.json<Data>();
    if (
      !data?.error &&
      (!response.ok || !Array.isArray(data?.columns) || (!input.describe && !Array.isArray(data.rows)))
    )
      throw new Error();
  } catch {
    throw new SpaceError("分析服务暂不可用", 503, { code: "ANALYTICS_UNAVAILABLE" });
  }
  if (data.error) {
    const code = data.error;
    switch (code) {
      case "BUSY":
        throw new SpaceError("分析服务繁忙，请稍后重试", 429, { code });
      case "TIMEOUT":
        throw new SpaceError("分析查询超时，请缩小范围", 504, { code });
      case "SNAPSHOT_UNAVAILABLE":
        throw new SpaceError("表格快照不可用", 503, { code });
      case "RESOURCE_LIMIT":
        throw new SpaceError("分析资源不足，请稍后重试", 503, { code });
      case "OUTPUT_LIMIT":
      case "QUERY_LIMIT":
        throw new SpaceError("查询超出限制", 400, { code });
      case "NUMERIC_OVERFLOW":
        throw new SpaceError("数值越界", 400, { code });
      case "INVALID_QUERY":
        throw new SpaceError("分析查询无效", 400, { code });
      default:
        throw new SpaceError("分析服务暂不可用", 503, { code: "ANALYTICS_UNAVAILABLE" });
    }
  }
  return data;
}

// Grid values stay decimal strings, including integers outside JS safe range.
function fields(data: Data): Field[] {
  return data.columns.map((c) => ({
    id: c.id,
    name: c.name,
    type:
      c.type === "integer" || c.type === "decimal"
        ? "number"
        : c.type === "boolean"
          ? "checkbox"
          : c.type === "date" || c.type === "datetime"
            ? "date"
            : "text",
    ...(c.type === "datetime" ? { time: true } : {}),
    ...(c.type === "decimal" ? { format: { style: "plain" as const, decimals: c.scale } } : {}),
    access: c.access === "hidden" ? "hidden" : "read",
  }));
}
export async function describe(env: Env, org: string, space: string, revision: unknown) {
  check(typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision), "版本无效", 400);
  const data = await request(env, { org, space, revision, admin: true, describe: true });
  const signature = JSON.stringify(data.columns.map((c) => [c.id, c.type, c.scale ?? 0, c.access ?? "read"]));
  return { revision, fields: fields(data), signature };
}

export async function analyze(
  env: Env,
  org: string,
  resolve: (id: string) => Snapshot,
  id: string,
  op: string,
  b: Form,
  signal?: AbortSignal,
) {
  const ref = resolve(id);
  check(ref instanceof Snapshot, "表格不存在", 404);
  // Even a fresh filter (no after key) can refer to columns from an older
  // revision or a previous admin session. Reject it before validating values.
  const stamp = JSON.stringify([ref.revision, ref.admin]);
  let query: Form;
  let spec;
  if (op === "renderView") {
    try {
      spec = validateView(b.spec);
    } catch (e) {
      if (e instanceof ViewError) throw new SpaceError(e.message, e.status, { code: e.code });
      throw e;
    }
    check(
      (spec.source.tableId === id || spec.source.tableId.toLowerCase() === ref.title.toLowerCase()) &&
        !spec.source.viewId,
      "视图无效",
      400,
    );
    const offset = (b.page as Form | undefined)?.offset ?? 0;
    const q = spec.query;
    if (q.kind === "rows") {
      const { pageSize, ...rest } = q;
      if ((pageSize ?? 20) > 100 || (q.sorts?.length ?? 0) > 1)
        throw new SpaceError(VIEW_MESSAGES.QUERY_LIMIT_EXCEEDED, 400, {
          code: "QUERY_LIMIT_EXCEEDED",
          path: (pageSize ?? 20) > 100 ? "query.pageSize" : "query.sorts",
        });
      query = { ...rest, offset, limit: pageSize ?? 20 };
    } else {
      const { groupLimit, seriesColumnId, ...rest } = q;
      check(!seriesColumnId && !offset, "视图无效", 400);
      query = {
        ...rest,
        limit: groupLimit ?? 30,
        ...(q.groupBy[0].bucket ? {} : { sorts: [{ column: q.metrics[0].id, desc: true }] }),
      };
    }
  } else if (op === "page") {
    if (b.cursor !== undefined)
      check((b.cursor as Form | null)?.stamp === stamp, "权限或版本已变化", 409);
    query = {
      kind: "rows",
      search: b.query,
      filters: b.filters,
      offset: b.offset,
      limit: b.limit,
      sorts: b.sort ? [{ column: b.sort, desc: b.desc }] : [],
      cursor: b.after,
    };
  } else query = b;
  const join = (query.join as Form | undefined)?.tableId;
  const other = typeof join === "string" ? resolve(join) : undefined;
  if (query.join !== undefined)
    check(other instanceof Snapshot && other.space === ref.space, "表格不存在", 404);
  let data: Data;
  try {
    data = await request(env, { org, ...ref, query, other }, signal);
  } finally {
    // Recheck even on invalid input, since the client keeps the last page on 400.
    for (const source of [ref, other])
      if (source)
        check(JSON.stringify(source) === JSON.stringify(resolve(source.tableId)), "权限或版本已变化", 409);
  }
  if (op === "analytics") return { ...data, tableId: id, query };
  const columns = fields(data);
  if (op === "page") {
    const result: Sheet = {
      analytics: { revision: data.revision, source: data.source, after: data.cursor },
      cursor: { stamp, seq: 0 },
      fields: columns,
      changes: [],
      views: [],
      pending: [],
      ownOnly: false,
      view: "",
      sharedView: "",
      offset: data.offset,
      total: data.total,
      limit: data.limit,
      rows: data.rows.map((r) => ({
        id: String(r.rowId),
        deleted: 0,
        owner: "",
        versions: {},
        cells: Object.fromEntries(columns.map((f) => [f.id, String(r[f.id] ?? "")])),
      })),
    };
    return result;
  }
  check(spec);
  const base = {
    version: 1 as const,
    source: { table: { id, name: ref.title }, view: null, revision: data.revision, origin: data.source },
    generatedAt: new Date().toISOString(),
    dependencies: { tablesSeq: 0 },
    warnings: [] as string[],
    markdown: "",
  };
  let out: ViewResultV1;
  const q = spec.query;
  if (q.kind === "rows") {
    const selected = q.columns?.map((k) => columns.find((c) => c.id === k)!) ?? columns;
    out = {
      ...base,
      page: {
        offset: data.offset,
        size: data.limit,
        total: data.total,
        hasMore: data.offset + data.limit < data.total,
      },
      data: {
        kind: "rows",
        columns: selected,
        total: data.total,
        rows: data.rows.map(({ rowId, ...values }) => ({
          id: String(rowId),
          rev: 1,
          seq: 0,
          created: 0,
          mtime: 0,
          values,
          links: {},
        })),
      },
    };
  } else {
    check(spec.presentation.kind === "chart");
    const g = q.groupBy[0];
    const more = data.total - data.rows.length;
    if (more) {
      const shown = data.rows.length + " / " + data.total;
      const strategy = g.bucket ? (b.lang === "en" ? "Earliest" : "按时间取前") : "Top";
      base.warnings.push(
        b.lang === "en"
          ? `${strategy} ${shown} groups shown, ${data.matched} rows included`
          : `${strategy} ${shown} 组，统计覆盖 ${data.matched} 行`,
      );
    }
    out = {
      ...base,
      page: null,
      data: {
        kind: "aggregate",
        chart: {
          type: spec.presentation.chartType,
          title: spec.presentation.title ?? ref.title,
          x: columns.find((c) => c.id === g.columnId)!.name,
          xKind: g.bucket ? "date" : "category",
          labels: data.rows.map((r) => String(r[g.columnId] ?? "∅")),
          rows: data.matched,
          more,
          stacked: false,
          format: null,
          series: q.metrics.map((m) => ({
            name: m.id,
            values: data.rows.map((r) => {
              const v = r[m.id];
              if (v === null) return null;
              check(
                Number.isFinite(Number(v)) && Math.abs(Number(v)) <= Number.MAX_SAFE_INTEGER,
                "数值越界",
                400,
              );
              return Number(v);
            }),
          })),
        },
      },
    };
  }
  out.markdown = snapshotMarkdown(out, spec.presentation.title) + "\n\n> " + id + " @ " + data.revision;
  if (out.warnings.length) out.markdown += "\n\n> " + out.warnings.join(" ");
  return out;
}
