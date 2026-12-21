import type {PlanFields} from "../../src/calendar/personal";
// 日历接口（/api/calendar/*）：服务器同步的 iCloud、飞书、Google 等日历
import { canCreate, type CreationAccess } from "../../src/calendar/access";
import { auth, api } from "./api";
import { lang, locale, t } from "./i18n";

export interface CalAccount {
  id: string;
  kind: "caldav" | "google" | "ics" | "internal";
  preset: string;
  name: string;
  url: string | null;
  username: string | null;
  emails: string[];
  error: string | null;
  syncedAt: number | null;
}

export interface CalCalendar {
  id: string;
  account: string;
  remoteId: string;
  name: string;
  color: string | null;
  writable: boolean;
  creation?: CreationAccess | null;
  enabled: boolean;
  busy: boolean;
  primary: boolean;
}

export const eventTarget = (c: CalCalendar) => c.enabled && canCreate(c);

export interface CalEvent extends PlanFields {
  noteId?:string;
  meetingKey?:string;
  /// Ardelva 日程的 UID；系统日历（App 里）的日程是它在日历里的外部标识
  uid?:string;
  id: string;
  calendar: string;
  start: number;
  end: number;
  allDay: boolean;
  startDate: string | null;
  endDate: string | null;
  title: string;
  location: string;
  description: string;
  status: string;
  transparent: boolean;
  organizer: string | null;
  isOrganizer: boolean;
  selfStatus: string | null;
  attendees: { email: string; name: string | null; status: string }[];
  recurring: boolean;
  agent: boolean;
  url: string | null;
}

export interface CalPrefs {
  workDays: number[];
  workStart: string;
  workEnd: string;
  lunchStart: string;
  lunchEnd: string;
  buffer: number;
  agentCalendar: string | null;
  agentWrite: boolean;
  homeZone?:string;
  secondaryZone?:string;
  planAlerts?:boolean;
}

export interface CalLog { id: number; ts: number; who: string; action: string; calendar: string | null; title: string; detail: string }

export interface CalSetup {
  missed?:number[];
  timeZone?:string;
  accounts: CalAccount[];
  calendars: CalCalendar[];
  prefs: CalPrefs;
  agentCalendar: string | null;
  google: boolean;
  /// 服务器推送能送到至少一台登记过的设备
  push?: boolean;
  logs: CalLog[];
  /// 连着系统日历（CalDAV）的设备；有设备时日程提醒由系统日历发
  devices?: CalDevice[];
}

export interface CalDevice { id: string; name: string; created: number; used: number | null }

export function calendarBlockReason(s: CalSetup) {
  if (!s.accounts.length) return t("还没有连接日历。");
  const enabled = s.calendars.filter(c => c.enabled);
  const onlyFeishu = enabled.length > 0 && enabled.every(c =>
    c.creation === "read" && s.accounts.some(a => a.id === c.account && a.preset === "feishu"));
  if (s.calendars.some(c => !c.enabled && canCreate(c)))
    return (onlyFeishu ? t("飞书已连接，当前启用的日历没有新建日程的权限。") : "") +
      t("可新建日程的日历未启用。请在日历设置中勾选「显示」。");
  const failed = s.accounts.find(a => a.error);
  if (failed) return t("「{name}」同步失败，请在日历设置中检查连接。", {name:failed.name});
  if (!s.calendars.length) return t("账户已连接，尚未同步到日历。");
  if (!s.calendars.some(c => c.enabled)) return t("当前没有启用的日历。请在日历设置中勾选「显示」。");
  if (s.calendars.some(c => c.enabled && c.creation === "unknown")) return t("日历服务没有返回新建权限，请刷新后重试。");
  if (s.calendars.filter(c => c.enabled).every(c => s.accounts.some(a => a.id === c.account && a.preset === "feishu")))
    return t("飞书已连接，当前启用的日历没有新建日程的权限。");
  return t("已连接的日历不允许新建日程，请选择可写日历。");
}

export interface EventInput extends PlanFields {
  title?: string;
  start?: number;
  end?: number;
  allDay?: boolean;
  startDate?: string;
  endDate?: string;
  location?: string;
  description?: string;
}

export type Scope = "single" | "series";

/// 助理按一句话描述填好的新建日程（时间是毫秒；全天时 endDate 不含）
export interface EventDraft {
  tzid?:string;
  title: string; allDay: boolean;
  start?: number; end?: number; startDate?: string; endDate?: string;
  location: string; description: string; attendees: string[]; note: string;
}

export type PlannedTask = {text: string; due: string | null};
type InspirationResult = ({kind:"task"} & PlannedTask) | {kind:"event"; draft:EventDraft}
  | {kind:"batch"; tasks:PlannedTask[]; events:EventDraft[]};

