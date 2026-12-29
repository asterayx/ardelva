// 会议笔记用到的纯函数：转写稿的行格式、按时间插入、导入的转写文件解析、整理笔记时把 [03:12] 换成指向转写稿的链接。
// 转写稿每段一行（段之间空一行，各自是一个段落，可以用块 ID 引用）：
//   **[00:03:12] 我**：这一段说的话 ^t000312
// 时间是从这场会议第一次开始录音算起的偏移；导入的转写稿用它自己的时间。

import { splitFrontmatterBlock } from "../notes/properties";

export interface TranscriptLine {
  /// 从会议开始算起的毫秒；没有时间为 null
  ms: number | null;
  speaker: string | null;
  text: string;
}

export interface TranscriptEntry {
  ms: number;
  id: string | null;
  line: number;
  speaker: string | null;
  text: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

/// 00:03:12
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

/// 03:12；一小时以上 1:03:12
export function shortClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  return h ? `${h}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

export const blockIdFor = (ms: number) => `t${clock(ms).replace(/:/g, "")}`;

const ENTRY = /^\*\*\[(\d+):(\d{2}):(\d{2})\](?:[ \t]+([^*\n]*?))?\*\*[:：]?[ \t]*(.*?)(?:[ \t]+\^([A-Za-z0-9-]+))?[ \t]*$/;
const PLAIN = /^\*\*([^*\n\[]+?)\*\*[:：][ \t]*(.*)$/;

/// 转写稿里带时间的行
export function parseEntries(md: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  md.split("\n").forEach((raw, i) => {
    const m = ENTRY.exec(raw);
    if (!m) return;
    out.push({ ms: ((+m[1]) * 3600 + (+m[2]) * 60 + (+m[3])) * 1000, id: m[6] ?? null, line: i, speaker: m[4]?.trim() || null, text: m[5] });
  });
  return out;
}

/// 冒号跟着说的话走：有中日韩文字用全角「：」，英文等用「: 」（解析时两种都认）
const colonFor = (s: string) => (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s) ? "：" : ": ");

/// 一行转写稿；id 为空时不带块 ID
export function formatLine(l: TranscriptLine, id: string | null): string {
  const text = l.text.replace(/\s*\n\s*/g, " ").trim();
  const colon = colonFor((l.speaker ?? "") + text);
  if (l.ms == null) return l.speaker ? `**${l.speaker}**${colon}${text}` : text;
  return `**[${clock(l.ms)}]${l.speaker ? ` ${l.speaker}` : ""}**${colon}${text}${id ? ` ^${id}` : ""}`;
}

/// 把几行按时间插进转写稿：放在时间不晚于它的最后一行后面（录音分段可能乱序到达；用户改过的地方不动）。
/// 没有时间的行接在最后
export function insertLines(md: string, add: TranscriptLine[]): string {
  const used = new Set(parseEntries(md).map((e) => e.id).filter(Boolean) as string[]);
  const lines = md.replace(/\s+$/, "").split("\n");
  for (const l of add) {
    if (!l.text.trim()) continue;
    let id: string | null = null;
    if (l.ms != null) {
      const base = blockIdFor(l.ms);
      id = base;
      for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
      used.add(id);
    }
    const text = formatLine(l, id);
    const entries = l.ms != null ? parseEntries(lines.join("\n")) : [];
    const after = entries.filter((e) => e.ms <= l.ms!).pop();
    if (after) {
      // 跳过紧跟在这一行后面、属于同一段的续行
      let j = after.line + 1;
      while (j < lines.length && lines[j].trim() && !ENTRY.test(lines[j])) j++;
      lines.splice(j, 0, "", text);
    } else if (entries.length) lines.splice(entries[0].line, 0, text, "");
    else lines.push("", text);
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}

/// 转写失败时写进转写稿的那行（「（这一段没能转写：…）」）
const FAILED_TEXT = /^[（(](这一段没能转写|This segment couldn't be transcribed)/;
export const failedLineText = (lang: "zh" | "en", error: string) =>
  lang === "en" ? `(This segment couldn't be transcribed: ${error.slice(0, 120)})` : `（这一段没能转写：${error.slice(0, 120)}）`;

/// 重新转写前去掉这几段（按开始时间，秒）之前写下的「没能转写」那行，转写好了换成真正的文字
export function dropFailedLines(md: string, ms: number[]): string {
  const secs = new Set(ms.map((x) => Math.floor(x / 1000)));
  const drop = new Set(parseEntries(md).filter((e) => secs.has(e.ms / 1000) && FAILED_TEXT.test(e.text.trim())).map((e) => e.line));
  if (!drop.size) return md;
  const lines = md.split("\n");
  return lines.filter((_, i) => !drop.has(i)).join("\n").replace(/\n{3,}/g, "\n\n");
}

// MARK: 导入

const TS = String.raw`(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,]\d{1,3})?`;
const toMs = (h: string | undefined, m: string, s: string) => ((+(h ?? 0)) * 3600 + (+m) * 60 + (+s)) * 1000;

/// 导入的转写：WebVTT、SRT，或者各家会议软件导出的文字（飞书、腾讯会议、Zoom、Teams 常见的几种写法）
export function parseImport(input: string): TranscriptLine[] {
  const text = input.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const cue = new RegExp(String.raw`^${TS}\s*-->\s*${TS}`);
  if (/^WEBVTT/.test(text) || /^\d+\n\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/m.test(text)) return parseCues(text, cue);
  return parseText(text);
}

function parseCues(text: string, cue: RegExp): TranscriptLine[] {
  const out: TranscriptLine[] = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const i = lines.findIndex((l) => cue.test(l));
    if (i < 0) continue;
    const m = cue.exec(lines[i])!;
    const ms = toMs(m[1], m[2], m[3]);
    let speaker: string | null = null;
    const body = lines.slice(i + 1).map((l) => {
      const v = /^<v(?:\.[^ >]*)?\s+([^>]+)>(.*)$/.exec(l);
      if (v) { speaker = v[1].trim(); l = v[2]; }
      return l.replace(/<\/?[^>]+>/g, "");
    }).join(" ").trim();
    if (!body) continue;
    let s = speaker as string | null, t = body;
    if (!s) { const sp = speakerPrefix(body); if (sp) { s = sp.speaker; t = sp.text; } }
    const prev = out[out.length - 1];
    // 同一人连续的字幕合成一段（字幕常把一句话切成好几条）
    if (prev && prev.speaker === s && s && prev.ms != null && ms - prev.ms < 60_000 && prev.text.length < 400) prev.text += ` ${t}`;
    else out.push({ ms, speaker: s, text: t });
  }
  return out;
}

/// 「张三：内容」「张三: 内容」（名字不长、不含句子标点）
function speakerPrefix(s: string): { speaker: string; text: string } | null {
  const m = /^([^\s:：,，。.!?！？]{1,20}(?: [^\s:：,，。.!?！？]{1,20})?)[:：]\s*(.+)$/.exec(s);
  return m && !/^\d+$/.test(m[1]) && !/^https?$/i.test(m[1]) ? { speaker: m[1], text: m[2] } : null;
}

function parseText(text: string): TranscriptLine[] {
  const out: TranscriptLine[] = [];
  // 「[00:01:23] 张三：内容」「00:01:23 张三: 内容」「张三 00:01:23」（下一行是内容）「张三(00:01:23): 内容」「说话人 1  01:23」
  const inline = new RegExp(String.raw`^\[?${TS}\]?\s+(?:([^:：\n]{1,30}?)\s*[:：]\s*)?(.+)$`);
  const header = new RegExp(String.raw`^(.{1,30}?)\s*[(（\[]?${TS}[)）\]]?\s*[:：]?\s*(.*)$`);
  let cur: TranscriptLine | null = null;
  const flush = () => { if (cur && cur.text.trim()) out.push(cur); cur = null; };
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    let m = inline.exec(l);
    if (m) {
      flush();
      cur = { ms: toMs(m[1], m[2], m[3]), speaker: m[4]?.trim() || null, text: m[5].trim() };
      if (!cur.speaker) { const sp = speakerPrefix(cur.text); if (sp) { cur.speaker = sp.speaker; cur.text = sp.text; } }
      continue;
    }
    m = header.exec(l);
    if (m && !/[。.!?！？]/.test(m[1]) && !/[:：]/.test(m[1])) {
      flush();
      cur = { ms: toMs(m[2], m[3], m[4]), speaker: m[1].trim() || null, text: m[5].trim() };
      continue;
    }
    const sp = speakerPrefix(l);
    if (sp) { flush(); cur = { ms: null, speaker: sp.speaker, text: sp.text }; continue; }
    if (cur) cur.text += (cur.text ? " " : "") + l;
    else cur = { ms: null, speaker: null, text: l };
    if (!cur.speaker && cur.ms == null) flush(); // 没有说话人和时间的一行就是一段
  }
  flush();
  return out;
}

