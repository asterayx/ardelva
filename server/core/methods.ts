// App（iOS / Mac）和服务器共用的规则：App 不再用 Swift 重写一遍，而是用系统自带的 JavaScriptCore 直接运行这里的代码
//（构建成一个文件 Ardelva/Resources/ArdelvaCore.js，离线可用；Swift 那一侧是 Ardelva/Shared/JSCore.swift）。
// 这里只登记「名字 → 函数」。参数和返回值都必须能转成 JSON；函数只能用 ECMAScript 自带的东西
//（JavaScriptCore 里没有 fetch、crypto、TextEncoder、定时器等，需要时由 App 提供，见 host.ts）。
import { finishMailTasks, mailTaskTarget } from "../src/notes/mailTasks";
import {
  dateFromWord, dueInText, hasClockTime, looksTimed, nextDate, nextOccurrence, parseRecurrence, parseTaskLine, parseTasks, listedTasks,
  runTaskQuery, setTaskDate, setTaskDateInNote, setTaskPriority, todoSuggestions, toggleTask,
  type DateField, type NoteTask, type Priority, type Recurrence,
} from "../src/notes/todo";

import {
  ensureBlockId, extractSubpath, findBlock, findHeading, findSection, headingKey, headingLinkText, parseStructure, parseSubpath,
} from "../src/notes/structure";
import {
  convertValue, parseProperties, serializeProp, setFrontmatter, splitFrontmatterBlock, type Prop, type PropType, type PropValue,
} from "../src/notes/properties";
import { filterCalEvents, parseCalQuery, type CalQuery, type CalQueryEvent } from "../src/notes/calquery";
import { defaultTemplates, formatDate, insertTemplate, renderTemplate, type DateParts } from "../src/notes/template";
import { stripTypeKeys } from "../src/notes/pagetypes";
import type { NoteLang } from "../src/notes/lang";
import { appendJot, appendJotItem, journalItems, jotKey, withChatSection, worthJotting } from "../src/notes/journal";
import { sectionText } from "../src/memory/pages";
import { applySpeechFixes, type SpeechFixRef } from "../src/meetings/speechFixes";
import { sha256Hex } from "./sha256";
import { localRequest, type LocalRequest } from "./local";
import { forgetMissing, hostFiles, syncResume, syncStart, type SyncReply, type SyncStart, type SyncState } from "./sync";
import { absorbCopies, diffLines, merge3 } from "../src/notes/merge";

import { personalBrandLookup, selectPersonalBrand } from "../src/notes/brandChoice";

type Task = NoteTask & { path: string };