let nativeCalendar=false;
export function enableNativeCalendarLibrary(){nativeCalendar=true}
const replica=()=>nativeCalendar||auth.localLibrary||auth.syncedLibrary;
const internal:CalCalendar={id:"internal",account:"internal",remoteId:"internal",name:"Ardelva",color:null,writable:true,enabled:true,busy:true,primary:false};
function deviceCalendar(){
  if(auth.localLibrary)try{
    const {busy,enabled}=JSON.parse(localStorage.getItem("ardelva.internal."+auth.userId)||"{}");
    return {...internal,busy:busy!==false,enabled:enabled!==false};
  }catch{}
  return internal;
}
function withInternal(s:CalSetup){
  if(!s.calendars.some(c=>c.id==="internal")){
    s.calendars.push(deviceCalendar());
    s.accounts.push({id:"internal",kind:"internal",preset:"internal",name:"Ardelva",url:null,username:null,emails:[],error:null,syncedAt:null});
    if(!s.agentCalendar&&!s.prefs.agentCalendar&&!s.calendars.some(c=>c.id!=="internal"&&eventTarget(c)))s.agentCalendar="internal";
  }
  return s;
}
async function setup(){
  try{
    const result=await api<CalSetup>("GET","/calendar/accounts");
    return nativeCalendar||auth.localLibrary?withInternal(result):result;
  }catch(e){
    if(!replica()||auth.changed())throw e;
    return withInternal({accounts:[],calendars:[],logs:[],agentCalendar:null,google:false,prefs:{workDays:[1,2,3,4,5],workStart:"09:00",workEnd:"18:00",lunchStart:"",lunchEnd:"",buffer:0,agentWrite:false,agentCalendar:null}});
  }
}
export type CalendarProblem={id:string;path:string;reason:string};
type CalendarResult={incomplete?:boolean;problems?:CalendarProblem[];events:CalEvent[];calendars:CalCalendar[];syncedAt:number|null};
async function events(from:number,to:number,tz=Intl.DateTimeFormat().resolvedOptions().timeZone){
  const owner = auth.userId, library = auth.localLibraryId;
  const query=`?from=${from}&to=${to}&tz=${encodeURIComponent(tz)}`;
  const assertCurrent = () => {
    if (auth.changed() || owner !== auth.userId || library !== auth.localLibraryId) throw Error(t("登录身份已更新"));
  };
  if (!replica()) {
    const result = await api<CalendarResult>("GET", "/calendar/events" + query);
    assertCurrent();
    return result;
  }
  const [system,local,remote]=await Promise.all([nativeCalendar?api<CalEvent[]>("GET","/notes/_system-events"+query).catch(()=>[]):[],api<Pick<CalendarResult,"events"|"problems"|"incomplete">>("GET","/notes/_events"+query),api<CalendarResult>("GET","/calendar/events"+query+"&external=1").catch(()=>null)]);
  assertCurrent();
  const calendars=remote?.calendars??[];
  if(!calendars.some(c=>c.id==="internal"))calendars.push(deviceCalendar());
  if(system.length)calendars.push({...internal,id:"eventkit",account:"eventkit",remoteId:"eventkit",name:"Apple Calendar",writable:false,color:"#7286c5"});
  const enabled=calendars.find(c=>c.id==="internal")!.enabled;
  // 系统日历通过 CalDAV 连着 Ardelva：系统日历里的同一个日程只显示 Ardelva 这一份
  const mirrored=new Set(local.events.map(e=>e.uid).filter(Boolean));
  return {incomplete:enabled && !!local.incomplete,problems:local.problems,events:[...system.filter(e=>!e.uid||!mirrored.has(e.uid)),...(remote?.events??[]).filter(e=>e.calendar!=="internal"),...(enabled?local.events:[])].sort((a,b)=>a.start-b.start),calendars,syncedAt:remote?.syncedAt??null,offline:!remote};
}
const route=(local:boolean)=>local&&replica()?"/notes/_events":"/calendar/events";
export const CalAPI = {
  setup,
  addCalDAV: (b: { preset: string; url?: string; username: string; password: string; name?: string; email?: string }) => api<{ account: CalAccount }>("POST", "/calendar/accounts", b),
  removeAccount: (id: string) => api("DELETE", `/calendar/accounts?id=${encodeURIComponent(id)}`),
  addDevice: (name: string) => api<{ device: CalDevice; password: string; url: string; devices: CalDevice[] }>("POST", "/calendar/devices", { name }),
  removeDevice: (id: string) => api<{ devices: CalDevice[] }>("DELETE", `/calendar/devices?id=${encodeURIComponent(id)}`),
  /// 连 Google 日历：返回授权地址；mail 顺便连同一个账号的 Gmail
  googleStart: (mail: boolean, hint?: string) => api<{ url: string }>("POST", "/calendar/google", { mail, hint }),
  setCalendar: async(id:string,patch:{enabled?:boolean;busy?:boolean})=>{
    if(auth.localLibrary&&id==="internal"){
      localStorage.setItem("ardelva.internal."+auth.userId,JSON.stringify({...deviceCalendar(),...patch}));
      return {calendars:(await setup()).calendars};
    }
    return api<{calendars:CalCalendar[]}>("PATCH","/calendar/calendars",{id,...patch});
  },
  setPrefs: (p: Partial<CalPrefs>) => api<{ prefs: CalPrefs; agentCalendar: string | null }>("PUT", "/calendar/prefs", p),
  sync: () => api<{ accounts: CalAccount[] }>("POST", "/calendar/sync"),
  events,
  create: (calendar:string,e:EventInput)=>api<{event:CalEvent|null}>("POST",route(calendar==="internal"),{calendar,...e}),
  update: (id:string,e:EventInput,scope:Scope,notify:boolean)=>api<{id?:string}>("PATCH",route(id.startsWith("internal:")),{id,...e,scope,notify}),
  remove: (id:string,scope:Scope,notify:boolean)=>api("DELETE",route(id.startsWith("internal:"))+`?id=${encodeURIComponent(id)}&scope=${scope}&notify=${notify?1:0}`),
  inspiration: (text: string) => api<InspirationResult>("POST", "/calendar/draft", { text, classify: true, inspiration: true }),
  rsvp: (id: string, status: "ACCEPTED" | "DECLINED" | "TENTATIVE") => api("POST", "/calendar/rsvp", { id, status }),
};

