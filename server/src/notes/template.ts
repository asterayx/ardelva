import { writingTemplates } from "./writing";
// 模板和日记：模板是普通笔记（默认放在「模板/」），新建笔记或插入时替换里面的变量。
// 网页和服务器共用，iOS 的 NoteTemplates.swift 按同样的规则实现，用例见 test/fixtures/note-template.json。
//
// 变量：{{title}} {{date}} {{time}} {{date:格式}} {{time:格式}} {{yesterday}} {{tomorrow}}（也可带「:格式」）{{cursor}}
// {{date-6}} {{date+1:M-D}}：今天往前 / 往后几天
// 格式：YYYY YY MM M DD D HH H mm ss dddd（星期六）ddd（周六）WW W（ISO 周数），[方括号] 里的原样输出
// 英文：MMMM（December）MMM（Dec）EEEE（Saturday）EEE（Sat）。星期和月份名的语言由格式里写的记号决定、不跟账号语言走：
// 同一个模板在中文、英文账号里渲染出来一样（模板是用哪种语言写的，就输出哪种）
import { setFrontmatter, parseProperties, splitFrontmatterBlock, type Prop } from "./properties";
import { stripTypeKeys } from "./pagetypes";
import { FOLDER_NAMES, noteLang, type NoteLang } from "./lang";

/// 中文的默认名（各语言的默认名见 lang.ts 的 FOLDER_NAMES）
export const DEFAULT_TEMPLATE_FOLDER = FOLDER_NAMES.zh.templates;
export const DEFAULT_DAILY_FOLDER = FOLDER_NAMES.zh.daily;
export const DEFAULT_DAILY_FORMAT = "YYYY-MM-DD";
export const DEFAULT_DAILY_TEMPLATE = FOLDER_NAMES.zh.dailyTemplate;

/// 某一天某一刻（用户所在时区的本地时间）
export interface DateParts { year: number; month: number; day: number; hour: number; minute: number; second: number }

export const DEFAULT_MEETING_FOLDER = FOLDER_NAMES.zh.meetings;
/// 会议录音保留几天：0 = 转写完就删，-1 = 永久
export const AUDIO_RETENTION_CHOICES = [0, 7, 30, -1] as const;
/// 回收站保留天数（-1 = 一直保留，直到手动清空）
export const TRASH_DAYS_CHOICES = [7, 30, 90, -1] as const;
export const DEFAULT_TRASH_DAYS = 30;

export interface NoteSettings {
  templateFolder: string; dailyFolder: string; dailyFormat: string; dailyTemplate: string;
  /// 会议笔记文件夹（转写稿在它下面的「转写」里）
  meetingFolder: string;
  /// 会议录音保留天数：0 = 转写完就删，-1 = 永久
  audioRetention: number;
  /// 删除的笔记在回收站里保留几天（-1 = 一直保留）
  trashDays: number;
  /// 会议录音时显示实时字幕（默认开）
  liveCaptions: boolean;
  /// 整理会议纪要时在句末标出转写稿时间、链接到转写稿那一段（默认开）
  meetingCitations: boolean;
  /// 笔记内容的语言（账号的 language）：新写进笔记的默认内容、默认文件夹名用它
  lang: NoteLang;
}

