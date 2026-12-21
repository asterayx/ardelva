import { excerptOf } from "../notes/pages";
import { noteProps, noteType } from "../notes/pagetypes";
import { linkKey, parseLinks, parseTags } from "../notes/paths";
import { listedTasks } from "../notes/todo";
import { documentName, type ItemKind, type FolderIndex } from "./spaceTypes";

type Row = {
  id: string;
  rev: number;
  title: string;
  kind: ItemKind;
  modified: number;
  created: number;
  text: string;
};

// Pages and tasks share one projection. Never index attachments, table records,
// comments, historical versions, or documents hidden from the requesting actor.
export function folderIndex(db: SqlStorage, space: string, denied: string[], start: number) {
  const result: FolderIndex = { pages: [], tasks: [] };
  const rows = db.exec<Row>(
    `SELECT i.id,i.rev,i.title,i.kind,i.modified,v.text,first.modified AS created
    FROM space_items i JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
    JOIN space_versions first ON first.item=i.id AND first.rev=1
    WHERE i.space=? AND i.deleted=0 AND i.kind NOT IN ('table','file')
      AND i.id NOT IN (SELECT value FROM json_each(?))
    ORDER BY i.id LIMIT 101 OFFSET ?`,
    space,
    JSON.stringify(denied),
    start,
  );
  let size = 0;
  for (const { id, rev, title, kind, modified, created, text } of rows) {
    if (result.pages.length >= 100 || (result.pages.length && size + text.length > 512000))
      return { ...result, more: true };
    size += text.length;
    const path = documentName(title, kind);
    const props = Object.fromEntries((noteProps(text) ?? []).map((p) => [p.key, p.value]));
    const pd = [props.date, props["日期"], props.start].find(
      (v): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v),
    );
    result.pages.push({
      id,
      path,
      title,
      type: noteType(text) || "",
      props,
      tags: parseTags(text),
      links: [
        ...new Set(
          parseLinks(text)
            .map((l) => linkKey(l.target))
            .filter(Boolean),
        ),
      ],
      date: pd?.slice(0, 10) ?? new Date(created).toISOString().slice(0, 10),
      mtime: modified,
      created,
      excerpt: excerptOf(text),
    });
    if (text.includes("["))
      for (const t of listedTasks(text)) result.tasks.push({ ...t, noteId: id, path, rev });
  }
  return { ...result, more: false };
}
