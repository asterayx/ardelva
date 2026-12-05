// 模板和日记：模板是普通笔记（默认放在「模板/」），新建笔记或插入时替换里面的变量。
// 网页和服务器共用，iOS 的 NoteTemplates.swift 按同样的规则实现，用例见 test/fixtures/note-template.json。
//
// 变量：{{title}} {{date}} {{time}} {{date:格式}} {{time:格式}} {{yesterday}} {{tomorrow}}（也可带「:格式」）{{cursor}}
// 格式：YYYY YY MM M DD D HH H mm ss dddd（星期六）ddd（周六）WW W（ISO 周数），[方括号] 里的原样输出
import { setFrontmatter, parseProperties, splitFrontmatterBlock, type Prop } from "./properties";

export const DEFAULT_TEMPLATE_FOLDER = "模板";
export const DEFAULT_DAILY_FOLDER = "日记";
export const DEFAULT_DAILY_FORMAT = "YYYY-MM-DD";
export const DEFAULT_DAILY_TEMPLATE = "日记";

/// 某一天某一刻（用户所在时区的本地时间）
export interface DateParts { year: number; month: number; day: number; hour: number; minute: number; second: number }

export const DEFAULT_MEETING_FOLDER = "会议";
/// 会议录音保留几天：0 = 转写完就删，-1 = 永久
export const AUDIO_RETENTION_CHOICES = [0, 7, 30, -1] as const;

export interface NoteSettings {
  templateFolder: string; dailyFolder: string; dailyFormat: string; dailyTemplate: string;
  /// 会议笔记文件夹（转写稿在它下面的「转写」里）
  meetingFolder: string;
  /// 会议录音保留天数：0 = 转写完就删，-1 = 永久
  audioRetention: number;
}

/// 用户设置（AppSettings 里的 notes* 字段）→ 带默认值的笔记设置
export function noteSettings(s: {
  notesTemplateFolder?: string | null; notesDailyFolder?: string | null; notesDailyFormat?: string | null; notesDailyTemplate?: string | null;
  notesMeetingFolder?: string | null; meetingAudioRetention?: number | null;
} | null | undefined): NoteSettings {
  const clean = (v: string | null | undefined, d: string) => (v ?? "").trim().replace(/^\/+|\/+$/g, "") || d;
  return {
    templateFolder: clean(s?.notesTemplateFolder, DEFAULT_TEMPLATE_FOLDER),
    dailyFolder: (s?.notesDailyFolder ?? DEFAULT_DAILY_FOLDER).trim().replace(/^\/+|\/+$/g, ""),
    dailyFormat: clean(s?.notesDailyFormat, DEFAULT_DAILY_FORMAT),
    dailyTemplate: clean(s?.notesDailyTemplate, DEFAULT_DAILY_TEMPLATE),
    meetingFolder: clean(s?.notesMeetingFolder, DEFAULT_MEETING_FOLDER),
    audioRetention: (AUDIO_RETENTION_CHOICES as readonly number[]).includes(Number(s?.meetingAudioRetention)) ? Number(s?.meetingAudioRetention) : 0,
  };
}

/// 某个时区里此刻的本地时间
export function nowParts(tz: string, now = new Date()): DateParts {
  let p: Record<string, string>;
  try {
    p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(now).reduce<Record<string, string>>((o, x) => ((o[x.type] = x.value), o), {});
  } catch {
    return nowParts("UTC", now);
  }
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour, minute: +p.minute, second: +p.second };
}