// MARK: 整理笔记

export const ORIGINAL_CALLOUT = "> [!note]- 我的原始记录";
/// 英文账号写的折叠块标题；拆分时两种都认
export const ORIGINAL_CALLOUT_EN = "> [!note]- My original notes";

/// 把笔记分成：frontmatter、正文、结尾「我的原始记录」折叠块（没有为 null）
export function splitMeetingNote(md: string): { fm: string; body: string; original: string | null } {
  const f = splitFrontmatterBlock(md);
  const fm = f ? md.slice(0, f.end) : "";
  const rest = md.slice(fm.length);
  const i = Math.max(rest.lastIndexOf(ORIGINAL_CALLOUT), rest.lastIndexOf(ORIGINAL_CALLOUT_EN));
  if (i >= 0 && (i === 0 || rest[i - 1] === "\n")) {
    const tail = rest.slice(i).split("\n");
    let n = 1;
    while (n < tail.length && tail[n].startsWith(">")) n++;
    if (tail.slice(n).every((l) => !l.trim())) return { fm, body: rest.slice(0, i).replace(/\s+$/, ""), original: tail.slice(0, n).join("\n") };
  }
  return { fm, body: rest.replace(/\s+$/, ""), original: null };
}

/// 去掉开头的 # 标题
export function stripTitle(body: string): { title: string | null; rest: string } {
  const m = /^\s*#[ \t]+(.+)\n?/.exec(body);
  return m ? { title: m[1].trim(), rest: body.slice(m[0].length).replace(/^\s*\n/, "") } : { title: null, rest: body.replace(/^\s*\n/, "") };
}

