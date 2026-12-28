// 工具调用在聊天里的显示方式（与 iOS ToolPresentation 一致），以及网页上能执行的手机端工具
import type { LucideIcon } from "lucide-react";
import {
  Search, Globe, Clock, MapPin, Calendar, Bell, ListChecks, ClipboardCopy, FileText, ArrowUpDown, Brain,
  Code2, AlarmClock, Puzzle, Table2, HelpCircle,
} from "lucide-react";
import { locale, t } from "./i18n";

const titles: Record<string, string> = {
  search_web: "搜索", fetch_webpage: "阅读网页", get_current_datetime: "查看时间", get_current_location: "获取位置",
  calendar_create_event: "添加日程", calendar_list_events: "查看日程", reminders_create: "添加提醒事项",
  reminders_list: "查看提醒事项", reminders_complete: "完成提醒事项", schedule_notification: "设置通知",
  clipboard_read: "读取剪贴板", clipboard_write: "写入剪贴板", open_url: "打开链接", create_file: "生成文件", read_attachment: "读取附件",
  http_request: "发送请求", search_places: "搜索地点", geocode: "查找地址", travel_time: "估算路程",
  memory_search: "查找记忆", company_search: "查找企业资料", memory_save: "记住", memory_update: "更新记忆", memory_delete: "删除记忆",
  run_python: "运行代码", render_pages: "生成文件", schedule_task: "创建定时任务", list_scheduled_tasks: "查看定时任务",
  update_scheduled_task: "修改定时任务", delete_scheduled_task: "删除定时任务",
  folder_note_list: "查看文件夹", folder_note_read: "读取笔记", folder_note_edit: "修改笔记", folder_note_move: "移动", folder_note_delete: "删除",
  folder_note_create: "新建笔记", folder_note_append: "追加到已有笔记",
  note_create: "新建笔记", note_append: "追加到已有笔记", note_read: "读取笔记", note_edit: "修改笔记", note_move: "重命名或移动", note_delete: "删除笔记",
  table_list: "查看表格", table_query: "查询表格", table_create: "新建表格", table_alter: "修改表格结构", table_insert: "写入表格",
  table_update: "修改表格", table_delete_rows: "删除表格行", table_export: "导出表格", table_import: "导入表格", table_chart: "生成图表",
  calendar_agenda: "查看日程", calendar_free_busy: "查看忙闲", calendar_find_slots: "查找空档",
  calendar_add_event: "添加日程", calendar_update_event: "编辑日程", calendar_delete_event: "删除日程",
  note_search: "搜索笔记", note_list: "查看文件夹", note_pages: "查看页面", note_jot: "记到随手记",
  note_daily_append: "写入今日手帐", note_tasks: "查看待办", note_task_update: "更新待办",
  mail_search: "搜索邮件", mail_read: "读取邮件", mail_campaign_stats: "查看邮件活动数据", mail_campaign_recipients: "查看收件人追踪明细",
  apollo_people_search: "搜索潜在客户", apollo_enrich_person: "补全客户资料", apollo_enrich_people: "批量补全客户资料", skill_load: "加载技能",
  explore: "深入探索资料", ask_user_question: "向你确认",
  search_company_knowledge: "查找企业资料", check_owner_freebusy: "查看忙闲", submit_owner_inbox_item: "提交待办确认",
};

export function toolTitle(name: string): string {
  if (titles[name]) return t(titles[name]);
  if (name.startsWith("mcp_") || name.includes("__")) return name.replaceAll("__", " · ");
  return name;
}

export function toolIcon(name: string): LucideIcon {
  if (name === "search_web" || name === "company_search" || name === "search_company_knowledge" || name === "explore") return Search;
  if (name === "ask_user_question") return HelpCircle;
  if (name === "fetch_webpage" || name === "open_url") return Globe;
  if (name === "get_current_datetime") return Clock;
  if (["get_current_location", "search_places", "geocode", "travel_time"].includes(name)) return MapPin;
  if (name.startsWith("calendar_") || name === "check_owner_freebusy") return Calendar;
  if (name === "schedule_notification") return Bell;
  if (name.startsWith("reminders_") || name === "submit_owner_inbox_item") return ListChecks;
  if (name.startsWith("clipboard_")) return ClipboardCopy;
  if (name === "create_file" || name === "read_attachment") return FileText;
  if (name === "http_request") return ArrowUpDown;
  if (name.startsWith("memory_")) return Brain;
  if (name === "run_python") return Code2;
  if (name.includes("scheduled_task") || name === "schedule_task") return AlarmClock;
  if (name.startsWith("table_")) return Table2;
  return Puzzle;
}

/// 参数里最能说明这次调用的一项（搜索词、网址、标题……），截短
export function toolSubject(args: string): string | null {
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(args); } catch { return null; }
  if (!obj || typeof obj !== "object") return null;
  for (const key of ["query", "q", "question", "url", "title", "filename", "name", "table", "path", "content", "prompt", "text", "address", "destination", "code"]) {
    const v = obj[key];
    if (typeof v !== "string") continue;
    const one = v.replace(/\s+/g, " ").trim();
    if (!one) continue;
    if (key === "url") { try { return new URL(one).host || one; } catch { /* 不是网址 */ } }
    return one.length > 42 ? one.slice(0, 42) + "…" : one;
  }
  return null;
}

/// 网页上也能执行的手机端工具（需要用户点「在此设备执行」）
export const webExecutable = new Set(["clipboard_write", "clipboard_read", "open_url", "get_current_location"]);

export async function runWebTool(name: string, args: string): Promise<string> {
  const a = JSON.parse(args || "{}") as Record<string, unknown>;
  switch (name) {
    case "clipboard_write": {
      const txt = String(a.text ?? "");
      await navigator.clipboard.writeText(txt);
      return t("已复制 {n} 个字符。", { n: [...txt].length });
    }
    case "clipboard_read": {
      const txt = await navigator.clipboard.readText();
      return txt ? (txt.length > 20000 ? txt.slice(0, 20000) + "\n" + t("…（已截断）") : txt) : t("剪贴板为空。");
    }
    case "open_url": {
      const u = new URL(String(a.url ?? ""));
      if (!["http:", "https:", "mailto:", "tel:", "sms:"].includes(u.protocol)) throw new Error(t("不支持在网页上打开 {protocol} 链接", { protocol: u.protocol }));
      window.open(u.toString(), "_blank", "noopener,noreferrer");
      return t("已在浏览器打开：{url}", { url: u.toString() });
    }
    case "get_current_location": {
      const pos = await new Promise<GeolocationPosition>((ok, fail) =>
        navigator.geolocation.getCurrentPosition(ok, (e) => fail(new Error(t("定位失败：{error}", { error: e.message }))), { enableHighAccuracy: true, timeout: 15000 }));
      const c = pos.coords;
      return t("地址：（网页端无法解析地址）\n坐标（WGS84）：{lat}, {lng}\n精度：约 {accuracy} 米\n定位时间：{time}", {
        lat: c.latitude.toFixed(6), lng: c.longitude.toFixed(6), accuracy: Math.round(c.accuracy), time: new Date(pos.timestamp).toLocaleString(locale),
      });
    }
  }
  throw new Error(t("网页上不能执行这个工具"));
}
