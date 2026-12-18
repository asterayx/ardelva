import { FOLDER_NAMES } from "./lang";
import { baseName, parentDir, parseLinks, pathKey } from "./paths";
import { listedTasks, toggleTask } from "./todo";

export const mailLists = [FOLDER_NAMES.zh.mailTodo, FOLDER_NAMES.en.mailTodo];

// Triage writes a localized list and an explicit link to a sibling detail.
// A hand-written task in that list, or a "details" link elsewhere, stays a todo.
export function mailTaskTarget(path: string, text: string) {
  if (!mailLists.some(name => pathKey(name) === pathKey(baseName(path)))) return;
  return parseLinks(text).find(l => /^(详情|details)$/i.test(l.alias?.trim() ?? "") &&
    pathKey(parentDir(l.target)) === pathKey(parentDir(path)))?.target;
}

export function finishMailTasks(path: string, content: string, deleted: string, today: string) {
  const lines = content.split("\n");
  for (const task of listedTasks(content)) {
    if (task.status !== " " && task.status !== "/") continue;
    const target = mailTaskTarget(path, task.text);
    if (!target || pathKey(target.replace(/\.md$/i, "")) !== pathKey(deleted.replace(/\.md$/i, ""))) continue;
    const done = toggleTask(lines[task.line], 0, today);
    if (done) lines[task.line] = done.text;
  }
  return lines.join("\n");
}