export function originalCallout(notes: string, lang: "zh" | "en" = "zh"): string {
  const lines = notes.replace(/\s+$/, "").split("\n").map((l) => (l ? `> ${l}` : ">"));
  return [lang === "en" ? ORIGINAL_CALLOUT_EN : ORIGINAL_CALLOUT, ...lines].join("\n");
}

const EN_CITE = "- When citing the transcript, put the time at the end of the sentence in square brackets, as in the transcript, e.g. [03:12]. At most one or two times per point.";
const ZH_CITE = "- 引用转写稿时在句末标出时间，格式是方括号里的时间，和转写稿一样，例如 [03:12]。每个要点最多标一两个时间。";
const EN_NO_CITE = "- Don't put transcript times (like [03:12]) in the minutes.";
const ZH_NO_CITE = "- 纪要里不要标转写稿的时间（例如 [03:12]）。";

/// 去掉纪要里的转写稿时间：[03:12]、[03:12][05:40]、[03:12, 05:40] 和链接成的 [[转写稿#^id|03:12]]，连同前面的空格。
/// 代码块里的不动。
export function stripCitations(md: string): string {
  const time = String.raw`(?:\d{1,2}:)?\d{1,2}:\d{2}`;
  const one = String.raw`(?:\[\[[^\]|\n]*#\^[\w-]+\|${time}\]\]|(?<![\[\w])\[${time}(?:\s*[,，、]\s*${time})*\](?![(\]]))`;
  const run = new RegExp(String.raw`[ \t]*(?:${one})(?:[ \t]*(?:${one}))*`, "g");
  let fence = false;
  return md.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return line; }
    return fence ? line : line.replace(run, "");
  }).join("\n");
}

/// 正文里的 [03:12] / [1:03:12] / [00:03:12] 换成指向转写稿那一段的链接（取不晚于这个时间的最后一段）
export function linkCitations(body: string, target: string, entries: TranscriptEntry[]): string {
  const timed = entries.filter((e) => e.id).sort((a, b) => a.ms - b.ms);
  if (!timed.length) return body;
  return body.replace(/(?<![\[\w])\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\](?![(\]])/g, (all, h, m, s) => {
    const ms = toMs(h, m, s);
    let hit = timed[0];
    for (const e of timed) { if (e.ms <= ms) hit = e; else break; }
    // 转写稿里没有这个时间附近的内容（模型写错了）：不链接
    if (hit.ms > ms + 30_000 || ms > timed[timed.length - 1].ms + 300_000) return all;
    return `[[${target}#^${hit.id}|${shortClock(ms)}]]`;
  });
}

