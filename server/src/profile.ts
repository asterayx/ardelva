// 一轮对话的分段耗时（运行记录里的 phases，统计页画成瀑布图）。
//
// 做法和 apilog 一样：当前在哪一轮由 AsyncLocalStorage 传递，深层代码（记忆检索、MCP）直接 span(...)，不用一层层传参数。
// 不在任何一轮里时 span 只是执行函数。只记阶段名和耗时，不记内容。
import { AsyncLocalStorage } from "node:async_hooks";
import type { ApiCall, RunPhase } from "./protocol";

/// 一轮最多记多少段（工具调用很多时后面的不再记）
const MAX_PHASES = 300;

export class Profiler {
  readonly phases: RunPhase[] = [];
  constructor(readonly t0: number) {}
  add(p: RunPhase): RunPhase {
    if (this.phases.length < MAX_PHASES) this.phases.push(p);
    return p;
  }
}

interface Frame { prof: Profiler; depth: number }
const frames = new AsyncLocalStorage<Frame>();

export const withProfiler = <T>(p: Profiler, fn: () => T): T => frames.run({ prof: p, depth: 0 }, fn);
export const currentFrame = (): Frame | undefined => frames.getStore();

/// 记一段：fn 里再调用 span 的算它的子段。note 根据结果补一句说明（例如「缓存」「3 条」）
export async function span<T>(name: string, fn: () => Promise<T> | T, note?: (r: T) => string | undefined): Promise<T> {
  const f = frames.getStore();
  if (!f) return await fn();
  const start = Date.now();
  const p = f.prof.add({ name, at: start - f.prof.t0, ms: 0, depth: f.depth });
  try {
    const r = await frames.run({ prof: f.prof, depth: f.depth + 1 }, fn);
    const n = note?.(r);
    if (n) p.note = n;
    return r;
  } catch (e) {
    p.note = "出错";
    p.error = true;
    throw e;
  } finally {
    p.ms = Date.now() - start;
  }
}

/// 已经算好起止时间的一段（例如排队）
export function mark(prof: Profiler, name: string, start: number, ms: number, note?: string) {
  prof.add({ name, at: start - prof.t0, ms, depth: 0, ...(note ? { note } : {}) });
}

/// apilog 每记一次外部请求调用一次：挂在发出请求时所在的段下面
export function recordApiPhase(f: Frame | undefined, c: ApiCall) {
  if (!f) return;
  const what = c.kind === "llm" ? "模型" : c.kind === "embedding" ? "向量" : c.kind === "rerank" ? "重排" : c.kind === "mcp" ? "MCP" : c.kind;
  f.prof.add({
    name: `${what} · ${c.service}`, at: c.ts - f.prof.t0, ms: c.durationMs, depth: f.depth, api: true,
    note: `${c.status || "网络错误"}，首字节 ${c.ttfbMs}ms`, ...(c.ok ? {} : { error: true }),
  });
}

/// 一行汇总，打到日志里（diagnose 工作流抓日志时能看到）：只列顶层段
export function summaryLine(logId: string, totalMs: number, phases: RunPhase[]): string {
  const s = (ms: number) => (ms / 1000).toFixed(1);
  const top = phases.filter((p) => p.depth === 0 && !p.api);
  const parts = top.map((p) => {
    const kids = phases.filter((c) => c.depth === 1 && c.at >= p.at && c.at <= p.at + p.ms && c.ms >= 200)
      .map((c) => `${c.name} ${s(c.ms)}`);
    return `${p.name} ${s(p.ms)}${kids.length ? `（${kids.join("，")}）` : ""}`;
  });
  return `[run ${logId.slice(0, 8)}] ${s(totalMs)}s = ${parts.join(" + ")}`;
}
