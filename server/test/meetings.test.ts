// 会议笔记：转写稿格式、导入解析、时间引用链接、建会议（去重）、分段转写、重试、录音保留、整理笔记
import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256Hex } from "../src/notes/paths";
import { NotesService } from "../src/notes/index";
import { MeetingService, type MeetingDeps } from "../src/meetings/index";
import {
  applySpeechFixes, clock, enhancePrompt, enhanceUserMessage, insertLines, linkCitations, stripCitations, originalCallout, parseEntries, parseImport, removeEcho, shortClock, splitMeetingNote,
} from "../src/meetings/transcript";
import { noteSettings } from "../src/notes/template";
import type { StreamEvent } from "../src/assist";
import { fakeSql } from "./memory-helpers";

test("时间格式", () => {
  assert.equal(clock(192_000), "00:03:12");
  assert.equal(shortClock(192_000), "03:12");
  assert.equal(shortClock(3_792_000), "1:03:12");
});

test("转写稿：按时间插入，块 ID 不重复，用户改过的行不动", () => {
  let md = "---\ntype: 会议转写\n---\n\n# 周会 · 转写\n\n> 说明\n";
  md = insertLines(md, [{ ms: 60_000, speaker: "我", text: "第二段" }]);
  md = insertLines(md, [{ ms: 0, speaker: "我", text: "第一段" }]);
  md = insertLines(md, [{ ms: 60_000, speaker: "对方", text: "同一时间\n另一轨" }]);
  md = md.replace("第二段", "第二段（我改过）");
  md = insertLines(md, [{ ms: 120_000, speaker: null, text: "第三段" }]);
  const e = parseEntries(md);
  assert.deepEqual(e.map((x) => [x.ms, x.speaker, x.text, x.id]), [
    [0, "我", "第一段", "t000000"],
    [60_000, "我", "第二段（我改过）", "t000100"],
    [60_000, "对方", "同一时间 另一轨", "t000100-2"],
    [120_000, null, "第三段", "t000200"],
  ]);
  assert.ok(md.startsWith("---\ntype: 会议转写\n---\n\n# 周会 · 转写\n\n> 说明\n\n**[00:00:00] 我**：第一段 ^t000000\n\n**[00:01:00] 我**"));
  assert.ok(!/\n{3,}/.test(md));
});

test("导入：WebVTT（说话人标签、连续合并）", () => {
  const vtt = "WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\n<v 张三>大家好</v>\n\n2\n00:00:04.500 --> 00:00:06.000\n<v 张三>开始吧\n\n3\n00:01:02.000 --> 00:01:05.000\n李四: 我先说进度\n";
  assert.deepEqual(parseImport(vtt), [
    { ms: 1000, speaker: "张三", text: "大家好 开始吧" },
    { ms: 62_000, speaker: "李四", text: "我先说进度" },
  ]);
});

test("导入：SRT", () => {
  const srt = "1\n00:00:01,000 --> 00:00:03,000\nHello everyone\n\n2\n00:00:03,500 --> 00:00:05,000\nLet's start\n";
  assert.deepEqual(parseImport(srt).map((l) => [l.ms, l.speaker, l.text]), [[1000, null, "Hello everyone"], [3000, null, "Let's start"]]);
});

test("导入：会议软件导出的文字", () => {
  // 飞书 / 腾讯会议：说话人 时间，下一行是内容
  assert.deepEqual(parseImport("张三 00:00:05\n大家好，今天说一下排期。\n\n李四(01:02:03)\n好的。\n"), [
    { ms: 5000, speaker: "张三", text: "大家好，今天说一下排期。" },
    { ms: 3_723_000, speaker: "李四", text: "好的。" },
  ]);
  // [时间] 说话人：内容
  assert.deepEqual(parseImport("[00:01:23] 王五：我同意\n00:02:00 Alice: sounds good"), [
    { ms: 83_000, speaker: "王五", text: "我同意" },
    { ms: 120_000, speaker: "Alice", text: "sounds good" },
  ]);
  // 只有说话人
  assert.deepEqual(parseImport("张三：第一句\n接着说\n李四：第二句"), [
    { ms: null, speaker: "张三", text: "第一句 接着说" },
    { ms: null, speaker: "李四", text: "第二句" },
  ]);
  // 什么都没有：一行一段
  assert.deepEqual(parseImport("第一行。\n第二行。").map((l) => l.text), ["第一行。", "第二行。"]);
});

test("时间引用换成链接", () => {
  const md = insertLines("# 转写\n", [{ ms: 0, speaker: "我", text: "a" }, { ms: 190_000, speaker: "对方", text: "b" }]);
  const out = linkCitations("- 定了方案 [03:12]\n- [ ] 任务\n- 开头 [00:00:01]\n- 太远 [59:00]\n- [[已经是链接#^x|03:12]] [03:12](http://x)", "会议/转写/a", parseEntries(md));
  assert.equal(out, "- 定了方案 [[会议/转写/a#^t000310|03:12]]\n- [ ] 任务\n- 开头 [[会议/转写/a#^t000000|00:01]]\n- 太远 [59:00]\n- [[已经是链接#^x|03:12]] [03:12](http://x)");
});

test("拆出「我的原始记录」", () => {
  const md = `---\na: 1\n---\n\n# 周会\n\n整理后\n\n${originalCallout("- 要点\n\n- 第二条")}\n`;
  const s = splitMeetingNote(md);
  assert.equal(s.fm, "---\na: 1\n---\n");
  assert.equal(s.body, "\n# 周会\n\n整理后");
  assert.equal(s.original, "> [!note]- 我的原始记录\n> - 要点\n>\n> - 第二条");
  assert.equal(splitMeetingNote("# x\n\n正文").original, null);
});

// MARK: 服务

function fakeBucket() {
  const m = new Map<string, Uint8Array>();
  const bucket = {
    put: async (k: string, data: Uint8Array) => { m.set(k, data); },
    get: async (k: string) => { const v = m.get(k); return v ? { arrayBuffer: async () => v.buffer, body: new Blob([v as BlobPart]).stream() } : null; },
    delete: async (k: string | string[]) => { for (const x of Array.isArray(k) ? k : [k]) m.delete(x); },
  } as unknown as R2Bucket;
  return { m, bucket };
}