/// 给模型看的转写稿：[03:12] 我：……
export function transcriptForPrompt(entries: TranscriptEntry[], md: string): string {
  if (entries.length) return entries.map((e) => `[${shortClock(e.ms)}] ${e.speaker ? `${e.speaker}：` : ""}${e.text}`).join("\n");
  const f = splitFrontmatterBlock(md);
  return (f ? md.slice(f.end) : md).trim();
}

const yamlStr = (s: string) => JSON.stringify(s);
const yamlList = (xs: string[]) => `[${xs.map((x) => (/^[\p{L}\p{N}_ .@-]+$/u.test(x) && !/^[-\d ]/.test(x) ? x.trim() : yamlStr(x))).join(", ")}]`;

export interface MeetingInfo {
  title: string;
  date: string;
  time: string | null;
  event: string | null;
  calendar: string | null;
  location: string | null;
  attendees: string[];
  /// 这个会议录音时显示不显示实时字幕；没有时跟着设置
  captions?: boolean;
  /// 团队通话的纪要：两轨在转写稿里写成谁（没有时是「我」「对方」）。整理好后自动只读分享给参会人
  speakers?: { me: string; others: string };
}

/// lang：写进笔记用的语言（英文账号：type: Meeting、tags: [meeting]）
/// orgs：参会人所属的组织（[[链接]]），有时写进属性「组织」
export function meetingNoteContent(i: MeetingInfo, transcriptLink: string, lang: "zh" | "en" = "zh", orgs: string[] = []): string {
  const en = lang === "en";
  const fm = [
    "---", en ? "type: Meeting" : "type: 会议", `date: ${i.date}`,
    ...(i.time ? [`time: ${yamlStr(i.time)}`] : []),
    ...(i.event ? [`event: ${yamlStr(i.event)}`] : []),
    ...(i.calendar ? [`calendar: ${yamlStr(i.calendar)}`] : []),
    ...(i.location ? [`location: ${yamlStr(i.location)}`] : []),
    `attendees: ${yamlList(i.attendees)}`,
    ...(orgs.length ? [`${en ? "organization" : "组织"}: ${yamlList(orgs)}`] : []),
    `transcript: ${yamlStr(`[[${transcriptLink}]]`)}`,
    ...(i.speakers ? [en ? "shared: Call participants can view" : "共享: 参会人可以查看"] : []),
    en ? "tags: [meeting]" : "tags: [会议]", "---",
  ];
  return `${fm.join("\n")}\n\n# ${i.title}\n\n`;
}

/// 转写稿开头说明那一行的前缀（整理纪要时去掉这一行；两种语言都认）
export const TRANSCRIPT_INTRO = /^[\s\S]*?\n> (?:会议笔记：|Meeting notes: ).*\n/;
/// 「我」（麦克风）和「对方」（共享的会议声音）在转写稿里的名字
export const speakerNames = (lang: "zh" | "en" = "zh") => (lang === "en" ? { me: "Me", others: "Others" } : { me: "我", others: "对方" });

export function transcriptNoteContent(i: MeetingInfo, meetingLink: string, lang: "zh" | "en" = "zh"): string {
  const who = i.speakers ?? speakerNames(lang);
  if (lang === "en") {
    return `---\ntype: Meeting transcript\ndate: ${i.date}\nmeeting: ${yamlStr(`[[${meetingLink}]]`)}\ntags: [meeting-transcript]\n---\n\n# ${i.title} · Transcript\n\n` +
      `> Meeting notes: [[${meetingLink}]]. While recording, a segment is transcribed every 30 seconds; "${who.me}" is the microphone, "${who.others}" is the shared meeting audio.\n`;
  }
  return `---\ntype: 会议转写\ndate: ${i.date}\nmeeting: ${yamlStr(`[[${meetingLink}]]`)}\ntags: [会议转写]\n---\n\n# ${i.title} · 转写\n\n` +
    `> 会议笔记：[[${meetingLink}]]。录音时每 30 秒转写一段；「${who.me}」是麦克风，「${who.others}」是${i.speakers ? "通话里其他人的声音" : "共享的会议声音"}。\n`;
}