export const methods = {
  "brand.lookup": personalBrandLookup,
  "brand.selectPersonal": selectPersonalBrand,
  // MARK: 待办（src/notes/todo.ts）
  "todo.parseLine": (raw: string, line = 0) => parseTaskLine(raw, line),
  "todo.parse": (md: string) => parseTasks(md),
  "todo.finishMailTasks": finishMailTasks,
  "todo.mailTarget": (path:string, text:string) => mailTaskTarget(path,text) ?? null,
  "todo.listed": (md: string) => listedTasks(md),
  "todo.setDate": (raw: string, field: DateField, value: string | null) => setTaskDate(raw, field, value),
  "todo.setPriority": (raw: string, p: Priority | null) => setTaskPriority(raw, p),
  "todo.toggle": (md: string, line: number, today: string) => toggleTask(md, line, today),
  "todo.setDateInNote": (md: string, line: number, field: DateField, value: string | null) => setTaskDateInNote(md, line, field, value),
  "todo.parseRecurrence": (src: string) => parseRecurrence(src),
  "todo.nextDate": (r: Recurrence, from: string) => nextDate(r, from),
  "todo.nextOccurrence": (t: NoteTask, today: string) => nextOccurrence(t, today),
  /// 结果里只回各条在传入列表里的下标（App 自己留着那些待办，不用整份传回去）
  "todo.runQuery": (tasks: Task[], src: string, today: string) => {
    const index = new Map(tasks.map((t, i) => [t, i]));
    const r = runTaskQuery(tasks, src, today);
    return { order: r.tasks.map((t) => index.get(t)!), total: r.total, errors: r.errors };
  },
  "todo.dateFromWord": (w: string, today: string) => dateFromWord(w, today),
  "todo.dueInText": (text: string, today: string) => dueInText(text, today),
  "todo.hasClockTime": (text: string) => hasClockTime(text),
  "todo.looksTimed": (text: string) => looksTimed(text),
  "todo.suggestions": (query: string, today: string, lang: "zh" | "en" = "zh") => todoSuggestions(query, today, lang),

  // MARK: 结构：标题、块、章节（src/notes/structure.ts）。位置都是 UTF-16 偏移
  "structure.parse": (md: string) => parseStructure(md),
  "structure.headingKey": (s: string) => headingKey(s),
  "structure.headingLinkText": (s: string) => headingLinkText(s),
  "structure.parseSubpath": (sub: string | null) => parseSubpath(sub ?? undefined),
  "structure.findHeading": (md: string, heading: string) => findHeading(md, heading),
  "structure.findSection": (md: string, heading: string) => findSection(md, heading),
  "structure.findBlock": (md: string, id: string) => findBlock(md, id),
  "structure.extract": (md: string, sub: string | null) => extractSubpath(md, sub ?? undefined),
  "structure.ensureBlockId": (md: string, line: number, id: string) => ensureBlockId(md, line, id),

  // MARK: 属性（src/notes/properties.ts）
  "properties.split": (md: string) => splitFrontmatterBlock(md),
  "properties.parse": (fm: string) => parseProperties(fm),
  "properties.serialize": (p: Prop) => serializeProp(p),
  "properties.setFrontmatter": (md: string, props: Prop[]) => setFrontmatter(md, props),
  /// 带上类型一起回（App 按类型解码值）
  "properties.convert": (v: PropValue, to: PropType) => ({ value: convertValue(v, to), type: to }),

  // MARK: 日历查询块（src/notes/calquery.ts）
  "calquery.parse": (src: string, today: string) => parseCalQuery(src, today),
  /// 留下的各条在传入列表里的下标
  "calquery.filter": (events: CalQueryEvent[], q: CalQuery) => {
    const index = new Map(events.map((e, i) => [e, i]));
    return filterCalEvents(events, q).map((e) => index.get(e)!);
  },

  // MARK: 模板（src/notes/template.ts）
  "template.format": (fmt: string, d: DateParts) => formatDate(fmt, d),
  "template.stripTypeKeys": (tpl: string) => stripTypeKeys(tpl),
  "template.render": (tpl: string, title: string, date: DateParts,eventUid?:string) => renderTemplate(tpl, { title, date,eventUid }),
  "template.insert": (current: string, at: number, rendered: { text: string; cursor?: number | null }) =>
    insertTemplate(current, at, { text: rendered.text, cursor: rendered.cursor ?? null }),
  /// 某种语言的默认模板（每种页面类型一个）
  "template.defaults": (lang: NoteLang) => defaultTemplates(lang),

  // MARK: 手帐的随手记 / 随心聊（src/notes/journal.ts）
  "journal.worthJotting": (text: string) => worthJotting(text),
  "journal.jotKey": (text: string) => jotKey(text),
  "journal.items": (md: string) => journalItems(md),
  "journal.append": (md: string, text: string, time: string, heading: string, lang: NoteLang) => appendJot(md, text, time, heading, lang),
  "journal.appendItem": (md: string, item: string, heading: string, lang: NoteLang) => appendJotItem(md, item, heading, lang),
  "journal.withChatSection": (md: string) => withChatSection(md),

  // MARK: 记忆对应的小节（src/memory/pages.ts）
  "memory.sectionText": (md: string, anchor: string) => sectionText(md, anchor),
  /// 和服务器的 sectionHash 同一个算法（那边是异步的 crypto.subtle，这里同步算）
  "memory.sectionHash": (md: string, anchor: string) => {
    const t = sectionText(md, anchor);
    return t === null ? null : sha256Hex(t.replace(/\s+/g, " ").trim()).slice(0, 16);
  },
  // MARK: 语音识别纠错（src/meetings/speechFixes.ts）：App 用系统识别时按确认过的纠错替换
  "speech.applyFixes": (text: string, fixes: SpeechFixRef[]) => applySpeechFixes(text, fixes),

  // MARK: 本机的 /api/notes/…（local.ts）：离线可用的网页页面的请求，用设备上的笔记库回答
  "local.request": (req: LocalRequest) => localRequest(req),

  // 同步（见 core/sync.ts）：一步一个请求
  "sync.start": (start: SyncStart) => syncStart(start),
  "sync.resume": (reply: SyncReply) => syncResume(reply),
  "sync.forgetMissing": (state: SyncState) => forgetMissing(hostFiles, state),

  // 按行合并。merge3 合不了（两边改了同一处）返回 null
  "merge.merge3": (base: string, ours: string, theirs: string) => { const r = merge3(base, ours, theirs); return r.ok ? r.text : null; },
  "merge.diff": (a: string[], b: string[]) => diffLines(a, b),
  "merge.absorbCopies": (original: string, copies: { path: string; content: string }[]) => absorbCopies(original, copies),
} satisfies Record<string, (...args: never[]) => unknown>;

export type CoreMethod = keyof typeof methods;
