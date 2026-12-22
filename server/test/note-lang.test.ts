// 笔记内容的两种语言：默认文件夹名、切换语言时固定已有文件夹、模板的英文日期、类型 / 属性 / 小节标题的中英文别名
import { test } from "node:test";
import assert from "node:assert/strict";
import { FOLDER_NAMES, existsIn, localName, noteLang, pinFolderSettings } from "../src/notes/lang";
import { DEFAULT_TEMPLATES, DEFAULT_TEMPLATES_EN, formatDate, noteSettings, renderTemplate } from "../src/notes/template";
import { canonicalType, noteType, pageTypes, stripTypeKeys, typeOf } from "../src/notes/pagetypes";
import { parentTarget, parsePageQuery, runPageQuery, withParent, type PageEntry } from "../src/notes/pages";
import { appendJot, withChatSection } from "../src/notes/journal";
import { detailNote, taskLine, type MailNoteInput } from "../src/mail/triage";
import { meetingNoteContent, splitMeetingNote, originalCallout, transcriptNoteContent } from "../src/meetings/transcript";

test("默认文件夹：按语言；没有设置项的英文账号已有中文文件夹就接着用", () => {
  assert.equal(noteLang(null), "zh");
  assert.equal(noteLang({ language: "en" }), "en");
  const zh = noteSettings(null), en = noteSettings({ language: "en" });
  assert.deepEqual([zh.templateFolder, zh.dailyFolder, zh.dailyTemplate, zh.meetingFolder, zh.lang], ["模板", "日记", "日记", "会议", "zh"]);
  assert.deepEqual([en.templateFolder, en.dailyFolder, en.dailyTemplate, en.meetingFolder, en.lang], ["Templates", "Journal", "Journal", "Meetings", "en"]);
  assert.equal(noteSettings({ language: "en", notesDailyFolder: "" }).dailyFolder, "");
  const ex = existsIn(["附件/a.png", "会议/转写/x.md", "AI chats"]);
  assert.equal(localName("attachments", "zh", ex), "附件");
  assert.equal(localName("attachments", "en", ex), "附件");
  assert.equal(localName("skills", "en", ex), "Skills");
  assert.equal(localName("skills", "zh", existsIn(["Skills/a/SKILL.md"])), "技能");
  assert.equal(localName("transcripts", "en", ex, "会议"), "转写");
  assert.equal(localName("transcripts", "en", ex, "Meetings"), "Transcripts");
  assert.equal(FOLDER_NAMES.en.aiChats, "AI chats");
});

test("切换语言：还没设置的文件夹，旧语言的默认文件夹已经存在就固定下来", () => {
  const ex = existsIn(["日记/2026-12-05.md", "模板/日记.md", "模板/会议.md"]);
  assert.deepEqual(pinFolderSettings({}, { language: "en" }, ex), { notesTemplateFolder: "模板", notesDailyFolder: "日记", notesDailyTemplate: "日记" });
  assert.deepEqual(pinFolderSettings({ language: "zh" }, { language: "zh" }, ex), {}, "语言没变");
  // 已经设置过的不动；日记放在最外层（空字符串）算设置过
  assert.deepEqual(pinFolderSettings({}, { language: "en", notesTemplateFolder: "T", notesDailyFolder: "" }, ex), {});
  // 新用户：什么都没有，跟着新语言走
  assert.deepEqual(pinFolderSettings({}, { language: "en" }, existsIn([])), {});
  // 英文切回中文
  assert.deepEqual(pinFolderSettings({ language: "en" }, { language: "zh" }, existsIn(["Meetings/a.md", "Templates/Journal.md"])), { notesTemplateFolder: "Templates", notesMeetingFolder: "Meetings", notesDailyTemplate: "Journal" });
});