function setup(over: Partial<MeetingDeps> = {}, settings: Record<string, unknown> = {}) {
  const sql = fakeSql();
  const b = fakeBucket();
  const notifications: number[] = [];
  const notes = new NotesService({
    sql, bucket: b.bucket, blobPrefix: () => "u/U/notes/", changed: seq => notifications.push(seq), index: async () => undefined, unindex: () => undefined,
    timeZone: () => "Asia/Shanghai", conversation: () => null,
  });
  notes.init();
  const calls = { transcribe: [] as { hints: string[]; type: string }[], wake: [] as number[], prompts: [] as string[] };
  let reply: (audio: Uint8Array) => string = (a) => new TextDecoder().decode(a);
  const m = new MeetingService({
    sql, bucket: b.bucket, blobPrefix: () => "u/U/meetings/", notes,
    settings: () => noteSettings(settings), timeZone: () => "Asia/Shanghai",
    transcribe: async (audio, type, hints) => { calls.transcribe.push({ hints, type }); return reply(audio); },
    complete: async (system, user, emit) => { calls.prompts.push(user); emit({ delta: "x" }); return "## 结论\n\n- 用新方案 [00:31]\n\n## 待办\n\n- [ ] 张三：发邮件 📅 2026-12-08"; },
    fileText: async () => "张三：docx 里的话",
    wakeAt: (at) => { calls.wake.push(at); },
    changed: () => undefined,
    splitAudio: null,
    ...over,
  });
  m.init();
  return { m, notes, notifications, b, calls, setReply: (f: typeof reply) => { reply = f; } };
}

const T0 = Date.UTC(2026, 11, 7, 2, 0); // 北京时间 12 月 7 日 10:00
const enc = new TextEncoder();

test("建会议：两篇笔记互相链接，同一日程只建一次", async () => {
  const { m, notes } = setup();
  const input = { eventKey: "cal:E1", title: "产品周会", start: T0, end: T0 + 3600_000, calendar: "工作", attendees: ["张三", "李四"], location: "3 楼" };
  const a = await m.open(input, "网页");
  assert.equal(a.created, true);
  assert.equal(a.meeting.notePath, "会议/2026-12-07 产品周会.md");
  assert.equal(a.meeting.transcriptPath, "会议/转写/2026-12-07 产品周会 · 转写.md");
  const note = notes.read({ id: a.meeting.noteId }).content!;
  assert.equal(note, '---\ntype: 会议\ndate: 2026-12-07\ntime: "10:00–11:00"\nevent: "产品周会"\ncalendar: "工作"\nlocation: "3 楼"\nattendees: [张三, 李四]\ntranscript: "[[会议/转写/2026-12-07 产品周会 · 转写]]"\ntags: [会议]\n---\n\n# 产品周会\n\n');
  assert.match(notes.read({ id: a.meeting.transcriptId }).content!, /meeting: "\[\[会议\/2026-12-07 产品周会\]\]"/);
  // 再点一次「记笔记」
  const b = await m.open(input, "网页");
  assert.equal(b.created, false);
  assert.equal(b.meeting.id, a.meeting.id);
  // 手机上同一场会（日程 ID 不同，但标题和时间一样）
  const c = await m.open({ ...input, eventKey: "ek:X:1" }, "iPhone");
  assert.equal(c.meeting.id, a.meeting.id);
  // 没有日程的临时会议；文件夹可以设置
  const d = await setup({}, { notesMeetingFolder: "工作/会议" }).m.open({ title: "", start: null }, null);
  assert.match(d.meeting.notePath!, /^工作\/会议\/\d{4}-\d{2}-\d{2} 会议 \d{2}\.\d{2}\.md$/);
});

test("已有的笔记开会议记录：frontmatter 加上转写稿链接", async () => {
  const { m, notes } = setup();
  const n = await notes.saveMd({ path: "随手记.md", baseRev: 0, content: "# 讨论\n\n- 一点想法\n" }, null);
  const r = await m.open({ noteId: n.note.id }, null);
  assert.equal(r.meeting.noteId, n.note.id);
  assert.equal(notes.read({ id: n.note.id }).content, '---\ntranscript: "[[会议/转写/' + r.meeting.transcriptPath!.split("/").pop()!.replace(".md", "") + ']]"\n---\n\n# 讨论\n\n- 一点想法\n');
  assert.equal((await m.open({ noteId: n.note.id }, null)).meeting.id, r.meeting.id);
  assert.equal((await m.open({ notePath: "随手记.md" }, null)).meeting.id, r.meeting.id);
  await assert.rejects(m.open({ notePath: "没有.md" }, null), /还没同步/);
});

test("分段转写：按时间进转写稿，重传不重复，转写完删录音", async () => {
  const { m, notes, b, calls } = setup();
  const { meeting } = await m.open({ eventKey: "k", title: "周会", start: T0, attendees: ["张三"] }, null);
  const up = (track: string, seq: number, offset: number, text: string) =>
    m.addChunk(meeting.id, { session: "s1", track, seq, at: T0 + offset, start: T0, duration: 30_000 }, enc.encode(text), "audio/webm");
  // 第二段先到
  await up("me", 1, 30_000, "第二段");
  await up("me", 0, 0, "第一段");
  await up("others", 0, 1000, "对方说的");
  assert.deepEqual(await up("me", 0, 0, "第一段"), { status: "pending" });
  await m.pump();
  assert.deepEqual(calls.transcribe[0], { hints: ["周会", "张三"], type: "audio/webm" });
  assert.equal(calls.transcribe.length, 3);
  const tr = notes.read({ id: meeting.transcriptId }).content!;
  assert.deepEqual(parseEntries(tr).map((e) => `${clock(e.ms)} ${e.speaker} ${e.text}`), ["00:00:00 我 第一段", "00:00:01 对方 对方说的", "00:00:30 我 第二段"]);
  assert.equal(b.m.size, 0);
  assert.deepEqual(m.get(meeting.id).chunks, { pending: 0, done: 2, failed: 0, recordedMs: 60_000, retryable: 0 });  // 最后一段录音结束的时间：第二段 30 秒开始、长 30 秒
  assert.equal(m.get(meeting.id).lastAt, T0 + 60_000);
});