export function enhancePrompt(lang: "zh" | "en" = "zh", citations = true): string {
  // 设置里关了「标出转写稿时间」：不让模型标时间（写了也会被 stripCitations 去掉）
  if (!citations) return enhancePrompt(lang).replace(lang === "en" ? EN_CITE : ZH_CITE, lang === "en" ? EN_NO_CITE : ZH_NO_CITE);
  if (lang === "en") return `You are a meeting-minutes assistant. During the meeting the user jotted down some notes, and there is also a transcript of the meeting. Turn the user's notes into complete meeting minutes.

Principles:
- Keep every point the user wrote (you may fix typos, complete half sentences, move it into a suitable section), and add details and context from the transcript around it. What the user wrote down is what they consider important: use it as the backbone.
- Also add important things from the transcript the user didn't write down (decisions, numbers, assignments, deadlines, risks, disagreements).
- Only write what is in the transcript and notes; don't make things up. Where the transcript is inaudible, obviously misrecognized or contradictory, write "(unclear in the recording)" instead of guessing.
- <speech_fixes>, when given, lists words speech recognition is known to get wrong, as "misrecognized → correct". Where the transcript has the misrecognized form or something that sounds like it, write the correct form; don't treat it as unclear.
- When citing the transcript, put the time at the end of the sentence in square brackets, as in the transcript, e.g. [03:12]. At most one or two times per point.
- Write action items as a task list: "- [ ] Owner: task"; if a date was mentioned, append " 📅 YYYY-MM-DD" (work out the actual date from the meeting date); don't add a date if none was mentioned. Leave out the owner if it's unclear.
- With notes but no transcript, only organize the notes; don't add facts that aren't in them.
- If the user's notes are nearly empty, use this structure: ## Agenda, ## Discussion, ## Decisions, ## Action items (omit a section with nothing in it). If the user's notes have their own structure, keep it.
- Write in English (if the transcript and notes are mainly in another language, use that language), concisely, with Markdown headings and lists; no tables unless the notes already have them.

Output only the minutes: no frontmatter, no top-level heading (# Title), no opening line like "Here are the minutes" and no closing remarks.`;
  return `你是会议纪要助手。用户开会时随手记了一些笔记，同时有会议的转写稿。你要把用户的笔记整理成一份完整的会议纪要。

原则：
- 用户写下的每一条都要保留（可以改正错别字、补全半句话、调整到合适的小节里），在它周围补充转写稿里的细节和上下文。用户记下的就是他认为重要的，以它为主线。
- 转写稿里重要但用户没记的（决定、数字、分工、截止时间、风险、分歧），也要补上。
- 只写转写稿和笔记里有的内容，不要编造。转写稿里听不清、明显识别错、或者前后矛盾的地方，写「（录音里没听清）」，不要猜。
- 给了 <识别纠错> 时，里面是用户纠正过的语音识别错误（「识别错的写法 → 正确写法」）：转写稿里出现左边的写法或读音相近的写法时，按右边的正确写法写，不要当成没听清。
- 引用转写稿时在句末标出时间，格式是方括号里的时间，和转写稿一样，例如 [03:12]。每个要点最多标一两个时间。
- 待办写成任务列表：「- [ ] 负责人：事情」，会上说了日期的在后面加「 📅 YYYY-MM-DD」（按会议日期推算出具体日期），没说日期的不要加。负责人不明确的不写负责人。
- 只有笔记没有转写稿时，只整理笔记，不添加笔记里没有的事实。
- 用户的笔记几乎是空的时候，按这个结构写：## 议题、## 讨论、## 结论、## 待办（某一节没有内容就省略）。用户的笔记有自己的结构时，沿用他的结构。
- 用中文写（转写稿和笔记主要是别的语言时，用那种语言），简洁，用 Markdown 的标题、列表；不要表格，除非笔记里本来就有。

只输出纪要正文：不要 frontmatter，不要一级标题（# 标题），不要「以下是纪要」之类的开场白和结尾说明。`;
}

export { applySpeechFixes, type SpeechFixRef } from "./speechFixes";
import type { SpeechFixRef } from "./speechFixes";

