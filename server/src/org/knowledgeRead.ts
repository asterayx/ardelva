import { eligible } from "./knowledgeIndex";
import type { Passage } from "./knowledge";
import { check } from "./spaceError";

// Fetch the current authorized revision, never a filename, unrestricted note
// lookup, or a model-supplied version. Offsets are SQLite Unicode characters.
export function readPassage(db:SqlStorage, rooms:string[], denied:string[], id:unknown, start:unknown = 0) {
  check(typeof id === "string" && id.length <= 80 && typeof start === "number" &&
    Number.isSafeInteger(start) && start >= 0, "无效请求",400);
  if (!rooms.length || denied.includes(id)) return;
  return db.exec<Passage & {length:number}>(
    `SELECT i.id,i.space,i.title,i.rev,s.name room,? part,substr(v.text,?,6000) text,length(v.text) length
     FROM space_items i JOIN spaces s ON s.id=i.space AND s.archived=0
     JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
     WHERE i.id=? AND i.space IN (SELECT value FROM json_each(?)) AND ${eligible}
       AND i.kind IN ('note','meeting','task','memory')`,
    start,start+1,id,JSON.stringify(rooms)).toArray()[0];
}