test("去掉回声：「我」里和同一时间「对方」重合的句子去掉，短句看前后", () => {
  const others = "我们下周三上线新版本，测试那边已经过了。张三负责发布说明。";
  // 整段都是回声
  assert.equal(removeEcho("我们下周三上线新版本，测试那边已经过了。", others), "");
  // 识别得不完全一样也算；自己说的留下
  assert.equal(removeEcho("我们下周三上线新版本，测试那边也过了。好的，那我这边准备一下监控。", others), "好的，那我这边准备一下监控。");
  // 夹在回声中间的短句一起去掉；只是附和的短句留下
  assert.equal(removeEcho("我们下周三上线新版本，嗯，张三负责发布说明。", others), "");
  assert.equal(removeEcho("好的。", others), "好的。");
  // 对方没说话：原样
  assert.equal(removeEcho("我说的话，一句都不少。", ""), "我说的话，一句都不少。");
  // 英文按单词
  assert.equal(removeEcho("We ship the new version next Wednesday. I will prepare the dashboards.", "we ship the new version next wednesday"), "I will prepare the dashboards.");
});

test("去掉回声：先转写同一时间的「对方」；对方那一段还没传上来时等一会儿", async () => {
  const { m, notes, calls } = setup();
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  const now = Date.now();
  const up = (track: string, seq: number, at: number, text: string) =>
    m.addChunk(meeting.id, { session: "s", track, seq, at, start: now - 60_000, duration: 30_000 }, enc.encode(text), "audio/webm");
  // 「我」刚录完的一段先到，对方的还没到：等
  await up("me", 0, now - 60_000, "我们下周三上线新版本，测试那边已经过了。我准备一下监控。");
  await m.pump();
  assert.equal(calls.transcribe.length, 0);
  assert.equal(m.get(meeting.id).chunks.pending, 1);
  assert.ok(calls.wake.at(-1)! > now);
  // 对方的到了：先转写对方，再转写「我」，去掉回声
  await up("others", 0, now - 59_500, "我们下周三上线新版本，测试那边已经过了。");
  await m.pump();
  assert.equal(calls.transcribe.length, 2);
  assert.deepEqual(parseEntries(notes.read({ id: meeting.transcriptId }).content!).map((e) => `${e.speaker} ${e.text}`),
    ["对方 我们下周三上线新版本，测试那边已经过了。", "我 我准备一下监控。"]);
});

test("转写失败：退避重试，五次后在转写稿里留一行，录音留着可以重新转写", async () => {
  let fail = true;
  const { m, notes, calls } = setup({ transcribe: async () => { if (fail) throw new Error("服务挂了"); return "好了"; } });
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  await m.addChunk(meeting.id, { session: "s", track: "room", seq: 0, at: T0, start: T0, duration: 30_000 }, enc.encode("x"), "audio/mp4");
  await m.pump();
  assert.equal(m.get(meeting.id).chunks.pending, 1);
  assert.ok(calls.wake.at(-1)! > Date.now() + 20_000);
  assert.equal(m.nextDueAt(), calls.wake.at(-1));
  // 到点重试，还失败
  const sql = (m as unknown as { d: MeetingDeps }).d.sql;
  for (let i = 0; i < 4; i++) { sql.exec("UPDATE meeting_chunks SET next_try = 0"); await m.pump(); }
  assert.equal(m.get(meeting.id).chunks.failed, 1);
  assert.match(notes.read({ id: meeting.transcriptId }).content!, /\*\*\[00:00:00\]\*\*：（这一段没能转写：服务挂了） \^t000000/);
  // 录音留着：服务好了以后可以重新转写，「没能转写」那行换成真正的文字
  assert.equal(m.get(meeting.id).chunks.retryable, 1);
  assert.equal(m.get(meeting.id).chunks.recordedMs, 0);
  fail = false;
  assert.deepEqual(await m.retryFailed(meeting.id), { queued: 1 });
  assert.equal(m.get(meeting.id).chunks.pending, 1);
  await m.pump();
  const tr = notes.read({ id: meeting.transcriptId }).content!;
  assert.doesNotMatch(tr, /没能转写/);
  assert.deepEqual(parseEntries(tr).map((e) => e.text), ["好了"]);
  assert.deepEqual({ ...m.get(meeting.id).chunks }, { pending: 0, done: 1, failed: 0, recordedMs: 30_000, retryable: 0 });
});

test("转写失败：重试也没用的错（识别服务没配置、在设备上识别）马上报，不白等几分钟", async () => {
  const err = Object.assign(new Error("「Apple 语音识别」在设备上识别，不经过服务器"), { status: 409 });
  const { m, notes } = setup({ transcribe: async () => { throw err; } });
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  await m.addChunk(meeting.id, { session: "s", track: "room", seq: 0, at: T0, start: T0, duration: 30_000 }, enc.encode("x"), "audio/mp4");
  await m.pump();
  assert.equal(m.get(meeting.id).chunks.failed, 1);
  assert.equal(m.get(meeting.id).chunks.pending, 0);
  assert.match(notes.read({ id: meeting.transcriptId }).content!, /没能转写：「Apple 语音识别」在设备上识别/);
});

test("转写：存储一时读不出录音也记一次失败，不会每次都卡在这一段、后面的也转不了", async () => {
  const { m, b, notes } = setup();
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  await m.addChunk(meeting.id, { session: "s", track: "room", seq: 0, at: T0, start: T0, duration: 30_000 }, enc.encode("第一段"), "audio/mp4");
  await m.addChunk(meeting.id, { session: "s", track: "room", seq: 1, at: T0 + 30_000, start: T0, duration: 30_000 }, enc.encode("第二段"), "audio/mp4");
  const get = b.bucket.get.bind(b.bucket);
  let broken = true;
  b.bucket.get = (async (key: string) => { if (broken && key.endsWith("-00000")) throw new Error("R2 503"); return get(key); }) as typeof b.bucket.get;
  await m.pump();
  // 第一段等着重试，第二段照样转写
  assert.deepEqual(parseEntries(notes.read({ id: meeting.transcriptId }).content!).map((e) => e.text), ["第二段"]);
  assert.equal(m.get(meeting.id).chunks.pending, 1);
  broken = false;
  (m as unknown as { d: MeetingDeps }).d.sql.exec("UPDATE meeting_chunks SET next_try = 0");
  await m.pump();
  assert.deepEqual(parseEntries(notes.read({ id: meeting.transcriptId }).content!).map((e) => e.text), ["第一段", "第二段"]);
});

