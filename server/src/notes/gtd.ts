import { parseTaskLine, parseTasks } from "./todo";
import { NoteError } from "./errors";
export const stages = ["inbox", "next", "waiting", "someday", "reference"] as const;
export type Stage = (typeof stages)[number];
const tag = /(^|\s)#gtd\/(inbox|next|waiting|someday|reference)(?=\s|$)/g;
export const stageOf = (raw: string) =>
  raw.match(/(?:^|\s)#gtd\/(inbox|next|waiting|someday|reference)(?=\s|$)/)?.[1] as Stage | undefined;
export type Action = {
  id?: string;
  line?: number;
  raw?: string;
  stage?: Stage;
  block: string;
  text?: string;
  inbox?: string;
  captured?: string;
  deadline?: string;
  remind?: string;
  follow?: string;
  estimate?: string;
  project?: string;
  context?: string;
  energy?: string;
  owner?: string;
};
const attrs = ["deadline", "remind", "follow", "estimate", "context", "energy", "owner"] as const;
export function details(raw: string) {
  const fields = Object.fromEntries(attrs.map((k) => [k, new RegExp("@" + k + "\\(([^()]+)\\)").exec(raw)?.[1] ?? ""]));
  return { ...fields, project: /@project\(\[\[([^\]]+)\]\]\)/.exec(raw)?.[1] ?? "" } as Record<
    (typeof attrs)[number] | "project",
    string
  >;
}
export function inboxPath(a: Action) {
  const path = a.inbox ?? "Inbox.md";
  if (!/^[^\\:*?"<>|\x00-\x1f]+\.md$/i.test(path) || path.split("/").some((s) => !s || s.startsWith(".")))
    throw new NoteError("无效的收件箱路径");
  return path;
}
export function organize(md: string, a: Action) {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(a.block) || (a.stage !== undefined && !stages.includes(a.stage)))
    throw new NoteError("待办分类或标识无效");
  const lines = md.split("\n");
  const tasks = parseTasks(md);
  if (!a.id) {
    const text = String(a.text ?? "")
      .replace(/[\r\n]+/g, " ")
      .trim();
    if (!text || /\s\^[\w-]+$/.test(text)) throw new NoteError("请检查待办内容");
    const captured = a.captured;
    if (
      captured &&
      (typeof captured !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(captured) ||
        !Number.isFinite(Date.parse(captured)))
    )
      throw new NoteError("无效日期");
    const line =
      "- [ ] " + text.replace(tag, "").trim() + (captured ? " @captured(" + captured + ")" : "") + " #gtd/inbox ^" + a.block;
    const old = tasks.find((t) => t.blockId === a.block);
    if (old?.raw === line) return md;
    if (old) throw new NoteError("重复的待办标识", 409);
    const next = md + (md && !md.endsWith("\n") ? "\n" : "") + line + "\n";
    if (!parseTasks(next).some((t) => t.blockId === a.block)) throw new NoteError("请检查收件箱中的 Markdown");
    return next;
  }
  const matches = tasks.filter((t) => t.raw === a.raw);
  const hit = matches.find((t) => t.line === a.line) ?? (matches.length === 1 ? matches[0] : null);
  if (!hit || tasks.some((t) => t !== hit && t.blockId === (hit.blockId || a.block)))
    throw new NoteError("待办已变化或标识重复，请刷新", 409);
  let raw = hit.raw.replace(/\s\^[A-Za-z0-9-]+\s*$/, "");
  if (a.stage) raw = raw.replace(tag, "").trimEnd() + " #gtd/" + a.stage;
  for (const key of [...attrs, "project"] as const) {
    const value = a[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || /[\r\n()\[\]]/.test(value) || value.length > 180) throw new NoteError("请检查待办属性");
    if (value && (key === "deadline" || key === "remind") && !Number.isFinite(Date.parse(value.split("|")[0])))
      throw new NoteError("无效日期");
    raw = raw.replace(new RegExp("\\s@" + key + "\\([^()]*\\)", "g"), "");
    if (value) raw += " @" + key + "(" + (key === "project" ? "[[" + value + "]]" : value) + ")";
  }
  lines[hit.line] = raw.trimEnd() + " ^" + (hit.blockId || a.block) + (lines[hit.line].endsWith("\r") ? "\r" : "");
  if (!parseTaskLine(lines[hit.line])) throw new NoteError("请检查待办内容");
  return lines.join("\n");
}
