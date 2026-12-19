import { NoteError } from "./errors";

import type {Mark,Reading,ReadingChange} from "./readingTypes";
export type {ReadingChange} from "./readingTypes";
export function reading(sql:SqlStorage,id:string,hash:string,change?:ReadingChange):Reading {
  const valid=(p:number)=>Number.isSafeInteger(p)&&p>0&&p<=1000000;
  if(change) {
    if(typeof change!=="object")throw new NoteError("阅读记录无效");
    const version = "version" in change ? change.version ?? hash : hash;
    if(typeof version!=="string" || !version || version.length>128) throw new NoteError("阅读记录无效");
    if("page" in change && valid(change.page)){
      sql.exec("DELETE FROM note_reading WHERE file=? AND id='' AND hash<>?",id,hash);
      sql.exec("INSERT OR REPLACE INTO note_reading (file,hash,id,page,quote,comment,created) VALUES(?,?,'',?,'','',?)",id,hash,change.page,Date.now());
    } else if("add" in change) {
      const a=change.add;
      if(!a || !valid(a.page) || typeof a.id!=="string" || !/^[a-f0-9-]{36}$/i.test(a.id)
        || typeof a.quote!=="string" || typeof a.comment!=="string" || a.quote.length>4000 || a.comment.length>4000
        || !(a.quote+a.comment).trim()) throw new NoteError("批注内容或页码无效");
      const count=sql.exec<{n:number}>("SELECT COUNT(*) AS n FROM note_reading WHERE file=? AND id<>''",id).toArray()[0].n;
      if(count>=500 && !sql.exec("SELECT 1 FROM note_reading WHERE file=? AND hash=? AND id=?",id,version,a.id).toArray().length)
        throw new NoteError("每个文件最多保存 500 条批注",409);
      sql.exec("INSERT OR IGNORE INTO note_reading (file,hash,id,page,quote,comment,created) VALUES(?,?,?,?,?,?,?)",id,version,a.id,a.page,a.quote,a.comment,Date.now());
    } else if("remove" in change && typeof change.remove==="string" && change.remove) {
      sql.exec("DELETE FROM note_reading WHERE file=? AND hash=? AND id=?",id,version,change.remove);
    } else throw new NoteError("阅读记录无效");
  }
  const rows=sql.exec<Mark & {hash:string}>("SELECT hash,id,page,quote,comment FROM note_reading WHERE file=? AND (hash=? OR id<>'') ORDER BY page,created",id,hash).toArray();
  const marks=rows.filter(r=>r.id).map(({hash:version,...mark})=>version===hash ? mark : {...mark,previous:version});
  return {page:rows.find(r=>!r.id)?.page??1,marks};
}