test("转写：写不进转写稿时这一段不算完成，下次重试（不会显示转写完了却没有字）", async () => {
  const { m, notes } = setup();
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  await m.addChunk(meeting.id, { session: "s", track: "room", seq: 0, at: T0, start: T0, duration: 30_000 }, enc.encode("要写的话"), "audio/mp4");
  const save = notes.saveMd.bind(notes);
  let fails = 1;
  notes.saveMd = (async (...args: Parameters<typeof save>) => { if (fails-- > 0) throw new Error("笔记太大"); return save(...args); }) as typeof notes.saveMd;
  await m.pump();
  assert.deepEqual({ pending: m.get(meeting.id).chunks.pending, done: m.get(meeting.id).chunks.done }, { pending: 1, done: 0 });
  (m as unknown as { d: MeetingDeps }).d.sql.exec("UPDATE meeting_chunks SET next_try = 0");
  await m.pump();
  assert.equal(m.get(meeting.id).chunks.done, 1);
  assert.deepEqual(parseEntries(notes.read({ id: meeting.transcriptId }).content!).map((e) => e.text), ["要写的话"]);
});

test("实时字幕：每个会议可以单独打开、关闭，没设过跟着设置", async () => {
  const { m } = setup();
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  assert.equal(meeting.captions, null);
  assert.equal(m.setCaptions(meeting.id, false).captions, false);
  assert.equal(m.get(meeting.id).captions, false);
  // 改标题等不会冲掉这个设置
  assert.equal((await m.open({ title: "会", start: T0 }, null)).meeting.captions, false);
  assert.equal(m.setCaptions(meeting.id, null).captions, null);
  const res = await m.handleHTTP(new Request("https://x/meetings/" + meeting.id, { method: "PATCH", body: JSON.stringify({ captions: true }) }),
    ["meetings", meeting.id], new URL("https://x/meetings/" + meeting.id), null, () => new Response(), () => undefined);
  assert.equal(((await res.json()) as { meeting: { captions: boolean } }).meeting.captions, true);
  const bad = await m.handleHTTP(new Request("https://x/meetings/" + meeting.id, { method: "PATCH", body: JSON.stringify({ captions: "on" }) }),
    ["meetings", meeting.id], new URL("https://x/meetings/" + meeting.id), null, () => new Response(), () => undefined);
  assert.equal(bad.status, 400);
});

test("录音保留：7 天后删除，永久不删", async () => {
  for (const [days, left] of [[7, 0], [-1, 1]] as const) {
    const { m, b } = setup({}, { meetingAudioRetention: days });
    const { meeting } = await m.open({ title: "会", start: T0 }, null);
    await m.addChunk(meeting.id, { session: "s", track: "room", seq: 0, at: T0, start: T0, duration: 1 }, enc.encode("话"), "audio/mp4");
    await m.pump();
    assert.equal(b.m.size, 1);
    // alarm 按最早过期的录音安排；永久保留不安排
    const at = m.nextCleanupAt();
    if (days < 0) assert.equal(at, null);
    else assert.ok(at! > Date.now() + 6 * 86400_000 && at! <= Date.now() + 7 * 86400_000);
    assert.equal(await m.cleanup(Date.now() + 6 * 86400_000), 0);
    await m.cleanup(Date.now() + 8 * 86400_000);
    assert.equal(b.m.size, left);
  }
});