/// 加减天数（只动日期）
export function addDays(d: DateParts, n: number): DateParts {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + n));
  return { ...d, year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

const WEEK_LONG = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const WEEK_SHORT = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function weekday(d: DateParts): number { return new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay(); }

/// ISO 周数（周一开始，包含 1 月 4 日的那周是第 1 周）
function isoWeek(d: DateParts): number {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day));
  const wd = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - wd);
  const y0 = Date.UTC(t.getUTCFullYear(), 0, 1);
  return Math.ceil(((t.getTime() - y0) / 86400000 + 1) / 7);
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function formatDate(fmt: string, d: DateParts): string {
  return fmt.replace(/\[([^\]]*)\]|YYYY|YY|MM|M|DD|D|dddd|ddd|HH|H|mm|ss|WW|W/g, (t, lit: string | undefined) => {
    if (lit !== undefined) return lit;
    switch (t) {
      case "YYYY": return pad(d.year, 4);
      case "YY": return pad(d.year % 100);
      case "MM": return pad(d.month);
      case "M": return String(d.month);
      case "DD": return pad(d.day);
      case "D": return String(d.day);
      case "dddd": return WEEK_LONG[weekday(d)];
      case "ddd": return WEEK_SHORT[weekday(d)];
      case "HH": return pad(d.hour);
      case "H": return String(d.hour);
      case "mm": return pad(d.minute);
      case "ss": return pad(d.second);
      case "WW": return pad(isoWeek(d));
      case "W": return String(isoWeek(d));
    }
    return t;
  });
}

/// 替换模板变量。cursor：{{cursor}} 的位置（UTF-16 偏移），没有为 null
export function renderTemplate(tpl: string, v: { title: string; date: DateParts }): { text: string; cursor: number | null } {
  let cursor: number | null = null;
  let out = "";
  let last = 0;
  for (const m of tpl.matchAll(/\{\{\s*(title|date|time|yesterday|tomorrow|cursor)\s*(?::([^}]*))?\}\}/g)) {
    out += tpl.slice(last, m.index);
    last = m.index! + m[0].length;
    const fmt = m[2]?.trim();
    switch (m[1]) {
      case "title": out += v.title; break;
      case "date": out += formatDate(fmt || "YYYY-MM-DD", v.date); break;
      case "time": out += formatDate(fmt || "HH:mm", v.date); break;
      case "yesterday": out += formatDate(fmt || "YYYY-MM-DD", addDays(v.date, -1)); break;
      case "tomorrow": out += formatDate(fmt || "YYYY-MM-DD", addDays(v.date, 1)); break;
      case "cursor": if (cursor === null) cursor = out.length; break;
    }
  }
  out += tpl.slice(last);
  return { text: out, cursor };
}

/// 把渲染好的模板插进已有笔记的 at 处：模板的属性合并进笔记的属性（笔记已有的键不动，列表取并集），正文插在 at。
/// 返回新的全文和插入后光标位置
export function insertTemplate(current: string, at: number, rendered: { text: string; cursor: number | null }): { text: string; cursor: number } {
  const tpl = splitFrontmatterBlock(rendered.text);
  const tplBody = tpl ? rendered.text.slice(tpl.end) : rendered.text;
  const tplCursor = rendered.cursor === null ? null : tpl ? Math.max(0, rendered.cursor - tpl.end) : rendered.cursor;
  const cur = splitFrontmatterBlock(current);
  let head = "";
  let body = current;
  let pos = at;
  if (cur) { head = current.slice(0, cur.end); body = current.slice(cur.end); pos = Math.max(0, at - cur.end); }
  if (tpl) {
    const tplProps = parseProperties(tpl.fm);
    const curProps = cur ? parseProperties(cur.fm) : [];
    if (tplProps && curProps) {
      const merged: Prop[] = [...curProps];
      for (const p of tplProps) {
        const hit = merged.findIndex((x) => x.key === p.key);
        if (hit < 0) merged.push(p);
        else if (Array.isArray(merged[hit].value) && Array.isArray(p.value)) {
          const union = [...new Set([...(merged[hit].value as string[]), ...(p.value as string[])])];
          if (union.length !== (merged[hit].value as string[]).length) merged[hit] = { key: p.key, type: "list", value: union };
        }
      }
      head = setFrontmatter("", merged).replace(/\n*$/, "\n");
      if (!cur && body && !body.startsWith("\n")) head += "\n";
    } else if (!cur) {
      head = rendered.text.slice(0, tpl.end);
    }
  }
  // 插在空行处：前后补换行，让模板自成段落
  const before = body.slice(0, pos);
  const after = body.slice(pos);
  let ins = tplBody.replace(/^\n+/, "");
  let lead = "";
  if (before && !before.endsWith("\n")) lead = "\n\n";
  else if (before && !before.endsWith("\n\n") && ins) lead = "\n";
  const trail = after && !ins.endsWith("\n") ? "\n" : "";
  const text = head + before + lead + ins + trail + after;
  const base = head.length + before.length + lead.length;
  const shift = tplBody.length - tplBody.replace(/^\n+/, "").length;
  const cursor = tplCursor === null ? base + ins.length : base + Math.max(0, tplCursor - shift);
  return { text, cursor };
}

