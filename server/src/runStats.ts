import type { Store } from "./store";
import type { RunLog } from "./types";
import { localParts, statsPeriod } from "./calendar/time";

/** 「从现在重新统计」的起点（毫秒）：存在账号自己的库里，各端看到的一样。0 是没有设。只影响统计页，不删任何记录。 */
export const STATS_FROM_KEY = "stats_from";
export function statsFrom(store: Pick<Store, "getKV">) {
  const n = Number(store.getKV(STATS_FROM_KEY));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function summarySince(q: URLSearchParams, tz: string, from = 0) {
  return Math.max(from, periodSince(q, tz));
}

function periodSince(q: URLSearchParams, tz: string) {
  // 旧客户端用同一个毫秒时间戳请求汇总与明细。新版从响应读取自然日边界。
  const explicit = Number(q.get("since"));
  if (!q.has("period") && q.get("since")?.trim() && Number.isSafeInteger(explicit) && explicit >= 0) return explicit;
  const days = Math.min(Math.max(Math.round(Number(q.get("days")) || 7), 1), 30);
  return statsPeriod(days, tz).since;
}

export function runStats(store: Store, days: number, tz: string, from = 0) {
  const n = Math.min(Math.max(Math.round(days) || 7, 1), 90);
  const { dates, since } = statsPeriod(n, tz);
  const keyOf = (ms: number) => { const p = localParts(ms, tz); return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`; };
  type Agg = { runs: number; ok: number; errors: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; ft: number; dur: number; ftCount: number; durCount: number };
  const blank = (): Agg => ({ runs: 0, ok: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, ft: 0, dur: 0, ftCount: 0, durCount: 0 });
  const byDay = new Map(dates.map((d) => [d, blank()]));
  const total = blank();
  const tools = new Map<string, { count: number; errors: number; ms: number }>();
  let toolCalls = 0, toolErrors = 0, cacheReported = false;
  const add = (a: Agg, l: RunLog) => {
    a.runs++;
    if (l.status === "ok" || l.status === "max_steps") a.ok++;
    if (l.status === "error") a.errors++;
    a.inputTokens += l.inputTokens; a.outputTokens += l.outputTokens; a.cacheReadTokens += l.cacheReadTokens;
    if (l.firstTokenMs != null) { a.ft += l.firstTokenMs; a.ftCount++; }
    if (l.endedAt) { a.dur += l.endedAt - l.startedAt; a.durCount++; }
  };
  for (const l of store.logsSince(Math.max(since, from))) {
    if (l.status === "running") continue;
    const day = byDay.get(keyOf(l.startedAt));
    if (!day) continue;
    add(day, l);
    add(total, l);
    if (l.cacheReported) cacheReported = true;
    for (const st of l.stepDetails ?? []) for (const t of st.tools) {
      const x = tools.get(t.name) ?? { count: 0, errors: 0, ms: 0 };
      x.count++; x.ms += t.durationMs; if (t.isError) { x.errors++; toolErrors++; }
      toolCalls++;
      tools.set(t.name, x);
    }
  }
  const view = ({ ft, dur, ftCount, durCount, ...rest }: Agg) => ({
    ...rest, avgFirstTokenMs: ftCount ? Math.round(ft / ftCount) : 0, avgDurationMs: durCount ? Math.round(dur / durCount) : 0,
  });
  return {
    from,
    days: dates.map((d) => ({ date: d, ...view(byDay.get(d)!) })),
    totals: {
      ...view(total),
      cacheHitRate: total.inputTokens ? Math.round((total.cacheReadTokens / total.inputTokens) * 1000) / 1000 : 0,
      toolCalls, toolErrors, cacheReported,
    },
    topTools: [...tools.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 15)
      .map(([name, x]) => ({ name, count: x.count, errors: x.errors, avgMs: Math.round(x.ms / x.count) })),
  };
}
