import { parseTasks, setTaskDate } from "../notes/todo";
import type { Member } from "./spaceTypes";
import { SpaceError } from "./spaceError";

type TaskMeta = { title: string; assignee?: string; due?: string; done?: boolean };
// Plain @name is portable Markdown; use the stable ID for duplicate or spaced names.
export function memberMention(member: Member, people: Member[]): string {
  return "@" + (/^[\p{L}\p{N}_-]+$/u.test(member.name) && people.filter(p => p.name === member.name || p.id === member.name).length === 1
    ? member.name : member.id);
}
const mentions = /(^|\s)@([\p{L}\p{N}_.-]+)(?=\s|$)/gu;

function memberTokens(raw: string) {
  // Mask code while retaining offsets so reassigning never edits a code example.
  return [...raw.replace(/`+[^`]*`+/g, value => " ".repeat(value.length)).matchAll(mentions)];
}

/** The first task line represents the document task; later lines are its checklist. */
export function taskMetadata(text: string, people: Member[], fallback: string) {
  const task = parseTasks(text)[0];
  if (!task) throw new SpaceError("请保留一条 Markdown 待办（- [ ]）", 400);
  const tokens = memberTokens(task.raw);
  if (tokens.length > 1) throw new SpaceError("请选择一位负责人", 400);
  let assignee = fallback;
  if (tokens.length) {
    const token = tokens[0][2];
    const matches = people.filter(p => p.id === token || p.name === token);
    if (matches.length !== 1) throw new SpaceError("请选择有编辑权限的负责人", 400);
    assignee = matches[0].id;
  }
  return { assignee, due: task.due ?? "", done: task.done };
}

/** Expose legacy task properties in the same editor without writing on read. */
export function taskDocument(text: string, item: TaskMeta, people: Member[], legacy = false): string {
  if (!legacy && parseTasks(text).length) return text;
  const member = people.find(p => p.id === item.assignee);
  let line = `- [${item.done ? "x" : " "}] ${item.title.split("/").at(-1)!.replace(/\r?\n/g, " ")}`;
  if (member) line += " " + memberMention(member, people);
  if (item.due) line = setTaskDate(line, "due", item.due);
  return line + (text ? "\n\n" + text : "");
}

/** Keep legacy API clients and reassignment flows consistent with the body. */
export function updateTaskDocument(text: string, item: TaskMeta, people: Member[]): string {
  const md = taskDocument(text, item, people);
  const task = parseTasks(md)[0];
  const lines = md.split("\n");
  let line = task.raw;
  for (const token of memberTokens(line).reverse())
    line = line.slice(0, token.index! + token[1].length) + line.slice(token.index! + token[0].length);
  line = line.trimEnd().replace(/^(\s*(?:[-*+]|\d+[.)]) \[).(\])/, `$1${item.done ? "x" : " "}$2`);
  line = setTaskDate(line, "due", item.due || null);
  const member = people.find(p => p.id === item.assignee);
  if (member) line = line.replace(/^(\s*(?:[-*+]|\d+[.)]) \[.\])/, "$1 " + memberMention(member, people));
  lines[task.line] = line;
  return lines.join("\n");
}