// MARK: 日期工具（网页按浏览器的本地时间显示）

export const DAY = 86400_000;
export const startOfDay = (t: number | Date) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const addDays = (t: number, n: number) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
/// 周一
export const startOfWeek = (t: number) => { const d = new Date(startOfDay(t)); const wd = (d.getDay() + 6) % 7; return addDays(d.getTime(), -wd); };
const p2 = (n: number) => String(n).padStart(2, "0");
export const ymd = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
export const hm = (t: number) => { const d = new Date(t); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
export const fromYmd = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d).getTime(); };
export const at = (date: string, time: string) => { const [h, m] = time.split(":").map(Number); const d = new Date(fromYmd(date)); d.setHours(h, m, 0, 0); return d.getTime(); };
/// 周几（按界面语言：周日…周六 / Sun…Sat），下标是 Date.getDay()
const wdFmt = new Intl.DateTimeFormat(locale, { weekday: "short" });
export const WEEKDAY = Array.from({ length: 7 }, (_, i) => wdFmt.format(new Date(2026, 0, 4 + i)));
export const statusName = (s: string | null) => (s === "ACCEPTED" ? t("已接受") : s === "DECLINED" ? t("已拒绝") : s === "TENTATIVE" ? t("待定") : t("未回复"));

// MARK: 显示用的日期、时间（按界面语言；hm / ymd 是数据格式，不要用来显示）

/// 12月10日周四 / Thu, Dec 10
export const fmtDay = (ts: number) => new Date(ts).toLocaleDateString(locale, { month: "short", day: "numeric", weekday: "short" });
/// 2026年12月 / December 2026
export const fmtMonth = (ts: number) => new Date(ts).toLocaleDateString(locale, { year: "numeric", month: "long" });
/// 12月 / Dec
export const fmtMonthShort = (ts: number) => new Date(ts).toLocaleDateString(locale, { month: "short" });
/// 09:00 / 9:00 AM
export const fmtTime = (ts: number) => (lang === "zh" ? hm(ts) : new Date(ts).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }));
/// 时间轴上的整点：9:00 / 9 AM
export const fmtHour = (h: number) => (lang === "zh" ? `${h}:00` : new Date(2026, 0, 1, h).toLocaleTimeString(locale, { hour: "numeric" }));

/// 同一天里重叠的事件分列：返回每个事件的列号和这一组的列数
export function layoutDay<T extends { start: number; end: number }>(list: T[]): { item: T; col: number; cols: number }[] {
  const sorted = [...list].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: { item: T; col: number; cols: number }[] = [];
  let group: { item: T; col: number; cols: number }[] = [];
  let groupEnd = -Infinity;
  const flush = () => { const n = Math.max(0, ...group.map((g) => g.col + 1)); for (const g of group) g.cols = n; out.push(...group); group = []; };
  for (const item of sorted) {
    // 最短按 20 分钟算，免得很短的事件挤在一起
    const end = Math.max(item.end, item.start + 20 * 60_000);
    if (item.start >= groupEnd) { flush(); groupEnd = -Infinity; }
    const used = new Set(group.filter((g) => Math.max(g.item.end, g.item.start + 20 * 60_000) > item.start).map((g) => g.col));
    let col = 0;
    while (used.has(col)) col++;
    group.push({ item, col, cols: 1 });
    groupEnd = Math.max(groupEnd, end);
  }
  flush();
  return out;
}