test("导入转写稿：粘贴文字和 docx", async () => {
  const { m, notes } = setup();
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  assert.deepEqual(await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：开始\n[00:00:31] 李四：用新方案" }), { lines: 2 });
  await m.importTranscript(meeting.id, { data: new Uint8Array([1]), name: "a.docx" });
  const e = parseEntries(notes.read({ id: meeting.transcriptId }).content!);
  assert.deepEqual(e.map((x) => x.text), ["开始", "用新方案"]);
  assert.match(notes.read({ id: meeting.transcriptId }).content!, /\*\*张三\*\*：docx 里的话\n$/);
  await assert.rejects(m.importTranscript(meeting.id, { data: new Uint8Array([1]), name: "a.pdf" }), /支持 txt/);
});

test("整理笔记：保留原始记录，时间引用变成链接，再整理不重复原始记录", async () => {
  const { m, notes, calls } = setup();
  const { meeting } = await m.open({ eventKey: "k", title: "周会", start: T0 }, null);
  await assert.rejects(m.enhance(meeting.id, () => undefined, new AbortController().signal), /都是空的/);
  await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：开始\n[00:00:31] 李四：用新方案" });
  const n = notes.read({ id: meeting.noteId });
  await notes.saveMd({ id: n.note.id, path: n.note.path, baseRev: n.note.rev, content: n.content + "- 新方案？\n" }, null);
  const r1 = JSON.parse(await m.enhance(meeting.id, () => undefined, new AbortController().signal));
  assert.equal(r1.sourceHash, await sha256Hex(n.content + "- 新方案？\n"));
  assert.match(calls.prompts[0], /<用户的笔记>\n- 新方案？\n<\/用户的笔记>/);
  assert.match(calls.prompts[0], /\[00:05\] 张三：开始\n\[00:31\] 李四：用新方案/);
  const tr = meeting.transcriptPath!.replace(/\.md$/, "");
  assert.ok(r1.content.includes(`- 用新方案 [[${tr}#^t000031|00:31]]`));
  assert.ok(r1.content.startsWith("---\ntype: 会议\n"));
  assert.ok(r1.content.includes("\n\n# 周会\n\n## 结论"));
  assert.ok(r1.content.endsWith("\n\n> [!note]- 我的原始记录\n> - 新方案？\n"));
  assert.equal(r1.baseRev, n.note.rev + 1);
  // 接受后再整理一次：模型看到的是还原成 [00:31] 的正文，原始记录不变
  await notes.saveMd({ id: n.note.id, path: n.note.path, baseRev: r1.baseRev, content: r1.content }, null);
  const r2 = JSON.parse(await m.enhance(meeting.id, () => undefined, new AbortController().signal));
  assert.match(calls.prompts[1], /- 用新方案 \[00:31\]/);
  assert.doesNotMatch(calls.prompts[1], /原始记录/);
  assert.equal(r2.content.match(/我的原始记录/g).length, 1);
});

test("设置里关了「标出转写稿时间」：纪要不带时间和转写稿链接，提示词也不让模型标时间", async () => {
  const systems: string[] = [];
  const { m, notes } = setup({
    complete: async (system) => { systems.push(system); return "## 结论\n\n- 用新方案 [00:31]\n- 两处 [00:05][00:31]，列表 [00:05, 00:31]\n- 链接 [[会议/转写/a#^t000031|00:31]]。\n- 网址 [00:31](http://x) 和 [[笔记]]\n\n```\n[00:31] 代码里不动\n```"; },
  }, { meetingCitations: false });
  const { meeting } = await m.open({ eventKey: "k", title: "周会", start: T0 }, null);
  await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：开始\n[00:00:31] 李四：用新方案" });
  const r = JSON.parse(await m.enhance(meeting.id, () => undefined, new AbortController().signal));
  assert.ok(r.content.includes("## 结论\n\n- 用新方案\n- 两处，列表\n- 链接。\n- 网址 [00:31](http://x) 和 [[笔记]]\n\n```\n[00:31] 代码里不动\n```"), r.content);
  assert.doesNotMatch(r.content, /#\^t0000/);
  assert.match(systems[0], /纪要里不要标转写稿的时间/);
  assert.doesNotMatch(systems[0], /引用转写稿时在句末标出时间/);
  assert.match(enhancePrompt("en", false), /Don't put transcript times/);
  assert.doesNotMatch(enhancePrompt("en", false), /put the time at the end of the sentence/);
  assert.equal(enhancePrompt("zh", true), enhancePrompt("zh"));
  // 默认开：照旧标时间、链接到转写稿
  assert.equal(noteSettings({}).meetingCitations, true);
  assert.equal(stripCitations("a [1:02:03] b"), "a b");
  // 开着的时候，挨着的两个时间都变成链接
  const entries = parseEntries(insertLines("# 转写\n", [{ ms: 5_000, speaker: "张三", text: "开始" }, { ms: 31_000, speaker: "李四", text: "用新方案" }]));
  assert.equal(linkCitations("两处 [00:05][00:31]", "T", entries), "两处 [[T#^t000005|00:05]][[T#^t000031|00:31]]");
});

test("整理笔记是后台任务：客户端断开也做完、存结果、推送；再连上接着收；接受后清掉", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const pushed: { title: string; body: string; path: string }[] = [];
  const { m, notes } = setup({
    complete: async (_s, _u, emit) => { await gate; emit({ delta: "x" }); return "## 结论\n\n- 好"; },
    notify: (title, body, path) => pushed.push({ title, body, path }),
  });
  const { meeting } = await m.open({ title: "周会", start: T0 }, null);
  await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：开始" });
  const deferred: Promise<unknown>[] = [];
  const job = m.enhanceJob(meeting.id, null, (p) => deferred.push(p));
  assert.equal(m.enhanceJob(meeting.id.toLowerCase(), null, (p) => deferred.push(p)), job, "正在整理：接上同一次");
  assert.equal(deferred.length, 1);
  assert.equal(m.enhanceState(meeting.id).status, "running");
  // 没有客户端在听（锁屏断开了）
  release();
  await Promise.all(deferred);
  const s = m.enhanceState(meeting.id);
  assert.equal(s.status, "done");
  assert.match(s.status === "done" ? s.result.content : "", /## 结论/);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].title, "会议笔记整理好了");
  assert.equal(pushed[0].path, notes.read({ id: meeting.noteId }).note.path);
  m.clearEnhance(meeting.id);
  assert.equal(m.enhanceState(meeting.id).status, "none");

  // 有客户端在听：不推送
  const j2 = m.enhanceJob(meeting.id, null, (p) => deferred.push(p));
  const got: unknown[] = [];
  j2.listeners.add((e) => got.push(e));
  await j2.promise;
  await Promise.all(deferred);
  assert.equal(pushed.length, 1);
  assert.ok(got.length > 0);

  // 取消正在做的：停掉、丢掉，不推送
  m.clearEnhance(meeting.id);
  const j3 = m.enhanceJob(meeting.id, null, (p) => deferred.push(p));
  m.clearEnhance(meeting.id);
  await assert.rejects(j3.promise, /已取消/);
  await Promise.all(deferred);
  assert.equal(pushed.length, 1);
  assert.equal(m.enhanceState(meeting.id).status, "none");
});

test("整理笔记：模型卡住时按时停下报错；取消卡住的那次后再整理是新的一次，不接回旧的", async () => {
  let hang = true;
  const seen: AbortSignal[] = [];
  const { m } = setup({
    complete: (_s, _u, emit, signal) => {
      seen.push(signal);
      if (hang) return new Promise(() => undefined); // 不理会取消
      emit({ delta: "x" });
      return Promise.resolve("## 结论\n\n- 好");
    },
  });
  m.enhanceIdleMs = 50;
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：开始" });
  const deferred: Promise<unknown>[] = [];
  // 卡住：按时停下，状态是失败，带原因
  const j1 = m.enhanceJob(meeting.id, null, (p) => deferred.push(p));
  await assert.rejects(j1.promise, /很久没有回应/);
  await Promise.all(deferred);
  assert.ok(seen[0].aborted, "模型请求也取消了");
  const s = m.enhanceState(meeting.id);
  assert.equal(s.status, "failed");
  assert.match(s.status === "failed" ? s.error : "", /很久没有回应/);
  // 卡住时点取消：马上让位，再整理是新的一次
  m.enhanceIdleMs = 60_000;
  m.clearEnhance(meeting.id);
  const j2 = m.enhanceJob(meeting.id, null, (p) => deferred.push(p));
  m.clearEnhance(meeting.id);
  assert.equal(m.enhanceState(meeting.id).status, "none");
  hang = false;
  const j3 = m.enhanceJob(meeting.id, null, (p) => deferred.push(p));
  assert.notEqual(j3, j2);
  await assert.rejects(j2.promise, /已取消/);
  await j3.promise;
  await Promise.all(deferred);
  assert.equal(m.enhanceState(meeting.id).status, "done", "旧的那次结束时不能把新的一次的结果删掉");
  // 一直有输出的不算卡住；总时长有上限
  m.clearEnhance(meeting.id);
  hang = true;
  m.enhanceTotalMs = 50;
  const j4 = m.enhanceJob(meeting.id, null, (p) => deferred.push(p));
  await assert.rejects(j4.promise, /用时太长/);
});

test("整理笔记：服务重启后还标着进行中的算中断", async () => {
  const { m } = setup({ complete: () => new Promise(() => undefined) });
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：开始" });
  m.enhanceJob(meeting.id, null, () => undefined);
  // 模拟新的对象（内存里没有这次任务）
  (m as unknown as { jobs: Map<string, unknown> }).jobs.clear();
  const s = m.enhanceState(meeting.id);
  assert.equal(s.status, "failed");
});

test("建会议：认得出的参会人写成 [[人]]，再记下涉及的组织；人页的往来记录查得到", async () => {
  const { m, notes } = setup();
  await notes.saveMd({ path: "人/张三.md", baseRev: 0, content: "---\ntype: 人\n组织: \"[[华东机械]]\"\n邮箱: zs@hx-machine.com\n---\n# 张三\n" }, null);
  await notes.saveMd({ path: "组织/华东机械.md", baseRev: 0, content: "---\ntype: 组织\n网站: hx-machine.com\n---\n# 华东机械\n" }, null);
  const { meeting } = await m.open({ eventKey: "cal:E9", title: "方案评审", start: T0, attendees: ["张三", "陈七"], people: [{ name: "张三", email: "zs@hx-machine.com" }, { name: "陈七", email: "chen@other.com" }] }, null);
  const note = notes.read({ id: meeting.noteId }).content!;
  assert.match(note, /\nattendees: \["\[\[张三\]\]", 陈七\]\n组织: \["\[\[华东机械\]\]"\]\n/);
  const hits = (q: string, path: string) => notes.queryPages(q, { path, content: "" }).pages.map((p: { path: string }) => p.path);
  assert.deepEqual(hits("links: this", "人/张三.md"), [meeting.notePath]);
  assert.ok(hits("links: this\ntype: 会议", "组织/华东机械.md").includes(meeting.notePath));
});

test("导入音频：沙盒切段后按时间进转写稿，原文件删掉；接在已有录音后面", async () => {
  const splits: { key: string; name: string; size: number }[] = [];
  let bucket: R2Bucket | null = null;
  const { m, notes, b } = setup({
    splitAudio: async (src, prefix) => {
      splits.push(src);
      const out = [];
      for (const [i, t] of ["导入第一段", "导入第二段"].entries()) {
        const key = `${prefix}${String(i).padStart(5, "0")}`;
        await bucket!.put(key, enc.encode(t));
        out.push({ key, ms: i * 30_000, duration: 30_000, type: "audio/mpeg" });
      }
      return out;
    },
  });
  bucket = b.bucket;
  const { meeting } = await m.open({ title: "访谈", start: T0 }, null);
  // 先录过一段（0～30 秒）
  await m.addChunk(meeting.id, { session: "s1", track: "room", seq: 0, at: T0, start: T0, duration: 30_000 }, enc.encode("现场录音"), "audio/webm");
  await assert.rejects(m.addAudio(meeting.id, "a.pdf", "application/pdf", enc.encode("x"), 1), /支持 mp3/);
  await assert.rejects(m.addAudio(meeting.id, "a.mp3", "", enc.encode("x"), 200 * 1024 * 1024), /超过 100 MB/);
  const r = await m.addAudio(meeting.id, "访谈录音.m4a", "", enc.encode("原始音频"), 12);
  assert.match(r.id, /^imp-/);
  assert.equal(m.get(meeting.id).imports.pending, 1);
  await m.runDue();
  assert.deepEqual(splits.map((x) => [x.name, x.size]), [["访谈录音.m4a", 12]]);
  assert.equal(m.get(meeting.id).imports.pending, 0);
  const tr = notes.read({ id: meeting.transcriptId }).content!;
  assert.deepEqual(parseEntries(tr).map((e) => `${clock(e.ms)} ${e.text}`), ["00:00:00 现场录音", "00:00:31 导入第一段", "00:01:01 导入第二段"]);
  assert.equal(b.m.size, 0); // 原文件和各段都删了（默认转写完就删）
});

test("导入音频：没有沙盒时小文件整个转写，大文件或识别服务不收的格式报错", async () => {
  const { m, notes, calls } = setup({}, { meetings: { audioRetention: 0 } });
  const { meeting } = await m.open({ title: "电话", start: T0 }, null);
  await m.addAudio(meeting.id, "call.mp3", "", enc.encode("整段内容"), 8);
  await m.addAudio(meeting.id, "call.amr", "", enc.encode("x"), 1);
  await m.addAudio(meeting.id, "big.wav", "", enc.encode("x"), 30 * 1024 * 1024);
  await m.runDue();
  assert.equal(calls.transcribe[0].type, "audio/mpeg");
  assert.match(notes.read({ id: meeting.transcriptId }).content!, /整段内容/);
  const v = m.get(meeting.id);
  assert.deepEqual(v.imports.failed.map((f) => f.name), ["call.amr", "big.wav"]);
  assert.match(v.imports.failed[0].error, /沙盒/);
});

test("导入音频：切分失败重试，三次后标失败", async () => {
  let n = 0;
  const { m } = setup({ splitAudio: async () => { n++; throw new Error("读不出这个音频：Invalid data"); } });
  const { meeting } = await m.open({ title: "坏文件", start: T0 }, null);
  await m.addAudio(meeting.id, "bad.mp3", "", enc.encode("x"), 1);
  for (let i = 0; i < 3; i++) {
    await m.runDue();
    (m as unknown as { d: { sql: SqlStorage } }).d.sql.exec("UPDATE meeting_imports SET next_try = 0");
  }
  assert.equal(n, 3);
  assert.deepEqual(m.get(meeting.id).imports, { pending: 0, failed: [{ name: "bad.mp3", error: "读不出这个音频：Invalid data" }] });
});

test("识别纠错：转写按确认过的纠错替换（英文只换整个词），整理纪要时交给模型参考", () => {
  assert.equal(applySpeechFixes("我们讨论了安德瓦和AI网关，MAIL 不变", [{ wrong: "安德瓦", right: "Ardelva" }, { wrong: "AI", right: "A.I." }]), "我们讨论了Ardelva和A.I.网关，MAIL 不变");
  // 长的先换
  assert.equal(applySpeechFixes("安德瓦网关", [{ wrong: "安德", right: "X" }, { wrong: "安德瓦", right: "Ardelva" }]), "Ardelva网关");
  const info = { title: "周会", date: "2026-12-11", time: null, event: null, calendar: null, location: null, attendees: [] };
  assert.match(enhanceUserMessage(info, "", "安德瓦", "zh", [{ wrong: "安德瓦", right: "Ardelva" }]), /<识别纠错>\n安德瓦 → Ardelva\n<\/识别纠错>/);
  assert.doesNotMatch(enhanceUserMessage(info, "", "安德瓦", "zh"), /识别纠错/);
  assert.match(enhancePrompt("zh"), /<识别纠错>/);
});

test("重新打开已有会议时，重建转写稿也发布最终文档版本", async () => {
  const { m, notes, notifications } = setup();
  const { meeting } = await m.open({ title: "进展" }, null);
  await notes.remove({ id: meeting.transcriptId }, null, null);
  const before = notes.seq();
  await m.open({ noteId: meeting.noteId }, null);
  assert.ok(notes.seq() > before);
  assert.equal(notifications.at(-1), notes.seq());
});

test("SSOT 会议不能挂到同名替换文件或较新版本",async()=>{
  const {m,notes}=setup();
  const {note}=await notes.saveMd({path:"测试.md",content:"original"},"A");
  const source={noteId:note.id,expectedRev:note.rev};
  const changed=await notes.saveMd({...note,baseRev:note.rev,content:"changed"},"B");
  await assert.rejects(m.open(source,"A"),/已变化/);
  await notes.remove({id:note.id},changed.note.rev,"B");
  const next=await notes.saveMd({path:note.path,content:"new"},"B");
  await assert.rejects(m.open(source,"A"),/已变化/);
  assert.equal(notes.read({id:next.note.id}).content,"new");
  assert.equal((await m.open({noteId:next.note.id,expectedRev:next.note.rev},"A")).meeting.noteId,next.note.id);
});

test("会议里的识别纠错：转写只换确认过的，整理纪要时确认过的和待确认的都交给模型（中英文）", async () => {
  for (const language of ["zh", "en"] as const) {
    const fixes = [{ wrong: "安德瓦", right: "Ardelva", confirmed: true }, { wrong: "青兰", right: "青岚", confirmed: false }, { wrong: "AI", right: "AI 助理", confirmed: true }];
    const { m, notes, calls } = setup({ speechFixes: () => fixes }, { language });
    const { meeting } = await m.open({ eventKey: "k" + language, title: "周会", start: T0, attendees: ["钟言"] }, null);
    await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：安德瓦 和 青兰 的方案\n[00:00:31] 李四：MAIL 里的 AI 说明" });
    const lines = parseEntries(notes.read({ id: meeting.transcriptId }).content!).map((x) => x.text);
    assert.deepEqual(lines, ["Ardelva 和 青兰 的方案", "MAIL 里的 AI 助理 说明"], language);
    await m.enhance(meeting.id, () => undefined, new AbortController().signal);
    const tag = language === "en" ? "speech_fixes" : "识别纠错";
    assert.match(calls.prompts.at(-1)!, new RegExp(`<${tag}>\\n安德瓦 → Ardelva\\n青兰 → 青岚\\nAI → AI 助理\\n</${tag}>`), language);
  }
  // 没有纠错时不加这一段
  const { m, calls } = setup({ speechFixes: () => [] });
  const { meeting } = await m.open({ eventKey: "none", title: "周会", start: T0 }, null);
  await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：开始" });
  await m.enhance(meeting.id, () => undefined, new AbortController().signal);
  assert.doesNotMatch(calls.prompts.at(-1)!, /识别纠错|speech_fixes/);
});

test("整理笔记：报进度（读了多少转写稿、模型想了多少字、写出来的字），模型在思考时不算没有回应", async () => {
  const { m } = setup({
    complete: async (_s, _u, emit, _signal, onReasoning) => {
      // 先想 0.6 秒（一直在想，没有正文），比「很久没有回应」的时限长，再写
      for (let i = 0; i < 12; i++) { onReasoning?.("想一想"); await new Promise((r) => setTimeout(r, 50)); }
      emit({ delta: "## 结论\n\n" });
      emit({ delta: "- 用新方案" });
      return "## 结论\n\n- 用新方案";
    },
  });
  m.enhanceIdleMs = 400;
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：大家好" });
  const events: StreamEvent[] = [];
  const job = m.enhanceJob(meeting.id, "# 会\n\n- 要点\n", () => undefined);
  // 和 HTTP 接口一样：先补上已有的进度，再接着收
  job.replay((e) => events.push(e));
  job.listeners.add((e) => events.push(e));
  await job.promise;
  const metas = events.filter((e): e is { meta: unknown } => "meta" in e).map((e) => e.meta as { step: string; chars?: number });
  assert.equal(metas[0].step, "reading");
  assert.ok(metas.filter((x) => x.step === "thinking").length >= 2, JSON.stringify(metas));
  assert.ok(metas.every((x, i) => i < 2 || x.step !== "thinking" || (x.chars ?? 0) > (metas[i - 1].chars ?? 0)), "思考的字数越来越多");
  assert.equal(events.filter((e) => "delta" in e).map((e) => (e as { delta: string }).delta).join(""), "## 结论\n\n- 用新方案");
});

test("整理笔记：中途接上的客户端先收到已有的进度和已经写出的字", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { m } = setup({
    complete: async (_s, _u, emit) => { emit({ delta: "已经写的" }); await gate; return "已经写的"; },
  });
  const { meeting } = await m.open({ title: "会", start: T0 }, null);
  await m.importTranscript(meeting.id, { text: "[00:00:05] 张三：大家好" });
  const job = m.enhanceJob(meeting.id, "# 会\n\n- 要点\n", () => undefined);
  await new Promise((r) => setTimeout(r, 20));
  const late: StreamEvent[] = [];
  m.enhanceJob(meeting.id, null, () => undefined).replay((e) => late.push(e));
  const first = (late[0] as { meta: { step: string; transcriptChars: number; lines: number; noteChars: number } }).meta;
  assert.deepEqual({ step: first.step, lines: first.lines, noteChars: first.noteChars }, { step: "reading", lines: 1, noteChars: 4 });
  assert.ok(first.transcriptChars > 0);
  assert.deepEqual(late[1], { delta: "已经写的" });
  release();
  await job.promise;
});

test("超过 100 场会议时 list() 按 <= 80 个绑定参数分批查询，不触发 Durable Object SQLite 参数上限", async () => {
  const { m } = setup();
  for (let i = 0; i < 110; i++) {
    await m.open({ eventKey: `cal:BATCH-${i}`, title: `批量会议 ${i}`, start: T0 + i * 60_000 }, "网页");
  }
  const all = m.list();
  assert.equal(all.length, 110);
  assert.ok(all.every((x) => x.notePath && x.transcriptPath));
});

// MARK: 团队通话的纪要

test("通话纪要：两轨写成真名，停止后等转写做完再整理、保存、分享；补传的录音重新整理", async () => {
  const work: Promise<unknown>[] = [], ready: string[] = [];
  let fail = 0;
  const { m, notes, calls } = setup({
    defer: (p) => { work.push(p); },
    callReady: async (job, result) => { if (fail-- > 0) throw new Error("会话暂时连不上"); ready.push(`${job.call} ${result}`); },
  });
  const now = Date.now(), realNow = Date.now;
  let offset = 0;
  Date.now = () => now + offset;
  const run = async () => { await m.runDue(); await Promise.all(work.splice(0)); };
  try {
    const { meeting } = await m.open({ eventKey: "call:c1", title: "Alice、Bob · 通话纪要", start: now - 60_000, attendees: ["Alice", "Bob"], speakers: { me: "Alice", others: "Bob" } }, null);
    const head = notes.read({ id: meeting.noteId }).content!;
    assert.match(head, /\n共享: 参会人可以查看\n/);
    assert.doesNotMatch(head, /event:/);
    const up = (track: string, seq: number, at: number, text: string) =>
      m.addChunk(meeting.id, { session: "s", track, seq, at, start: now - 60_000, duration: 5_000 }, enc.encode(text), "audio/wav");
    await up("me", 0, now - 60_000, "方案定了吗");
    m.finishCall(meeting.id, { org: "o", channel: "ch", call: "c1", stopped: now, attendees: ["Alice", "Bob", "Carol"] });
    await run();
    assert.deepEqual(ready, [], "刚停止时等最后几段传完");
    await up("others", 0, now - 40_000, "用新方案");
    offset = 9_000;
    fail = 1;
    await run();
    assert.deepEqual(parseEntries(notes.read({ id: meeting.transcriptId }).content!).map((e) => `${e.speaker} ${e.text}`), ["Alice 方案定了吗", "Bob 用新方案"]);
    assert.match(calls.prompts[0], /参会人：Alice、Bob、Carol/);
    assert.match(notes.read({ id: meeting.noteId }).content!, /## 结论/);
    assert.equal(m.enhanceState(meeting.id).status, "none", "直接存进笔记，不留待接受的结果");
    assert.deepEqual(ready, []);
    offset = 20_000;
    await run();
    assert.deepEqual(ready, ["c1 ready"], "通知失败后重试，不重新整理");
    assert.equal(calls.prompts.length, 1);
    m.finishCall(meeting.id, { org: "o", channel: "ch", call: "c1", stopped: now });
    assert.equal(m.nextDueAt(), null, "重复通知没有副作用");
    // 断网后补传的一段
    await up("others", 1, now - 20_000, "下周上线");
    offset = 30_000;
    await run();
    assert.equal(calls.prompts.length, 2);
    assert.match(calls.prompts[1], /下周上线/);
    // 以后在这篇笔记里自己接着录：不自动整理
    await up("me", 9, now + 3600_000, "私下补充");
    offset = 3700_000;
    await run();
    assert.equal(calls.prompts.length, 2);
  } finally { Date.now = realNow; }
});

test("通话纪要：没录到说话内容、一直整理不成，都有结果；用户同时在改笔记时不覆盖", async () => {
  const work: Promise<unknown>[] = [], ready: string[] = [];
  let broken = true, edit: (() => Promise<unknown>) | null = null;
  const { m, notes } = setup({
    defer: (p) => { work.push(p); }, callReady: async (_job, result) => { ready.push(result); },
    complete: async () => { if (broken) throw new Error("模型没有配置"); await edit?.(); edit = null; return "## 结论\n\n- 好"; },
  });
  const now = Date.now(), realNow = Date.now;
  let offset = 0;
  Date.now = () => now + offset;
  const run = async (ms: number) => { offset += ms; await m.runDue(); await Promise.all(work.splice(0)); };
  const speakers = { me: "A", others: "B" };
  const quiet = console.error;
  console.error = () => undefined;
  try {
    const a = (await m.open({ eventKey: "call:a", title: "空", start: now, speakers }, null)).meeting;
    m.finishCall(a.id, { org: "o", channel: "c", call: "a", stopped: now });
    await run(9_000);
    assert.deepEqual(ready.splice(0), ["empty"]);
    const open = async (call: string) => {
      const { meeting } = await m.open({ eventKey: `call:${call}`, title: call, start: now, speakers }, null);
      await m.addChunk(meeting.id, { session: "s", track: "others", seq: 0, at: now, start: now, duration: 1000 }, enc.encode("说话"), "audio/wav");
      m.finishCall(meeting.id, { org: "o", channel: "c", call, stopped: now + offset });
      return meeting;
    };
    const muted = await open("失败");
    assert.equal(m.get(muted.id).chunks.pending, 1, "自己全程静音、只有对方一轨时也看得到进度");
    assert.equal(m.list().find((x) => x.id === muted.id)!.chunks.pending, 1);
    await run(9_000); await run(31_000);
    assert.deepEqual(ready, []);
    await run(61_000);
    assert.deepEqual(ready.splice(0), ["failed"]);
    broken = false;
    const c = await open("同时在改");
    edit = async () => { const n = notes.read({ id: c.noteId }); await notes.saveMd({ id: c.noteId, path: n.note.path, baseRev: n.note.rev, content: n.content + "- 我刚写的\n" }, "网页"); };
    await run(9_000);
    assert.deepEqual(ready, ["ready"]);
    const text = notes.read({ id: c.noteId }).content!;
    assert.match(text, /## 结论/);
    assert.match(text, /> - 我刚写的/);
  } finally { Date.now = realNow; console.error = quiet; }
});