/// 日记的路径：日记文件夹 / 格式化的日期.md
export function dailyPath(s: NoteSettings, d: DateParts): string {
  const name = formatDate(s.dailyFormat, d);
  return (s.dailyFolder ? `${s.dailyFolder}/` : "") + name + ".md";
}

/// 模板文件夹里名字为 name 的模板路径
export function templatePath(s: NoteSettings, name: string): string {
  return `${s.templateFolder}/${name}.md`;
}

/// 以前版本的默认「日记」模板：用户没改过的话升级成现在的（加上日程块）
export const OLD_DAILY_TEMPLATES: string[] = [`---
date: {{date}}
tags: [日记]
---

# {{date:YYYY年M月D日 dddd}}

← [[{{yesterday}}]] · [[{{tomorrow}}]] →

## 今日要事

- [ ] {{cursor}}

## 到期和计划

\`\`\`tasks
not done
due on or before {{date}}
\`\`\`

## 记录

## 明天
`, `---
date: {{date}}
tags: [日记]
---

# {{date:YYYY年M月D日 dddd}}

← [[{{yesterday}}]] · [[{{tomorrow}}]] →

## 今日要事

- [ ] {{cursor}}

## 记录

## 明天
`];

/// 第一次用时放进「模板/」的默认模板
export const DEFAULT_TEMPLATES: { name: string; content: string }[] = [
  {
    name: "日记",
    content: `---
date: {{date}}
tags: [日记]
---

# {{date:YYYY年M月D日 dddd}}

← [[{{yesterday}}]] · [[{{tomorrow}}]] →

## 日程

\`\`\`calendar
{{date}}
\`\`\`

## 今日要事

- [ ] {{cursor}}

## 到期和计划

\`\`\`tasks
not done
due on or before {{date}}
\`\`\`

## 记录

## 明天
`,
  },
  {
    name: "待办",
    content: `---
tags: [待办]
---

# {{title}}

- [ ] {{cursor}} 📅 {{tomorrow}}

> 到期日写成 📅 2026-12-10（点日期可以改，输入 @明天 自动补全）；⏫ 高优先级，⏳ 计划哪天做，🔁 every week 每周重复。
`,
  },
  {
    name: "会议记录",
    content: `---
date: {{date}}
attendees: []
tags: [会议]
---

# {{title}}

## 议题

- {{cursor}}

## 讨论

## 结论

## 待办

- [ ]
`,
  },
  {
    name: "读书笔记",
    content: `---
title: {{title}}
author:
status: 在读
rating:
tags: [读书]
---

# {{title}}

## 摘录

> {{cursor}}

## 想法
`,
  },
  {
    name: "项目",
    content: `---
status: 进行中
start: {{date}}
due:
tags: [项目]
---

# {{title}}

## 目标

{{cursor}}

## 任务

- [ ]

## 进展记录

- {{date}}：
`,
  },
  {
    name: "周回顾",
    content: `---
week: {{date:YYYY-[W]WW}}
tags: [周回顾]
---

# {{date:YYYY年}}第 {{date:W}} 周回顾

## 本周完成

- {{cursor}}

## 问题

## 下周计划

- [ ]
`,
  },
];
