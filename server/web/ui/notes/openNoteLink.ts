// 网页上点了回复里的 [[笔记]] / [[笔记#标题]]：找到那篇打开（带标题的跳过去）；
// 刚由助理新建、本地列表里还没有时先刷新一次笔记列表；还是找不到就提示。
import { navigate } from "wouter/use-browser-location";
import { baseName, resolveLink, useNotes, type NoteMeta } from "../../lib/notes";
import { floatTip } from "../../lib/pdfExports";
import { t } from "../../lib/i18n";
import { setPendingSub } from "./Templates";

function find(target: string): NoteMeta | undefined {
  const all = Object.values(useNotes.getState().notes).filter((n) => !n.deleted);
  const hit = resolveLink(target, all.filter((n) => n.kind === "md").map((n) => n.path));
  if (hit) return all.find((n) => n.path === hit);
  // 附件：按路径或文件名
  const name = target.split("/").pop()!.toLowerCase();
  return all.find((n) => n.kind === "file" && (n.path === target || baseName(n.path).toLowerCase() === name || n.path.split("/").pop()!.toLowerCase() === name));
}

export async function openNoteLink(full: string) {
  const hash = full.indexOf("#");
  const target = (hash >= 0 ? full.slice(0, hash) : full).trim();
  const sub = hash >= 0 ? full.slice(hash + 1).trim() : "";
  if (!target) return;
  let n = find(target);
  if (!n) {
    await useNotes.getState().refresh().catch(() => undefined);
    n = find(target);
  }
  if (!n) { floatTip(t("找不到「{name}」", { name: target }), undefined, true); return; }
  if (sub && n.kind === "md") setPendingSub(n.id, sub);
  navigate(`/notes/${n.id}`);
}