/// 用户设置（AppSettings 里的 notes* 字段）→ 带默认值的笔记设置
export function noteSettings(s: {
  notesTemplateFolder?: string | null; notesDailyFolder?: string | null; notesDailyFormat?: string | null; notesDailyTemplate?: string | null;
  notesMeetingFolder?: string | null; meetingAudioRetention?: number | null; notesTrashDays?: number | null; language?: string | null;
  meetingLiveCaptions?: boolean | null; meetingCitations?: boolean | null;
} | null | undefined): NoteSettings {
  const clean = (v: string | null | undefined, d: string) => (v ?? "").trim().replace(/^\/+|\/+$/g, "") || d;
  const lang = noteLang(s);
  const F = FOLDER_NAMES[lang];
  return {
    templateFolder: clean(s?.notesTemplateFolder, F.templates),
    dailyFolder: (s?.notesDailyFolder ?? F.daily).trim().replace(/^\/+|\/+$/g, ""),
    dailyFormat: clean(s?.notesDailyFormat, DEFAULT_DAILY_FORMAT),
    dailyTemplate: clean(s?.notesDailyTemplate, F.dailyTemplate),
    meetingFolder: clean(s?.notesMeetingFolder, F.meetings),
    lang,
    audioRetention: (AUDIO_RETENTION_CHOICES as readonly number[]).includes(Number(s?.meetingAudioRetention)) ? Number(s?.meetingAudioRetention) : 0,
    trashDays: (TRASH_DAYS_CHOICES as readonly number[]).includes(Number(s?.notesTrashDays)) ? Number(s?.notesTrashDays) : DEFAULT_TRASH_DAYS,
    liveCaptions: s?.meetingLiveCaptions !== false,
    meetingCitations: s?.meetingCitations !== false,
  };
}

/// 某个时区里此刻的本地时间
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function dateTimeFormat(tz: string): Intl.DateTimeFormat {
  let fmt = fmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    if (fmtCache.size >= 64) fmtCache.clear();
    fmtCache.set(tz, fmt);
  }
  return fmt;
}

