import { fileLinks, fileResolver } from "./fileLinks";
import type { Item } from "./spaceTypes";

// Derive the tree from current, readable revisions only. Legacy uploads at
// the space root work without renaming files or migrating document bodies.
export function projectAttachments(db: SqlStorage, space: string, items: Item[], denied: string[]) {
  const docs = new Map(items.filter(i => !i.deleted && i.kind !== "table" && i.kind !== "file").map(i => [i.id, i]));
  if (!docs.size) return;
  const files = db.exec<{id:string;title:string;owner:string|null}>(
    "SELECT id,title,json_extract(extra,'$.attachmentSource') AS owner FROM space_items WHERE space=? AND kind='file' AND deleted=0 AND id NOT IN (SELECT value FROM json_each(?))",
    space, JSON.stringify(denied)).toArray();
  if (!files.length) return;
  // A newly uploaded file can be copied before the editor's autosave.
  // Publish ownership on readable parents only, never on the file itself.
  for (const file of files) {
    const parent = file.owner && docs.get(file.owner);
    if (parent) (parent.ownedAttachmentIds ??= []).push(file.id);
  }
  const resolve = fileResolver(files);
  for (const {id,text} of db.exec<{id:string;text:string}>(
    `SELECT i.id,v.text FROM space_items i JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
     WHERE i.id IN (SELECT value FROM json_each(?)) AND instr(v.text,'[')>0`, JSON.stringify([...docs.keys()]))) {
    const ids = new Set<string>();
    for (const link of fileLinks(text)) {
      const file = resolve(link.target);
      if (file && (!file.owner || file.owner === id)) ids.add(file.id);
    }
    if (ids.size) docs.get(id)!.attachmentIds = [...ids];
  }
}

// A reference in another document (including a restricted one) must survive
// removal from this page. Be conservative about ambiguous short names.
export function stillReferenced(db: SqlStorage, space: string, title: string) {
  const name = title.split("/").at(-1)!.toLowerCase();
  for (const {text} of db.exec<{text:string}>(
    `SELECT v.text FROM space_items i JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
     WHERE i.space=? AND i.deleted=0 AND i.kind NOT IN ('file','table') AND instr(v.text,'[')>0`, space)) {
    if (fileLinks(text).some(l => l.target.split("/").at(-1)!.toLowerCase() === name)) return true;
  }
  return false;
}
