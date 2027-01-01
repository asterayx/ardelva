import { formatDate, nowParts } from "../notes/template";
import type { ActivityResult, ActivityPage, TableActivity, TableActivitySource as Source } from "./types";

export type Changes = {
  created?: boolean;
  imported?: number;
  add?: string[];
  update?: string[];
  delete?: string[];
};
type Event = {
  seq: number; tid: string; name: string; ts: number; clock: string;
  actor: Source; conv: string | null; changes: string;
};
const windowMs = 10 * 60_000;

// Keep only row identifiers for distinct counts. Titles come from live tables.
// Sequence is assigned by the server, including the final page of a replica upload.
export class TableJournal {
  constructor(private sql: SqlStorage, private zone: () => string) {}

  init() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tbl_app_results(
      run TEXT PRIMARY KEY,conv TEXT,day TEXT,clock TEXT,ts INTEGER,name TEXT,file TEXT)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS tbl_app_day ON tbl_app_results(day)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tbl_activity (
      seq INTEGER, tid TEXT, day TEXT, ts INTEGER, clock TEXT, actor TEXT,
      conv TEXT, changes TEXT, PRIMARY KEY(seq,tid))`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS tbl_activity_day ON tbl_activity(day,seq)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS tbl_activity_ts ON tbl_activity(ts)");
  }

  enabled() {
    return !this.sql.exec("SELECT 1 FROM tbl_meta WHERE k='journal.off'").toArray().length;
  }

  enable(on: boolean) {
    if (on) this.sql.exec("DELETE FROM tbl_meta WHERE k='journal.off'");
    else this.sql.exec("INSERT OR IGNORE INTO tbl_meta(k,v) VALUES('journal.off','1')");
  }

  result(run:string,conv:string,name:string,file?:string) {
    if(!this.enabled())return;
    const parts=nowParts(this.zone());
    this.sql.exec("INSERT OR IGNORE INTO tbl_app_results VALUES(?,?,?,?,?,?,?)",run,conv,formatDate("YYYY-MM-DD",parts),
      formatDate("HH:mm",parts),Date.now(),name,file??null);
  }

  clear(day: string) {
    this.sql.exec("DELETE FROM tbl_app_results WHERE day=?",day);
    this.sql.exec("DELETE FROM tbl_activity WHERE day=?", day);
  }

  prune(now: number) {
    this.sql.exec("DELETE FROM tbl_app_results WHERE ts<?",now-90*86400_000);
    this.sql.exec("DELETE FROM tbl_activity WHERE ts<?", now - 90 * 86400_000);
  }

  record(seq: number, table: string, changes: Changes, actor: Source, conv?: string, ts = Date.now()) {
    if (!this.enabled()) return;
    const parts = nowParts(this.zone(), new Date(ts));
    this.sql.exec(`INSERT OR IGNORE INTO tbl_activity(seq,tid,day,ts,clock,actor,conv,changes)
      VALUES(?,?,?,?,?,?,?,?)`, seq, table, formatDate("YYYY-MM-DD", parts), ts,
      formatDate("HH:mm", parts), actor, conv ?? null, JSON.stringify(changes));
  }

  page(day: string): ActivityPage {
    const items: TableActivity[] = [];
    const groups = new Map<string, {
      item: TableActivity; last: number; add: Set<string>; update: Set<string>; delete: Set<string>;
    }>();
    const events = this.sql.exec<Event>(`SELECT a.*, t.name FROM tbl_activity a
      JOIN tbl_tables t ON t.id=a.tid WHERE a.day=? AND t.deleted=0 ORDER BY a.seq`, day);
    for (const e of events) {
      const c: Changes = JSON.parse(e.changes);
      let group = groups.get(e.tid);
      if (!group || group.item.actor !== e.actor || group.item.conv !== e.conv ||
          e.ts - group.last > windowMs || c.created || c.imported !== undefined ||
          group.item.created || group.item.imported) {
        const item: TableActivity = {
          id: e.seq, table: e.tid, name: e.name, start: e.clock, end: e.clock,
          actor: e.actor, conv: e.conv, created: !!c.created, imported: c.imported !== undefined,
          added: c.imported ?? 0, updated: 0, removed: 0,
        };
        items.push(item);
        group = { item, last: e.ts, add: new Set(), update: new Set(), delete: new Set() };
        groups.set(e.tid, group);
      }
      group.last = e.ts;
      group.item.end = e.clock;
      for (const k of ["add", "update", "delete"] as const)
        for (const id of c[k] ?? []) group[k].add(id);
      group.item.added = c.imported ?? group.add.size;
      group.item.updated = group.update.size;
      group.item.removed = group.delete.size;
    }
    const results=this.sql.exec<ActivityResult & Record<string,string|null>>("SELECT run,conv,name,file,clock FROM tbl_app_results WHERE day=? ORDER BY ts DESC",day).toArray();
    return { enabled: this.enabled(), ...(results.length?{results}:{}), items: items.filter(i => i.created || i.imported ||
      i.actor === "assistant" || i.added + i.updated + i.removed > 1) };
  }
}