/// 整理纪要时交给模型的识别纠错（确认过的和待确认的都给，让它把谐音、近似的错误也按正确写法写）
function fixesBlock(fixes: SpeechFixRef[], lang: "zh" | "en"): string {
  if (!fixes.length) return "";
  const list = fixes.map((f) => `${f.wrong} → ${f.right}`).join("\n");
  return lang === "en" ? `\n\n<speech_fixes>\n${list}\n</speech_fixes>` : `\n\n<识别纠错>\n${list}\n</识别纠错>`;
}

export function enhanceUserMessage(i: MeetingInfo, notes: string, transcript: string, lang: "zh" | "en" = "zh", fixes: SpeechFixRef[] = []): string {
  if (lang === "en") {
    const head = [`Meeting: ${i.title}`, `Date: ${i.date}${i.time ? ` ${i.time}` : ""}`];
    if (i.attendees.length) head.push(`Attendees: ${i.attendees.join(", ")}`);
    if (i.location) head.push(`Location: ${i.location}`);
    return `${head.join("\n")}\n\n<user_notes>\n${notes.trim() || "(none)"}\n</user_notes>\n\n<transcript>\n${transcript.trim() || "(no transcript)"}\n</transcript>${fixesBlock(fixes, lang)}`;
  }
  const head = [`会议：${i.title}`, `日期：${i.date}${i.time ? ` ${i.time}` : ""}`];
  if (i.attendees.length) head.push(`参会人：${i.attendees.join("、")}`);
  if (i.location) head.push(`地点：${i.location}`);
  return `${head.join("\n")}\n\n<用户的笔记>\n${notes.trim() || "（没有记）"}\n</用户的笔记>\n\n<转写稿>\n${transcript.trim() || "（没有转写稿）"}\n</转写稿>${fixesBlock(fixes, lang)}`;
}

// MARK: 去掉漏进麦克风的对方说话

// 外放开会时，扬声器里对方的声音会被麦克风再录一遍，记成「我」说的。会议软件（飞书、腾讯会议、Zoom…）
// 自己开着系统的回声消除时，录音助手就开不了（macOS 报 -10875），所以在转写后按文字去掉：
// 「我」这一段里，和同一时间「对方」说的话大部分重合的句子，是回声。

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/// 比较用的词：中日韩文字按相邻两个字，其他按单词（小写）
function echoTokens(s: string): string[] {
  const out: string[] = [];
  for (const [w] of s.toLowerCase().matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}]+/gu)) {
    if (!CJK.test(w)) out.push(w);
    else if (w.length === 1) out.push(w);
    else for (let i = 0; i + 1 < w.length; i++) out.push(w.slice(i, i + 2));
  }
  return out;
}

/// 至少这么多个词才判断（太短的「好的」「对」两边都常说，不能算回声）
const ECHO_MIN_TOKENS = 3;
/// 一句里这么多的词在对方的话里出现过，就算回声
const ECHO_RATIO = 0.6;

/// 从「我」这一段的文字里去掉对方说话的回声；对方的话是同一时间（前后各留几秒）转写出来的文字
export function removeEcho(mine: string, others: string): string {
  const ref = new Set(echoTokens(others));
  if (!ref.size) return mine;
  // 按句子、逗号切开，分隔符跟在前一句后面
  const parts = mine.split(/([。！？!?；;，,、…]+\s*|\.\s+|\n+)/);
  const clauses: { text: string; n: number; echo: boolean }[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const text = parts[i] + (parts[i + 1] ?? "");
    const t = echoTokens(parts[i]);
    const hit = t.filter((x) => ref.has(x)).length;
    clauses.push({ text, n: t.length, echo: t.length >= ECHO_MIN_TOKENS && hit / t.length >= ECHO_RATIO });
  }
  // 太短、判断不了的一句：前后（最近的能判断的句子）都是回声时也算回声
  const decided = clauses.map((c, i) => ({ c, i })).filter(({ c }) => c.n >= ECHO_MIN_TOKENS);
  for (const [i, c] of clauses.entries()) {
    if (c.n >= ECHO_MIN_TOKENS || !c.n) continue;
    const before = decided.filter((d) => d.i < i).at(-1)?.c;
    const after = decided.find((d) => d.i > i)?.c;
    c.echo = (before?.echo ?? true) && (after?.echo ?? true) && !!(before || after);
  }
  if (!clauses.some((c) => c.echo)) return mine;
  const kept = clauses.filter((c) => !c.echo && c.n).map((c) => c.text).join("");
  return kept.replace(/^[\s。！？!?；;，,、….]+/, "").trim();
}