test("模板：英文月份和星期（EEEE / EEE / MMMM / MMM），中文记号不变", () => {
  const d = { year: 2026, month: 12, day: 5, hour: 9, minute: 3, second: 0 };
  assert.equal(formatDate("EEEE, MMMM D, YYYY", d), "Saturday, December 5, 2026");
  assert.equal(formatDate("EEE MMM D", d), "Sat Dec 5");
  assert.equal(formatDate("YYYY年M月D日 dddd", d), "2026年12月5日 星期六");
  const daily = renderTemplate(DEFAULT_TEMPLATES_EN[0].content, { title: "x", date: d }).text;
  assert.match(daily, /^---\ntype: Journal\n/);
  assert.match(daily, /\n# Saturday, December 5, 2026\n/);
  assert.match(daily, /\n## Jottings\n\n## Quick chat\n\n## Tomorrow\n$/);
  assert.deepEqual(DEFAULT_TEMPLATES_EN.map((t) => noteType(t.content)), DEFAULT_TEMPLATES.map((t) => noteType(t.content)), "英文模板和中文的类型一一对应");
  const review = renderTemplate(DEFAULT_TEMPLATES_EN.find((t) => t.name === "Review")!.content, { title: "x", date: d }).text;
  assert.match(review, /\n# Review: Nov 29 – Dec 5\n/);
});

test("页面类型：英文类型名、大类、定义类型的属性都认，内部是中文规范名；英文账号的说明和文件夹", () => {
  assert.equal(canonicalType("Meeting"), "会议");
  assert.equal(canonicalType(" journal "), "手帐");
  assert.equal(canonicalType("客户"), "客户");
  assert.equal(noteType("---\ntype: Person\n---\n"), "人");
  const tpl = "---\ntype: Client\ncategory: Entity\nassistant: Be nice.\nactions: [Summarize]\noutput: answer\nfolder: Clients\n---\n# {{title}}\n";
  const types = pageTypes([{ path: "Templates/Client.md", content: tpl }], "en", existsIn(["人/张三.md"]));
  const client = types.find((t) => t.type === "Client")!;
  assert.deepEqual([client.category, client.instructions, client.actions, client.output, client.folder], ["实体", "Be nice.", ["Summarize"], "answer", "Clients"]);
  assert.equal(types.find((t) => t.type === "会议")!.folder, "Meetings");
  assert.equal(types.find((t) => t.type === "人")!.folder, "人", "英文账号已有「人」文件夹就接着用");
  assert.deepEqual(types.find((t) => t.type === "手帐")!.actions, ["Review today", "Plan today", "Write today's daily report"]);
  assert.equal(pageTypes([]).find((t) => t.type === "会议")!.folder, "会议");
  assert.equal(typeOf("# x", types, "Journal").type, "手帐");
  assert.equal(stripTypeKeys(tpl), "---\ntype: Client\n---\n# {{title}}\n");
});

test("页面查询和上级：英文的类型名、属性名都能查到中文写的页面，反过来也一样", () => {
  const e = (path: string, type: string, props: Record<string, string>): PageEntry => ({ id: path, path, title: path, type, props, tags: [], links: [], date: "2026-12-01", mtime: 0, created: 0, excerpt: "" });
  const pages = [e("人/张三.md", "人", { 组织: "华东" }), e("People/Ann.md", "人", { organization: "华东" }), e("会议/a.md", "会议", {})];
  const run = (src: string) => runPageQuery(pages, parsePageQuery(src), { today: "2026-12-05" }).pages.map((p) => p.path).sort();
  assert.deepEqual(run("type: Person\nwhere: organization contains 华东"), ["People/Ann.md", "人/张三.md"]);
  assert.deepEqual(run("type: 人\nwhere: 组织 包含 华东"), ["People/Ann.md", "人/张三.md"]);
  assert.deepEqual(run("type: Meeting"), ["会议/a.md"]);
  assert.equal(parentTarget({ parent: "[[项目 A]]" }), "项目 A");
  assert.equal(withParent("# x\n", "A", "en"), '---\nparent: "[[A]]"\n---\n# x\n');
  assert.equal(withParent("# x\n", "A"), '---\n上级: "[[A]]"\n---\n# x\n');
  assert.equal(withParent('---\n上级: "[[B]]"\n---\n# x\n', "A", "en"), '---\n上级: "[[A]]"\n---\n# x\n', "改已有的上级时沿用这篇的键");
});

test("手帐：英文的小节标题；找小节两种语言都认，新建的小节跟着这篇已有小节的语言", () => {
  assert.equal(appendJot("# x\n\n## Tomorrow\n", "a", "1", "随手记", "en"), "# x\n\n## Jottings\n\n- 1 a\n\n## Tomorrow\n");
  assert.equal(appendJot("# x\n\n## Jottings\n\n## Tomorrow\n", "q", "1", "随心聊"), "# x\n\n## Jottings\n\n## Quick chat\n\n- 1 q\n\n## Tomorrow\n");
  assert.equal(appendJot("## Quick chat\n\n- 1 a\n", "b", "2", "随心聊"), "## Quick chat\n\n- 1 a\n- 2 b\n");
  assert.equal(appendJot("## 随手记\n", "q", "1", "随心聊", "en"), "## 随手记\n\n## 随心聊\n\n- 1 q\n");
  assert.equal(withChatSection("## Jottings\n\n## Tomorrow\n"), "## Jottings\n\n## Quick chat\n\n## Tomorrow\n");
});

test("邮件详情页和会议笔记：英文账号写英文", () => {
  const input: MailNoteInput = {
    m: { from: { name: "Ann", email: "ann@x.com" }, replyTo: null, to: [], subject: "Quote", text: "Hi", attachments: [], date: 0 } as unknown as MailNoteInput["m"],
    v: { title: "Send quote", summary: "Wants a quote", actions: "", reply: "", category: "报价", priority: "high" } as unknown as MailNoteInput["v"],
    account: "me@x.com", accountName: "Work", gmail: false, threadURL: null, date: "2026-12-05 09:00", lang: "en",
  };
  const md = detailNote(input);
  assert.match(md, /^---\ntype: Email\n/);
  assert.match(md, /\*\*From\*\*: Ann \(ann@x\.com\)/);
  assert.match(md, /> \[!quote\]- Original\n> Hi/);
  assert.match(taskLine(input.v, "Mail/x", "2026-12-06", "en"), /^- \[ \] Send quote \[\[Mail\/x\|details\]\] 📅 2026-12-06 ⏫$/);
  assert.match(detailNote({ ...input, lang: undefined }), /^---\ntype: 邮件\n/);
  const info = { title: "Sync", date: "2026-12-05", time: null, event: null, calendar: null, location: null, attendees: [] };
  assert.match(meetingNoteContent(info, "t", "en"), /type: Meeting\n[\s\S]*tags: \[meeting\]/);
  assert.match(transcriptNoteContent(info, "m", "en"), /# Sync · Transcript\n\n> Meeting notes: \[\[m\]\]/);
  const note = `---\ntype: Meeting\n---\n# Sync\n\nbody\n\n${originalCallout("a\nb", "en")}\n`;
  assert.equal(splitMeetingNote(note).original, "> [!note]- My original notes\n> a\n> b");
});

test("新账号的语言：按 Accept-Language 里排在最前的语言", async () => {
  const { langFromAcceptLanguage } = await import("../src/notes/lang");
  assert.equal(langFromAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8"), "zh");
  assert.equal(langFromAcceptLanguage("zh-Hant-TW"), "zh");
  assert.equal(langFromAcceptLanguage("en-US,en;q=0.9,zh-CN;q=0.8"), "en");
  assert.equal(langFromAcceptLanguage("ja-JP"), "en", "既不是中文也不是英文：用英文");
  assert.equal(langFromAcceptLanguage("en;q=0.5, zh-CN;q=0.9"), "zh", "按 q 排序，不按先后");
  assert.equal(langFromAcceptLanguage("en-US;q=1, zh-Hans-US;q=0.9"), "en", "iOS 的写法");
  assert.equal(langFromAcceptLanguage("zh;q=0, en"), "en", "q=0 表示不接受");
  for (const h of [null, undefined, "", "*", " , "]) assert.equal(langFromAcceptLanguage(h), null);
});
