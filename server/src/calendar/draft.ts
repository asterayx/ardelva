// 新建日程时「让助理填写」：用户用一句话描述（「下周二下午三点和张三评审方案，一小时，3 楼」），
// 模型参考现在的时间、忙闲和工作时间填出表单的各个字段；客户端预填到新建界面，用户检查后自己保存（这里不写日历）。
import { localParts, parseLocalDateTime } from "../tasks";
import { type CalPrefs, type Interval, freeBusy } from "./slots";

export interface EventDraft {
  title: string;
  allDay: boolean;
  /// 定时事件：毫秒
  start?: number;
  end?: number;
  /// 全天事件：开始日期和结束日期（结束日期不含，和 EventInput 一样）
  startDate?: string;
  endDate?: string;
  location: string;
  description: string;
  /// 参与者（名字或邮箱，原样）
  attendees: string[];
  /// 给用户的一句说明（例如「你下周二下午三点有会，改到了四点」），没有就空
  note: string;
}

export class DraftError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const WEEK = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const pad = (n: number) => String(n).padStart(2, "0");

export const DRAFT_SYSTEM = `你帮用户把一句话描述的日程填成新建日程表单。只输出一个 JSON 对象，不要别的文字：
{"title": "标题", "allDay": false, "date": "YYYY-MM-DD", "start": "HH:MM", "end": "HH:MM", "endDate": "YYYY-MM-DD", "location": "", "description": "", "attendees": [], "note": ""}
规则：
- 时间按用户所在时区理解，「明天」「下周二」「月底」都按给出的「现在」推算；只说了开始没说时长的，会议默认 1 小时，吃饭 1 小时，电话 30 分钟。
- 全天的事（出差、休假、生日、「一整天」）allDay 为 true，用 date 和 endDate（包含这一天），start/end 省略。
- 用户让你找时间（「找个空」「下周哪天有空」「别和别的会冲突」），从给出的工作时间空闲里挑最早合适的一段；没说要找时间就照用户说的填，即使和已有日程冲突，冲突时在 note 里提一句。
- title 简短；title、description、note 都用用户描述的语言；不要把时间、地点写进标题；地点放 location；参与者的名字或邮箱放 attendees；其余补充信息（议程、链接、要带的东西）放 description。
- 没提到的字段给空字符串或空数组，不要编造。`;

/// 发给模型的内容：现在、时区、工作时间、接下来两周的忙闲，以及用户的描述
export function draftUserMessage(text: string, now: number, tz: string, prefs: CalPrefs, busy: Interval[]): string {
  const p = localParts(now, tz);
  const wd = ((new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay() + 6) % 7) + 1;
  const hhmm = (ms: number) => { const x = localParts(ms, tz); return `${pad(x.h)}:${pad(x.min)}`; };
  const from = now - (p.h * 60 + p.min) * 60_000;
  const days = freeBusy(busy, from, from + 15 * 86400_000, prefs, tz).map((d) =>
    `${d.date} ${WEEK[d.weekday]}：忙 ${d.busy.map((b) => `${hhmm(b.start)}–${hhmm(b.end)}`).join("、") || "无"}；工作时间空闲 ${d.free.map((b) => `${hhmm(b.start)}–${hhmm(b.end)}`).join("、") || (prefs.workDays.includes(d.weekday) ? "无" : "（非工作日）")}`);
  return [
    `现在：${p.y}-${pad(p.m)}-${pad(p.d)} ${WEEK[wd]} ${pad(p.h)}:${pad(p.min)}（时区 ${tz}）`,
    `工作时间 ${prefs.workStart}–${prefs.workEnd}${prefs.lunchStart ? `，午休 ${prefs.lunchStart}–${prefs.lunchEnd}` : ""}，会议前后留 ${prefs.buffer} 分钟。`,
    `接下来两周的忙闲：\n${days.join("\n")}`,
    `<描述>\n${text.trim()}\n</描述>`,
  ].join("\n\n");
}

/// 今天页 / 「新建待办或日程」：先让模型判断是待办还是日程；日程顺便把表单填好，待办只要截止日期
export const QUICK_SYSTEM = `${DRAFT_SYSTEM}

先判断这句话是「待办」还是「日程」，在 JSON 里加 "kind"：
- "event"（日程）：在某个时间发生、要占用一段时间的事，例如开会、评审、电话会、约饭、面试、上课、看病、航班，通常有具体钟点或和别人约好。
- "task"（待办）：要去完成的一件事，例如发邮件、交报价、写方案、买东西、提醒某人；可能有截止日期但不占具体时段。「最晚」「之前」「前」「截止」后面的时间是待办的截止日期，不是日程。
- kind 是 "task" 时只输出 {"kind": "task", "due": "YYYY-MM-DD"}，due 是截止日期，没有就给空字符串；kind 是 "event" 时按上面的表单字段填。`;

export type QuickResult = { kind: "task"; due: string | null } | { kind: "event"; draft: EventDraft };

/// 模型的输出 → 待办（截止日期）或日程表单
export function parseQuick(out: string, tz: string): QuickResult {
  const m = /\{[\s\S]*\}/.exec(out);
  let j: Record<string, unknown> = {};
  try { j = JSON.parse(m ? m[0] : out); } catch { /* 下面按日程解析，给出同样的错误 */ }
  if (j.kind === "task") {
    const due = str(j.due);
    return { kind: "task", due: /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : null };
  }
  return { kind: "event", draft: parseDraft(out, tz) };
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/// 模型的输出 → 表单字段
export function parseDraft(out: string, tz: string): EventDraft {
  const m = /\{[\s\S]*\}/.exec(out);
  let j: Record<string, unknown>;
  try { j = JSON.parse(m ? m[0] : out); } catch { throw new DraftError("助理没有给出能用的结果，请换个说法再试", 502); }
  const title = str(j.title);
  const date = str(j.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new DraftError("没能从描述里确定日期，请说清楚是哪天", 422);
  const base = {
    title, location: str(j.location), description: str(j.description), note: str(j.note),
    attendees: Array.isArray(j.attendees) ? j.attendees.map(str).filter(Boolean).slice(0, 50) : [],
  };
  if (j.allDay === true) {
    const last = /^\d{4}-\d{2}-\d{2}$/.test(str(j.endDate)) && str(j.endDate) >= date ? str(j.endDate) : date;
    const [y, mo, d] = last.split("-").map(Number);
    const next = new Date(Date.UTC(y, mo - 1, d + 1));
    return { ...base, allDay: true, startDate: date, endDate: `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}` };
  }
  const hm = (v: unknown) => (/^\d{1,2}:\d{2}$/.test(str(v)) ? str(v) : null);
  const s = hm(j.start);
  if (!s) throw new DraftError("没能从描述里确定开始时间，请说清楚几点", 422);
  const start = parseLocalDateTime(`${date} ${s}`, tz);
  const e = hm(j.end);
  let end = e ? parseLocalDateTime(`${date} ${e}`, tz) : start + 3600_000;
  if (end <= start) end += 86400_000;
  return { ...base, allDay: false, start, end };
}
