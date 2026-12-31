import type { AgentToolDef } from "./tool";
import { ToolError, argBool, argString } from "./tool";
import type { Schedule, ScheduledTask } from "./types";
import type { Store } from "./store";

import { localParts, zonedTime } from "./calendar/time";
export { localParts, zonedTime };

/// 1 = 周一 … 7 = 周日
function weekday(y: number, m: number, d: number): number {
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

function parseHM(s: string): { h: number; min: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec((s ?? "").trim());
  if (!m || +m[1] > 23 || +m[2] > 59) throw new ToolError(`时间格式应为 HH:MM，收到：${s}`);
  return { h: +m[1], min: +m[2] };
}

/// 解析本地时间字符串，例如 "2026-12-05 08:00"、"2026-12-05T08:00"
export function parseLocalDateTime(s: string, tz: string): number {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(s.trim());
  const invalid = () => new ToolError(`无法解析时间：${s}（应为 YYYY-MM-DD HH:MM）`);
  if (!m) throw invalid();
  const [y, month, d, h, min] = m.slice(1, 6).map(Number);
  const seconds = Number(m[6] || 0), millis = Number((m[7] || "").padEnd(3, "0"));
  const day = new Date(Date.UTC(y, month - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== month - 1 || day.getUTCDate() !== d ||
      h > 23 || min > 59 || seconds > 59) throw invalid();
  if (m[8]) {
    const t = Date.parse(s.trim());
    if (!Number.isFinite(t)) throw invalid();
    return t;
  }
  return zonedTime(y, month, d, h, min, tz) + seconds * 1000 + millis;
}

export const MIN_INTERVAL = 30;

export type ScheduleWithUntil =
  | { type: "once"; at: number }
  | { type: "daily"; time: string; weekdays?: number[] | null; until?: string | null }
  | { type: "monthly"; day: number; time: string; until?: string | null }
  | { type: "interval"; minutes: number; until?: string | null };

function parseUntil(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw new ToolError("结束日期格式应为 YYYY-MM-DD");
  const s = raw.trim();
  if (!s) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new ToolError(`结束日期格式应为 YYYY-MM-DD，收到：${raw}`);
  const [y, month, d] = m.slice(1, 4).map(Number);
  const day = new Date(Date.UTC(y, month - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== month - 1 || day.getUTCDate() !== d) {
    throw new ToolError(`无效的结束日期：${raw}`);
  }
  return s;
}

function untilOf(s: ScheduleWithUntil | Schedule | undefined): string | undefined {
  if (!s || s.type === "once") return undefined;
  const u = (s as { until?: string | null }).until;
  return typeof u === "string" && u.trim() ? u.trim() : undefined;
}

function localYmd(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/// 校验并规范化
export function normalizeSchedule(raw: any, tz: string): ScheduleWithUntil {
  if (!raw || typeof raw !== "object") throw new ToolError("缺少 schedule");
  switch (raw.type) {
    case "once": {
      const at = typeof raw.at === "number" ? raw.at : parseLocalDateTime(String(raw.at ?? ""), tz);
      if (!Number.isFinite(new Date(at).getTime())) throw new ToolError("时间格式应为 YYYY-MM-DD HH:MM");
      return { type: "once", at };
    }
    case "daily": {
      parseHM(raw.time);
      const until = parseUntil(raw.until);
      let weekdays: number[] | null = null;
      if (Array.isArray(raw.weekdays) && raw.weekdays.length) {
        weekdays = [...new Set<number>(raw.weekdays.map(Number).filter((n: number) => n >= 1 && n <= 7))].sort();
        if (!weekdays.length) throw new ToolError("weekdays 应为 1-7（1 = 周一）");
        if (weekdays.length === 7) weekdays = null;
      }
      return { type: "daily", time: raw.time.trim(), weekdays, ...(until ? { until } : {}) };
    }
    case "monthly": {
      parseHM(raw.time);
      const until = parseUntil(raw.until);
      const day = Math.round(Number(raw.day));
      if (!(day >= 1 && day <= 31)) throw new ToolError("day 应为 1-31");
      return { type: "monthly", day, time: raw.time.trim(), ...(until ? { until } : {}) };
    }
    case "interval": {
      const until = parseUntil(raw.until);
      const minutes = Math.round(Number(raw.minutes));
      if (!(minutes >= MIN_INTERVAL)) throw new ToolError(`间隔最少 ${MIN_INTERVAL} 分钟`);
      return { type: "interval", minutes, ...(until ? { until } : {}) };
    }
  }
  throw new ToolError(`未知的 schedule.type：${raw.type}（once / daily / monthly / interval）`);
}

function validTimeZone(tz?: string | null): string | null {
  if (!tz || typeof tz !== "string") return null;
  const s = tz.trim();
  if (!s) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: s }); return s; } catch { return null; }
}

function canonicalSchedule(s: ScheduleWithUntil | Schedule | undefined): ScheduleWithUntil | undefined {
  if (!s) return s;
  const until = untilOf(s);
  if (s.type === "daily") {
    const w = Array.isArray(s.weekdays) && s.weekdays.length
      ? [...new Set(s.weekdays.map(Number).filter((n) => n >= 1 && n <= 7))].sort()
      : null;
    return { type: "daily", time: s.time.trim(), weekdays: !w || w.length === 7 ? null : w, ...(until ? { until } : {}) };
  }
  if (s.type === "monthly") return { type: "monthly", day: s.day, time: s.time.trim(), ...(until ? { until } : {}) };
  if (s.type === "interval") return { type: "interval", minutes: s.minutes, ...(until ? { until } : {}) };
  return s;
}

/// 晚于 after 的下一次运行时间；没有下一次时返回 null
export function nextRun(s: ScheduleWithUntil, after: number, tz: string): number | null {
  let next: number | null = null;
  switch (s.type) {
    case "once":
      return s.at > after ? s.at : null;
    case "interval":
      next = after + Math.max(MIN_INTERVAL, s.minutes) * 60_000;
      break;
    case "daily": {
      const { h, min } = parseHM(s.time);
      const base = localParts(after, tz);
      for (let k = 0; k <= 8; k++) {
        const day = new Date(Date.UTC(base.y, base.m - 1, base.d + k));
        const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
        if (s.weekdays?.length && !s.weekdays.includes(weekday(y, m, d))) continue;
        const t = zonedTime(y, m, d, h, min, tz);
        if (t > after) { next = t; break; }
      }
      break;
    }
    case "monthly": {
      const { h, min } = parseHM(s.time);
      const base = localParts(after, tz);
      for (let k = 0; k <= 13; k++) {
        const first = new Date(Date.UTC(base.y, base.m - 1 + k, 1));
        const y = first.getUTCFullYear(), m = first.getUTCMonth() + 1;
        const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const t = zonedTime(y, m, Math.min(s.day, last), h, min, tz);
        if (t > after) { next = t; break; }
      }
      break;
    }
  }
  const until = untilOf(s);
  if (next !== null && until && localYmd(next, tz) > until) return null;
  return next;
}

const WEEK = ["", "一", "二", "三", "四", "五", "六", "日"];
export function describeSchedule(s: ScheduleWithUntil, tz: string): string {
  const until = untilOf(s);
  const suffix = until ? `（至 ${until}）` : "";
  switch (s.type) {
    case "once": {
      const p = localParts(s.at, tz);
      return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")} ${String(p.h).padStart(2, "0")}:${String(p.min).padStart(2, "0")} 一次`;
    }
    case "daily":
      return (s.weekdays?.length && s.weekdays.length < 7 ? `每周${s.weekdays.map((w) => WEEK[w]).join("、")} ${s.time}` : `每天 ${s.time}`) + suffix;
    case "monthly":
      return `每月 ${s.day} 日 ${s.time}` + suffix;
    case "interval":
      return (s.minutes % 60 === 0 ? `每 ${s.minutes / 60} 小时` : `每 ${s.minutes} 分钟`) + suffix;
  }
}

// MARK: 服务

export interface TaskHost {
  store: Store;
  timeZone(): string;
  emit(ev: Record<string, unknown>): void;
  /// 在任务对话里以用户身份发出 prompt；对话已有任务在跑时返回 false
  fire(task: ScheduledTask, trigger: "scheduled" | "manual"): boolean;
  /// 有任务的下次运行时间变了，重新安排 alarm
  reschedule(): void;
}

export interface TaskInput { base?: Partial<ScheduledTask>; title?: string; prompt?: string; schedule?: unknown; timeZone?: string | null; notify?: boolean; enabled?: boolean }

/// 一次性任务到点时对话正忙：每隔几分钟再试，最多试一天
const ONCE_RETRY_MS = 5 * 60_000;
const ONCE_RETRY_WINDOW = 24 * 3600_000;

export class TaskService {
  constructor(private h: TaskHost) {}

  private get store() { return this.h.store; }

  list(): ScheduledTask[] { return this.store.tasks(); }

  create(input: TaskInput): ScheduledTask {
    const tz = validTimeZone(input.timeZone) ?? this.h.timeZone();
    if (input.timeZone && !validTimeZone(input.timeZone)) throw new ToolError(`无效的时区：${input.timeZone}`);
    const title = (input.title ?? "").trim().slice(0, 60);
    const prompt = (input.prompt ?? "").trim();
    if (!title) throw new ToolError("缺少 title");
    if (!prompt) throw new ToolError("缺少 prompt");
    const schedule = normalizeSchedule(input.schedule, tz);
    const now = Date.now();
    const next = nextRun(schedule, now, tz);
    if (next === null) throw new ToolError("指定的时间已经过去");
    const convId = crypto.randomUUID().toUpperCase();
    const conv = this.store.createConversation(convId, `⏰ ${title}`);
    this.h.emit({ type: "conversation", conversation: conv });
    const t: ScheduledTask = {
      id: crypto.randomUUID().toUpperCase(), title, prompt, schedule, timeZone: tz,
      enabled: input.enabled ?? true, convId, notify: input.notify ?? true, createdAt: now,
      nextRunAt: input.enabled === false ? null : next, lastRunAt: null, lastStatus: null,
    };
    this.store.saveTask(t);
    this.changed();
    return t;
  }

  update(id: string, input: TaskInput): ScheduledTask {
    const t = this.store.task(id);
    if (!t) throw new ToolError("定时任务不存在");
    if (input.timeZone !== undefined && input.timeZone !== null && !validTimeZone(input.timeZone)) {
      throw new ToolError(`无效的时区：${input.timeZone}`);
    }
    const prevTz = validTimeZone(t.timeZone) ?? this.h.timeZone();
    const tz = validTimeZone(input.timeZone) ?? prevTz;
    // 先验证所有输入，再修改关联对话或广播事件。
    const schedule = input.schedule != null ? normalizeSchedule(input.schedule, tz) : t.schedule;
    const enabled = input.enabled == null ? t.enabled : !!input.enabled;
    const recompute = JSON.stringify(canonicalSchedule(schedule)) !== JSON.stringify(canonicalSchedule(t.schedule))
      || enabled !== t.enabled || tz !== prevTz;
    const next = recompute ? nextRun(schedule, Date.now(), tz) : t.nextRunAt;
    if (recompute && enabled && next === null) throw new ToolError("指定的时间已经过去");
    if (input.title != null && input.title.trim()) {
      t.title = input.title.trim().slice(0, 60);
      this.store.renameConversation(t.convId, `⏰ ${t.title}`);
      const conv = this.store.conversation(t.convId);
      if (conv) this.h.emit({ type: "conversation", conversation: conv });
    }
    if (input.prompt != null && input.prompt.trim()) t.prompt = input.prompt.trim();
    if (input.notify != null) t.notify = !!input.notify;
    t.schedule = schedule;
    t.timeZone = tz;
    t.enabled = enabled;
    t.nextRunAt = enabled ? next : null;
    this.store.saveTask(t);
    this.changed();
    return t;
  }

  /** 删除历史后给任务单独的新入口。不会因旧请求重放而再次更换对话。 */
  replaceConversation(taskId: string, oldId: string, pause: boolean) {
    const task = this.store.task(taskId);
    if (!task || task.convId !== oldId) return;
    const conv = this.store.createConversation(crypto.randomUUID().toUpperCase(), `⏰ ${task.title}`);
    task.convId = conv.id;
    if (pause) { task.enabled = false; task.nextRunAt = null; }
    this.store.saveTask(task);
    this.h.emit({ type: "conversation", conversation: conv });
    this.changed();
  }

  delete(id: string): boolean {
    if (!this.store.task(id)) return false;
    this.store.deleteTask(id);
    this.changed();
    return true;
  }

  /// 立即运行一次（不影响计划时间）
  runNow(id: string): { ok: true } | { error: string } {
    const t = this.store.task(id);
    if (!t) return { error: "定时任务不存在" };
    if (!this.h.fire(t, "manual")) return { error: "上一次还没有运行完" };
    t.lastRunAt = Date.now();
    t.lastStatus = null;
    this.store.saveTask(t);
    this.changed(false);
    return { ok: true };
  }

  /// alarm 里调用：触发所有到点的任务
  fireDue(now = Date.now()): number {
    const fallbackTz = this.h.timeZone();
    let n = 0;
    const due = this.store.dueTasks(now);
    for (const t of due) {
      // 服务恢复时，最后一次应触发的时间可能已经跨过本地截止日。
      const until = untilOf(t.schedule);
      if (until && localYmd(now, validTimeZone(t.timeZone) ?? fallbackTz) > until) {
        t.nextRunAt = null;
        t.enabled = false;
        this.store.saveTask(t);
        continue;
      }
      const fired = this.h.fire(t, "scheduled");
      t.lastRunAt = now;
      t.lastStatus = fired ? null : "skipped";
      // 下一次从现在算起（服务停过一段时间时不补跑错过的多次）
      t.nextRunAt = nextRun(t.schedule, now, validTimeZone(t.timeZone) ?? fallbackTz);
      if (t.schedule.type === "once") {
        // 对话里还有任务没结束：过几分钟再试，一天之内都没轮到才放弃。直接关掉的话这次提醒就丢了
        if (!fired && now - t.schedule.at < ONCE_RETRY_WINDOW) t.nextRunAt = now + ONCE_RETRY_MS;
        else { t.enabled = false; t.nextRunAt = null; }
      } else if (t.nextRunAt === null) {
        t.enabled = false;
      }
      this.store.saveTask(t);
      if (fired) n++;
    }
    if (due.length) this.changed(false);
    return n;
  }

  /// 任务对话里的一次运行结束
  finished(convId: string, status: string): ScheduledTask | null {
    const t = this.store.tasks().find((x) => x.convId === convId);
    if (!t) return null;
    t.lastStatus = status === "ok" ? "ok" : status === "cancelled" ? "cancelled" : "error";
    this.store.saveTask(t);
    this.changed(false);
    return t;
  }

  /// 设备时区变化时保留已有任务的原执行时区，不静默推迟或提前原定计划。
  recomputeAll(previousTz?: string) {
    const tz = this.h.timeZone();
    const prev = validTimeZone(previousTz);
    const now = Date.now();
    let changed = false;
    for (const t of this.store.tasks()) {
      if (t.timeZone) continue;
      if (prev) {
        // 旧版未保存 timeZone 的任务：锁定到变更前的账号时区，避免跨时区登录后静默顺延。
        t.timeZone = prev;
        this.store.saveTask(t);
        continue;
      }
      if (!t.enabled || t.schedule.type === "once") continue;
      if (t.schedule.type === "interval") {
        const until = untilOf(t.schedule);
        if (until && t.nextRunAt != null && localYmd(t.nextRunAt, tz) > until) {
          t.nextRunAt = null;
          t.enabled = false;
          this.store.saveTask(t);
          changed = true;
        }
        continue;
      }
      t.nextRunAt = nextRun(t.schedule, now, tz);
      if (t.nextRunAt === null) t.enabled = false;
      this.store.saveTask(t);
      changed = true;
    }
    if (changed) this.h.reschedule();
  }

  private changed(reschedule = true) {
    this.h.emit({ type: "tasks_changed" });
    if (reschedule) this.h.reschedule();
  }

  // MARK: HTTP：/tasks…

  async handleHTTP(req: Request, seg: string[]): Promise<Response> {
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json; charset=utf-8" } });
    const fail = (error: string, status = 400) => json({ error }, status);
    const readObject = async <T extends object>(): Promise<T> => {
      const raw = await req.text();
      if (!raw.trim()) throw new ToolError("请求体不能为空");
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new ToolError("请求体不是合法的 JSON"); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ToolError("请求体应为 JSON 对象");
      return parsed as T;
    };
    const m = req.method;
    try {
      if (seg.length === 1) {
        if (m === "GET") return json(this.list());
        if (m === "POST") return json(this.create(await readObject<TaskInput>()));
      }
      const id = (seg[1] ?? "").toUpperCase();
      if (seg.length === 2) {
        if (m === "GET") { const t = this.store.task(id); return t ? json(t) : fail("定时任务不存在", 404); }
        if (m === "PATCH") {
          const input = await readObject<TaskInput>();
          const current = this.store.task(id);
          // 部署前已打开的编辑器即使只改一个字段也会回传整张表单。
          if (current && !input.base && input.title != null && input.prompt != null && input.schedule != null)
            return fail("请刷新页面或升级客户端，核对最新任务后再保存。", 409);
          const sameField = (k: "title" | "prompt" | "enabled" | "notify" | "schedule" | "timeZone") => {
            if (k === "schedule") return JSON.stringify(canonicalSchedule(input.base!.schedule)) === JSON.stringify(canonicalSchedule(current!.schedule));
            return JSON.stringify(input.base![k]) === JSON.stringify(current![k]);
          };
          if (current && input.base && (["title", "prompt", "enabled", "notify", "schedule", "timeZone"] as const).some(k =>
            k in input && !sameField(k))) {
            return fail("任务已变化，请核对最新内容后再保存。", 409);
          }
          return json(this.update(id, input));
        }
        const revision = new URL(req.url).searchParams.get("revision");
        if (m === "DELETE") {
          const current = this.store.task(id);
          if (!current) return fail("定时任务不存在", 404);
          if (revision !== String(current.revision ?? 0))
            return json({ code: "task_changed", error: "未删除任务。请刷新页面或升级客户端，核对最新内容后重新确认删除。" }, 409);
          this.delete(id);
          return json({ ok: true });
        }
      }
      if (seg.length === 3 && seg[2] === "run" && m === "POST") {
        const r = this.runNow(id);
        return "error" in r ? fail(r.error, r.error.includes("不存在") ? 404 : 409) : json(r);
      }
      return fail("接口不存在", 404);
    } catch (e) {
      if (e instanceof ToolError) return fail(e.message, e.message.includes("不存在") ? 404 : 400);
      throw e;
    }
  }

  // MARK: 给模型用的工具

  tools(): AgentToolDef[] {
    const tz = () => this.h.timeZone();
    const scheduleSchema = {
      type: "object",
      description: "运行时间。once：{type:'once', at:'YYYY-MM-DD HH:MM'}（用户本地时间）；daily：{type:'daily', time:'HH:MM', weekdays:[1..7]（可选，1=周一）, until:'YYYY-MM-DD'（可选，截止日期，含当天）}；monthly：{type:'monthly', day:1-31, time:'HH:MM', until:'YYYY-MM-DD'（可选）}；interval：{type:'interval', minutes:≥30, until:'YYYY-MM-DD'（可选）}",
      properties: {
        type: { type: "string", enum: ["once", "daily", "monthly", "interval"] },
        at: { type: "string", description: "once：本地时间 YYYY-MM-DD HH:MM" },
        time: { type: "string", description: "daily / monthly：HH:MM" },
        weekdays: { type: "array", items: { type: "integer" }, description: "daily：只在这些星期运行，1=周一 … 7=周日" },
        day: { type: "integer", description: "monthly：几号" },
        minutes: { type: "integer", description: "interval：间隔分钟数" },
        until: { type: "string", description: "daily / monthly / interval 可选：截止日期 YYYY-MM-DD（含当天），超过后自动停用" },
      },
      required: ["type"],
    };
    const show = (t: ScheduledTask) => {
      const next = t.nextRunAt ? describeSchedule({ type: "once", at: t.nextRunAt }, tz()).replace(" 一次", "") : "无";
      return `- [${t.id.slice(0, 8)}] ${t.title}｜${describeSchedule(t.schedule, tz())}｜${t.enabled ? "启用" : "停用"}｜下次 ${next}${t.lastStatus ? `｜上次 ${t.lastStatus}` : ""}\n  内容：${t.prompt.slice(0, 200)}`;
    };
    const find = (raw: string) => {
      const key = raw.trim().toUpperCase();
      const all = this.store.tasks();
      const hits = all.filter((t) => t.id === key || t.id.startsWith(key));
      if (hits.length !== 1) throw new ToolError(hits.length ? "id 有歧义，请给出更完整的 id" : `没有找到定时任务 ${raw}`);
      return hits[0];
    };
    return [
      {
        name: "schedule_task",
        description: "创建定时任务：到时间后助理会自动执行 prompt 描述的工作（例如查新闻、汇总日程、检查网页变化），结果发到专门的对话里并推送通知。用户说「每天早上 8 点…」「明天下午 3 点提醒我…」「每两小时检查…」时使用。prompt 要写成到时候发给助理的完整指令，包含必要的背景。",
        schema: {
          type: "object",
          properties: {
            title: { type: "string", description: "简短标题，例如「早间新闻」" },
            prompt: { type: "string", description: "到时间后发给助理的完整指令" },
            schedule: scheduleSchema,
            notify: { type: "boolean", description: "完成后是否推送通知，默认 true" },
          },
          required: ["title", "prompt", "schedule"],
        },
        where: "server",
        sideEffect: true,
        run: async (args) => {
          const t = this.create({ title: argString(args, "title"), prompt: argString(args, "prompt"), schedule: args.schedule, notify: argBool(args, "notify") ?? true });
          return { text: `已创建定时任务：\n${show(t)}` };
        },
      },
      {
        name: "list_scheduled_tasks",
        description: "列出用户的全部定时任务。",
        schema: { type: "object", properties: {} },
        where: "server",
        run: async () => {
          const all = this.list();
          return { text: all.length ? all.map(show).join("\n") : "还没有定时任务。" };
        },
      },
      {
        name: "update_scheduled_task",
        description: "修改定时任务：标题、指令、时间、是否启用、是否推送。只传要改的字段。",
        schema: {
          type: "object",
          properties: {
            id: { type: "string", description: "任务 id（list_scheduled_tasks 里方括号中的前几位即可）" },
            title: { type: "string" }, prompt: { type: "string" }, schedule: scheduleSchema,
            enabled: { type: "boolean" }, notify: { type: "boolean" },
          },
          required: ["id"],
        },
        where: "server",
        sideEffect: true,
        run: async (args) => {
          const t = find(argString(args, "id") ?? "");
          const u = this.update(t.id, {
            title: typeof args.title === "string" ? args.title : undefined,
            prompt: typeof args.prompt === "string" ? args.prompt : undefined,
            schedule: args.schedule ?? undefined,
            enabled: argBool(args, "enabled"), notify: argBool(args, "notify"),
          });
          return { text: `已更新：\n${show(u)}` };
        },
      },
      {
        name: "delete_scheduled_task",
        description: "删除定时任务（任务的对话保留）。",
        schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        where: "server",
        sideEffect: true,
        run: async (args) => {
          const t = find(argString(args, "id") ?? "");
          this.delete(t.id);
          return { text: `已删除定时任务「${t.title}」。` };
        },
      },
    ];
  }
}