export function nowParts(tz: string, now = new Date()): DateParts {
  let p: Record<string, string>;
  try {
    p = dateTimeFormat(tz)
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
export const WEEK_LONG_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const MONTH_LONG_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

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
  return fmt.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|EEEE|EEE|HH|H|mm|ss|WW|W/g, (t, lit: string | undefined) => {
    if (lit !== undefined) return lit;
    switch (t) {
      case "MMMM": return MONTH_LONG_EN[d.month - 1];
      case "MMM": return MONTH_LONG_EN[d.month - 1].slice(0, 3);
      case "EEEE": return WEEK_LONG_EN[weekday(d)];
      case "EEE": return WEEK_LONG_EN[weekday(d)].slice(0, 3);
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
export function renderTemplate(tpl: string, v: { title: string; date: DateParts; eventUid?:string }): { text: string; cursor: number | null } {
  if(tpl.includes("uid: {{event_uid}}")){
    const id=v.eventUid??(typeof crypto!=="undefined" ? crypto.randomUUID?.():undefined)??"xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g,c=>{
      const n=Math.floor(Math.random()*16);
      return (c==="x"?n:(n&3)|8).toString(16);
    });
    tpl=tpl.replace("uid: {{event_uid}}","uid: "+id.toUpperCase()).replace("title: {{title}}",()=> "title: "+JSON.stringify(v.title));
  }
  tpl = stripTypeKeys(tpl); // 定义类型用的属性（助理、快捷指令等）不带进新笔记
  let cursor: number | null = null;
  let out = "";
  let last = 0;
  for (const m of tpl.matchAll(/\{\{\s*(title|date|time|yesterday|tomorrow|cursor)\s*(?:([+-])\s*(\d+))?\s*(?::([^}]*))?\}\}/g)) {
    out += tpl.slice(last, m.index);
    last = m.index! + m[0].length;
    const fmt = m[4]?.trim();
    // {{date-6}} {{date+1:M-D}}：往前 / 往后几天
    const off = m[2] ? (m[2] === "-" ? -1 : 1) * Number(m[3]) : 0;
    switch (m[1]) {
      case "title": out += v.title; break;
      case "date": out += formatDate(fmt || "YYYY-MM-DD", addDays(v.date, off)); break;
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

/// 以前放过、现在不用的默认模板：一次性移进回收站（可以从回收站恢复）
export const OBSOLETE_TEMPLATES = ["待办", "会议记录", "读书笔记", "周回顾", "文章"];

/// 默认模板：每种页面类型一个，名字就是类型名（日记是手帐）。英文账号用 DEFAULT_TEMPLATES_EN（defaultTemplates）
export const DEFAULT_TEMPLATES: { name: string; content: string }[] = [
  {
    name: "日记",
    content: `---
type: 手帐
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

## 随手记

## 随心聊

## 明天
`,
  },
  {
    name: "会议",
    content: `---
type: 会议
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
    name: "人",
    content: `---
type: 人
timezone:
working_days: []
working_hours:
组织:
职位:
电话:
邮箱:
tags: [人]
---

# {{title}}

## 基本情况

{{cursor}}

## 往来记录

> 提到这个人的会议、邮件、手帐和其他页面会自动列在下面（在那些页面里写 [[{{title}}]] 就行）。

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`,
  },
  {
    name: "组织",
    content: `---
type: 组织
关系: 客户
行业:
网站:
tags: [组织]
---

# {{title}}

> 关系写 客户 / 供应商 / 合作伙伴 / 竞争对手（可以写多个）。

## 基本情况

{{cursor}}

## 联系人

\`\`\`pages
type: 人
where: 组织 包含 this
view: list
\`\`\`

## 没解决的问题

- [ ] 

\`\`\`tasks
not done
description includes {{title}}
\`\`\`

## 往来记录

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`,
  },
  {
    name: "日程",
    content: `---
type: 日程
uid: {{event_uid}}
title: {{title}}
all_day: true
start: {{date}}
end: {{tomorrow}}
busy: false
---
{{cursor}}`,
  },
  {
    name: "项目",
    content: `---
type: 项目
outcome:
review_days:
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

> 其他页面里提到这个项目的待办（写成 - [ ] 某事 [[{{title}}]]）：

\`\`\`tasks
not done
description includes {{title}}
\`\`\`

## 风险

## 进展记录

- {{date}}：

## 相关页面

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`,
  },
  {
    name: "文档",
    content: `---
type: 文档
状态: 草稿
读者:
来源:
tags: [文档]
---

# {{title}}

## 背景

{{cursor}}

## 内容

## 结论
`,
  },
  {
    name: "博客",
    content: `---
type: 博客
date: {{date}}
来源:
tags: [博客]
---

# {{title}}

{{cursor}}
`,
  },
  {
    name: "回顾",
    content: `---
type: 回顾
从: {{date-6}}
到: {{date}}
tags: [回顾]
---

# 回顾：{{date-6:M月D日}}–{{date:M月D日}}

> 改上面的「从」「到」就能换成任意一段时间（一周、一个月、一个项目阶段）。打开右边的助理，点「起草这段时间的回顾」。

## 完成了什么

{{cursor}}

## 学到什么

## 问题

## 下一步

- [ ] 

---

## 这段时间的记录

\`\`\`pages
type: 手帐, 会议, 邮件
from: this.从
to: this.到
sort: date asc
view: timeline
\`\`\`

## 这段时间新写或更新的页面

\`\`\`pages
type: 文档, 博客, 项目, 人, 组织
from: this.从
to: this.到
view: table
fields: type, 状态
\`\`\`
`,
  },
  {
    name: "视图",
    content: `---
type: 视图
tags: [视图]
---

# {{title}}

> 视图页的内容由下面的查询块生成。改条件：点进查询块直接改（每行一个条件，例如 type: 博客 / folder: 客户 / where: 状态 = 草稿 / days: 30 / view: 卡片）。

\`\`\`pages
type: 博客
sort: date desc
view: cards
\`\`\`
`,
  },
  ...writingTemplates("zh"),
];

/// 英文账号的默认模板（和中文的一一对应；属性名、类型名、小节标题用英文，读的时候两种语言都认）
export const DEFAULT_TEMPLATES_EN: { name: string; content: string }[] = [
  {
    name: "Journal",
    content: `---
type: Journal
date: {{date}}
tags: [journal]
---

# {{date:EEEE, MMMM D, YYYY}}

← [[{{yesterday}}]] · [[{{tomorrow}}]] →

## Schedule

\`\`\`calendar
{{date}}
\`\`\`

## Top priorities

- [ ] {{cursor}}

## Due and planned

\`\`\`tasks
not done
due on or before {{date}}
\`\`\`

## Jottings

## Quick chat

## Tomorrow
`,
  },
  {
    name: "Meeting",
    content: `---
type: Meeting
date: {{date}}
attendees: []
tags: [meeting]
---

# {{title}}

## Agenda

- {{cursor}}

## Discussion

## Decisions

## Action items

- [ ] 
`,
  },
  {
    name: "Person",
    content: `---
type: Person
timezone:
working_days: []
working_hours:
organization:
role:
phone:
email:
tags: [person]
---

# {{title}}

## About

{{cursor}}

## Interactions

> Meetings, emails, journal entries and other pages that mention this person are listed below automatically (just write [[{{title}}]] in those pages).

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`,
  },
  {
    name: "Organization",
    content: `---
type: Organization
relationship: Customer
industry:
website:
tags: [organization]
---

# {{title}}

> Relationship: Customer / Supplier / Partner / Competitor (more than one is fine).

## About

{{cursor}}

## Contacts

\`\`\`pages
type: Person
where: organization contains this
view: list
\`\`\`

## Open issues

- [ ] 

\`\`\`tasks
not done
description includes {{title}}
\`\`\`

## Interactions

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`,
  },
  {
    name: "Event",
    content: `---
type: Event
uid: {{event_uid}}
title: {{title}}
all_day: true
start: {{date}}
end: {{tomorrow}}
busy: false
---
{{cursor}}`,
  },
  {
    name: "Project",
    content: `---
type: Project
outcome:
review_days:
status: Active
start: {{date}}
due:
tags: [project]
---

# {{title}}

## Goals

{{cursor}}

## Tasks

- [ ] 

> Tasks elsewhere that mention this project (write them as - [ ] something [[{{title}}]]):

\`\`\`tasks
not done
description includes {{title}}
\`\`\`

## Risks

## Progress log

- {{date}}:

## Related pages

\`\`\`pages
links: this
sort: date desc
view: timeline
limit: 30
\`\`\`
`,
  },
  {
    name: "Doc",
    content: `---
type: Doc
status: Draft
audience:
source:
tags: [doc]
---

# {{title}}

## Background

{{cursor}}

## Content

## Conclusion
`,
  },
  {
    name: "Blog",
    content: `---
type: Blog
date: {{date}}
source:
tags: [blog]
---

# {{title}}

{{cursor}}
`,
  },
  {
    name: "Review",
    content: `---
type: Review
from: {{date-6}}
to: {{date}}
tags: [review]
---

# Review: {{date-6:MMM D}} – {{date:MMM D}}

> Change "from" and "to" above to review any period (a week, a month, a project phase). Open the assistant on the right and click "Draft a review of this period".

## What got done

{{cursor}}

## What I learned

## Problems

## Next steps

- [ ] 

---

## Records from this period

\`\`\`pages
type: Journal, Meeting, Email
from: this.from
to: this.to
sort: date asc
view: timeline
\`\`\`

## Pages written or updated in this period

\`\`\`pages
type: Doc, Blog, Project, Person, Organization
from: this.from
to: this.to
view: table
fields: type, status
\`\`\`
`,
  },
  {
    name: "View",
    content: `---
type: View
tags: [view]
---

# {{title}}

> This page is generated by the query block below. To change the conditions, edit the query block directly (one condition per line, e.g. type: Blog / folder: Clients / where: status = Draft / days: 30 / view: cards).

\`\`\`pages
type: Blog
sort: date desc
view: cards
\`\`\`
`,
  },
  ...writingTemplates("en"),
];

/// 某种语言的默认模板
export const defaultTemplates = (lang: NoteLang) => (lang === "en" ? DEFAULT_TEMPLATES_EN : DEFAULT_TEMPLATES);
