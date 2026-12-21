import type { NotesService } from "../notes";
import type { CalEvent, EventInput } from "./index";
import { addDaysStr } from "./ics";
import { icsToEntry } from "./davMap";
import {
  stamp,
  midnight,
  originalKey,
  instanceAt,
  INTERNAL,
  PlanError,
  instances,
  readEntry,
  writeEntry,
  zone,
  type Entry,
} from "./personal";

// Only paths and UIDs are stable on both hosts. Local creation dates can change
// on download and the server's plan_origin is private authorization data.
export function compareEventPaths(uid: string, a: string, b: string): number {
  function rank(path: string) {
    const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
    if (/冲突副本|conflict/i.test(name)) return 3;
    if (name === uid) return 0;
    if (name.endsWith("-" + uid.slice(0, 8))) return 1;
    return 2;
  }
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

type Row = { id: string; rev: number; uid: string; data: string; agent: number };
type Options = { agent?: boolean; scope?: "single" | "series" };
export function project(r: Row, key: number, e: Entry): CalEvent {
  const { exceptions, excluded, uid, ...fields } = e;
  return {
    ...fields,
    // 系统日历通过 CalDAV 连着时，同一个日程在系统日历里也有一份（外部标识就是 UID），用它去重
    uid,
    id: `internal:${r.id}:${r.rev}:${key}`,
    calendar: INTERNAL,
    noteId: r.id,
    meetingKey: "internal:" + encodeURIComponent(uid) + (e.rrule ? ":" + key : ""),
    recurring: !!e.rrule,
    agent: !!r.agent,
    attendees: [],
    organizer: null,
    isOrganizer: true,
    selfStatus: null,
    url: null,
  };
}
export function editEntry(input: EventInput, tz: string, uid: string, old?: Entry): Entry {
  const allDay = input.allDay ?? (input.start != null ? false : (old?.allDay ?? false));
  const startDate = input.startDate ?? old?.startDate ?? null;
  const endDate = input.endDate ?? (input.startDate ? addDaysStr(input.startDate, 1) : (old?.endDate ?? null));
  const tzid = zone(input.tzid || old?.tzid || tz);
  const entry: Entry = {
    uid,
    allDay,
    startDate,
    endDate,
    start: input.start ?? old?.start ?? NaN,
    end: input.end ?? old?.end ?? NaN,
    title: (input.title ?? old?.title ?? "").trim(),
    location: input.location ?? old?.location ?? "",
    description: input.description ?? old?.description ?? "",
    tzid,
    endTzid: zone(input.endTzid || old?.endTzid || tzid),
    rrule: input.rrule ?? old?.rrule,
    taskRef: input.taskRef ?? old?.taskRef,
    reminder: input.reminder === undefined ? old?.reminder : input.reminder,
    status: old?.status ?? "CONFIRMED",
    transparent: old?.transparent ?? false,
    excluded: old?.excluded,
    exceptions: old?.exceptions ?? [],
  };
  if (!allDay && (!Number.isFinite(entry.start) || !Number.isFinite(entry.end))) throw new PlanError("请检查日程时间");
  return readEntry(writeEntry("", entry), tz)!;
}
export class PersonalCalendar {
  constructor(
    private sql: SqlStorage,
    private notes: () => NotesService,
    private tz: () => string,
  ) {
    sql.exec("CREATE TABLE IF NOT EXISTS cal_meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS plan_index(id TEXT PRIMARY KEY,rev INTEGER,uid TEXT,data TEXT,start INTEGER,end INTEGER,series INTEGER)",
    );
    sql.exec("CREATE TABLE IF NOT EXISTS plan_invalid(id TEXT PRIMARY KEY,reason TEXT)");
    sql.exec("CREATE INDEX IF NOT EXISTS plan_range ON plan_index(series,end,start)");
    sql.exec("CREATE INDEX IF NOT EXISTS plan_uid ON plan_index(uid)");
    sql.exec("CREATE TABLE IF NOT EXISTS plan_owner(uid TEXT PRIMARY KEY, note TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS plan_origin(id TEXT PRIMARY KEY,uid TEXT,agent INTEGER)");
  }
  // Cursor advances only after every changed document is projected. Replaying a page is safe.
  private refresh() {
    const notes = this.notes(),
      high = notes.seq(),
      tz = this.tz();
    const folder = notes.noteSettings().templateFolder.toLowerCase() + "/";
    const prefix = JSON.stringify([4, tz, folder]) + "|";
    const cursor = this.sql.exec<{ v: string }>("SELECT v FROM cal_meta WHERE k='plan_cursor'").toArray()[0]?.v;
    let since = cursor?.startsWith(prefix) ? Number(cursor.slice(prefix.length)) : 0;
    if (since === high && cursor === prefix + high) return this.reconcileOwners(false);
    if (!since || since > high) {
      this.sql.exec("DELETE FROM plan_index");
      this.sql.exec("DELETE FROM plan_invalid");
      since = 0;
    }
    const rebuild = !since;
    let touched = rebuild ? high : 0;
    while (since < high) {
      const rows = this.sql
        .exec<{ id: string; path: string; rev: number; seq: number; content: string }>(
          "SELECT id,path,rev,seq,CASE WHEN deleted=0 AND kind='md' THEN content END AS content FROM notes WHERE seq>? ORDER BY seq LIMIT 32",
          since,
        )
        .toArray();
      if (!rows.length) break;
      for (const r of rows) {
        if (this.sql.exec("SELECT 1 FROM plan_index WHERE id=?", r.id).toArray().length) touched = r.seq;
        this.sql.exec("DELETE FROM plan_index WHERE id=?", r.id);
        this.sql.exec("DELETE FROM plan_invalid WHERE id=?", r.id);
        since = r.seq;
        if (r.path.toLowerCase().startsWith(folder) || !r.content?.startsWith("---")) continue;
        let e;
        try {
          e = readEntry(r.content, tz);
          if (!e && /^type:\s*["']?(?:event|日程)["']?\s*$/im.test(r.content.split(/\r?\n---/)[0]))
            throw new PlanError("请检查日程属性");
          if (e?.exceptions.length) instances(e, e.start, e.start + 1);
        } catch (error) {
          this.sql.exec(
            "INSERT OR REPLACE INTO plan_invalid VALUES(?,?)",
            r.id,
            error instanceof PlanError ? error.message : "请检查日程属性",
          );
          continue;
        }
        if (e && !rebuild) this.sql.exec("INSERT OR IGNORE INTO plan_owner VALUES(?,?)", e.uid, r.id);
        if (e) touched = r.seq;
        if (e)
          this.sql.exec(
            "INSERT INTO plan_index VALUES(?,?,?,?,?,?,?)",
            r.id,
            r.rev,
            e.uid,
            JSON.stringify(e),
            e.start,
            e.end,
            e.rrule ? 1 : 0,
          );
      }
    }
    this.reconcileOwners(rebuild);
    if (touched) this.sql.exec("INSERT OR REPLACE INTO cal_meta VALUES('plan_ctag',?)", String(touched));
    if (cursor !== prefix + high)
      this.sql.exec("INSERT OR REPLACE INTO cal_meta VALUES('plan_cursor',?)", prefix + high);
  }
  // Ownership survives rebuild, rename, trash and restore. Never promote a shadow while the owner is in the trash.
  // An owner that no longer carries the UID (edited away, or purged from the trash) hands over, so the
  // remaining copy is not hidden forever. Pick by trusted origin, then creation order, not by last edit or filename.
  private reconcileOwners(rebuild: boolean) {
    const stale = this.sql
      .exec<{ uid: string }>(
        `SELECT w.uid FROM plan_owner w
       WHERE NOT EXISTS (SELECT 1 FROM plan_index p WHERE p.uid=w.uid AND p.id=w.note)
       AND NOT EXISTS (SELECT 1 FROM plan_invalid i WHERE i.id=w.note)
       AND NOT EXISTS (SELECT 1 FROM note_trash t WHERE t.id=w.note)`,
      )
      .toArray();
    for (const { uid } of stale) this.sql.exec("DELETE FROM plan_owner WHERE uid=?", uid);
    if (rebuild || stale.length)
      this.sql.exec(`INSERT OR IGNORE INTO plan_owner(uid,note)
      SELECT p.uid,p.id FROM plan_index p JOIN notes n ON n.id=p.id
      LEFT JOIN plan_origin o ON p.id=o.id AND p.uid=o.uid
      ORDER BY (o.id IS NOT NULL) DESC,n.created,n.rowid`);
  }
  private rows(condition: string, ...args: (string | number)[]) {
    this.refresh();
    return this.sql
      .exec<Row>(
        `SELECT p.*,coalesce(o.agent,0) AS agent FROM plan_index p
       JOIN plan_owner w ON w.uid=p.uid AND w.note=p.id
       LEFT JOIN plan_origin o ON o.id=p.id AND o.uid=p.uid WHERE (${condition})`,
        ...args,
      )
      .toArray();
  }
  problems() {
    this.refresh();
    const list = this.sql
      .exec<{ id: string; path: string; reason: string }>(
        `
      SELECT n.id,n.path,i.reason FROM plan_invalid i JOIN notes n ON n.id=i.id
      UNION ALL SELECT n.id,n.path,'重复的日程标识' FROM plan_index p JOIN notes n ON n.id=p.id
      JOIN plan_owner w ON w.uid=p.uid WHERE w.note<>p.id LIMIT 50`,
      )
      .toArray();
    for (const [id, reason] of this.unexpanded) {
      const path = this.sql.exec<{ path: string }>("SELECT path FROM notes WHERE id=?", id).toArray()[0]?.path;
      if (path && list.length < 50) list.push({ id, path, reason });
    }
    return list;
  }
  /// 最近一次查询里展开失败的重复日程（笔记 id → 原因）：只跳过这一条，其余照常
  private unexpanded = new Map<string, string>();
  get incomplete() {
    return this.unexpanded.size > 0;
  }
  events(from: number, to: number, display = this.tz()) {
    const list: CalEvent[] = [];
    this.unexpanded.clear();
    for (const r of this.rows("series=1 OR (end>? AND start<?)", from - 86400000 * 2, to + 86400000 * 2)) {
      let e: Entry = JSON.parse(r.data);
      try {
        if (e.allDay && display !== e.tzid) e = readEntry(writeEntry("", e), display)!;
        for (const [key, v] of instances(e, from, to)) list.push(project(r, key, v));
      } catch (error) {
        if (!(error instanceof PlanError)) throw error;
        this.unexpanded.set(r.id, error.message);
      }
    }
    return list;
  }
  async create(input: EventInput, agent = false) {
    const id = (input.requestId || crypto.randomUUID()).toUpperCase();
    if (!/^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(id)) throw new PlanError("日程标识无效");
    const e = editEntry(input, this.tz(), id);
    const existing = this.rows("p.uid=? OR p.id=?", id, id)[0];
    if (existing) {
      if (existing.id === id && existing.data === JSON.stringify(e) && !!existing.agent === agent)
        return project(existing, originalKey(e), e);
      throw new PlanError("日程已存在，请刷新", 409);
    }
    const saved = await this.insert(id, e, agent);
    return project({ id: saved.id, uid: id, rev: saved.rev, data: "", agent: +agent }, originalKey(e), e);
  }
  private async insert(id: string, e: Entry, agent: boolean) {
    const n = this.notes();
    const folder = n.lang() === "en" ? "Events" : "日程";
    const path =
      folder +
      "/" +
      n.today().slice(0, 7).replace("-", "/") +
      "/" +
      e.title
        .replace(/[\\/<>:"|?*\x00-\x1f.]/g, " ")
        .trim()
        .slice(0, 60) +
      "-" +
      e.uid.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) +
      ".md";
    const saved = await n.saveMd({ id, path, baseRev: 0, content: writeEntry("", e) }, null, () => {
      this.refresh();
      if (n.occupied(path) || this.sql.exec("SELECT 1 FROM plan_owner WHERE uid=?", e.uid).toArray().length)
        throw new PlanError("日程已存在，请刷新", 409);
    });
    n.notify();
    this.sql.exec("INSERT INTO plan_origin VALUES(?,?,?)", saved.note.id, e.uid, agent ? 1 : 0);
    return saved.note;
  }

  // MARK: CalDAV（系统日历是客户端）。资源名就是 UID，ETag 是笔记的版本号

  /// 日历有没有变：最后一次改动日程笔记的序号（别的笔记变了不算）
  davTag() {
    this.refresh();
    return this.sql.exec<{ v: string }>("SELECT v FROM cal_meta WHERE k='plan_ctag'").toArray()[0]?.v ?? "0";
  }
  davList() {
    return this.rows("1").map((r) => ({ uid: r.uid, rev: r.rev }));
  }
  davRead(uid: string) {
    const r = this.rows("p.uid=?", uid)[0];
    return r ? { rev: r.rev, entry: JSON.parse(r.data) as Entry } : null;
  }
  /// 系统日历写进来的整个 .ics。rev：客户端以为的版本（If-Match），null 表示只能新建（If-None-Match: *）
  async davWrite(uid: string, ics: string, rev: number | null | undefined) {
    const n = this.notes(),
      tz = this.tz();
    const untitled = n.lang() === "en" ? "(Untitled)" : "（无标题）";
    const row = this.rows("p.uid=?", uid)[0];
    if (row ? rev === null || (rev !== undefined && rev !== row.rev) : rev != null)
      throw new PlanError("日程已变化，请刷新", 412);
    if (!row) {
      const e = icsToEntry(ics, { tz, uid, untitled });
      const id = /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i.test(uid) && !this.sql.exec("SELECT 1 FROM notes WHERE id=?", uid.toUpperCase()).toArray().length
        ? uid.toUpperCase()
        : crypto.randomUUID().toUpperCase();
      await this.insert(id, e, false);
      return true;
    }
    const old: Entry = JSON.parse(row.data);
    const next = icsToEntry(ics, { tz, uid, untitled, old });
    if (JSON.stringify(next) === row.data) return false;
    const { content, note } = n.read({ id: row.id });
    await n.saveMd({ id: row.id, path: note.path, baseRev: row.rev, content: writeEntry(content!, next) }, null, () => {
      if (this.rows("p.id=? AND p.rev=?", row.id, row.rev).length !== 1) throw new PlanError("日程已变化，请刷新", 412);
    });
    n.notify();
    return false;
  }
  async davDelete(uid: string, rev?: number) {
    const row = this.rows("p.uid=?", uid)[0];
    if (!row) throw new PlanError("没有这个日程", 404);
    if (rev !== undefined && rev !== row.rev) throw new PlanError("日程已变化，请刷新", 412);
    await this.notes().remove({ id: row.id }, row.rev);
  }
  current(id: string) {
    const [, note, rev, original] = id.split(":");
    const row = this.rows("p.id=? AND p.rev=?", note || "", rev || "")[0];
    if (!row || !Number.isSafeInteger(+original)) throw new PlanError("日程已变化，请刷新", 409);
    const entry: Entry = JSON.parse(row.data),
      key = +original;
    const current = instanceAt(entry, key);
    if (!current) throw new PlanError("日程已变化，请刷新", 409);
    return { row, key, entry, current };
  }
  async change(id: string, input: EventInput | null, opt: Options) {
    const { row, key, entry, current } = this.current(id);
    if (opt.agent && !row.agent) throw new PlanError("助理只能修改或删除自己建的事件", 403);
    const n = this.notes(),
      { content, note } = n.read({ id: row.id });
    const next = changeEntry(entry, current, key, input, opt, this.tz());
    if (!next) {
      await n.remove({ id: row.id }, row.rev);
      return;
    }
    await n.saveMd({ id: row.id, path: note.path, baseRev: row.rev, content: writeEntry(content!, next) }, null, () => {
      this.current(id);
    });
    n.notify();
    const updated = n.read({ id: row.id }).note;
    return "internal:" + row.id + ":" + updated.rev + ":" + (entry.rrule ? key : originalKey(next));
  }
}
const seriesConflict = "这个系列中有单独改过或取消的日程。为保留这些改动，未保存本次修改。请只改这一次，或新建系列。";

export function changeEntry(
  entry: Entry,
  current: Entry,
  key: number,
  input: EventInput | null,
  opt: Options,
  tz: string,
) {
  let next = { ...entry };
  if (entry.rrule && opt.scope !== "series") {
    const override = input
      ? writeEntry(
          "",
          editEntry({ ...input, rrule: "" }, tz, entry.uid, { ...current, exceptions: [], excluded: undefined }),
        )
      : null;
    next.exceptions = entry.exceptions.filter((s) => JSON.parse(s)[0] !== key).concat(JSON.stringify([key, override]));
  } else if (input) {
    if (entry.excluded?.length && input.rrule !== undefined && input.rrule !== entry.rrule)
      throw new PlanError(seriesConflict, 409);
    next = editEntry(input, tz, entry.uid, entry);
    // Preserve exceptions by original civil date. Refuse changes that cannot be mapped safely.
    if (entry.exceptions.length || entry.excluded?.length) {
      if (entry.rrule !== next.rrule || entry.allDay !== next.allDay || entry.tzid !== next.tzid)
        throw new PlanError(seriesConflict, 409);
      if (entry.start !== next.start) {
        const date = (ms: number) => stamp(ms, entry.tzid).slice(0, 10);
        if (date(entry.start) !== date(next.start)) throw new PlanError(seriesConflict, 409);
        const series = { ...next, exceptions: [], excluded: undefined };
        const remap = (key: number) => {
          const from = midnight(date(key), entry.tzid);
          const keys = [...instances(series, from, midnight(addDaysStr(date(key), 1), entry.tzid)).keys()].filter(
            (k) => k >= from,
          );
          if (keys.length !== 1) throw new PlanError(seriesConflict, 409);
          return keys[0];
        };
        next.excluded = entry.excluded?.map(remap);
        next.exceptions = entry.exceptions.map((raw) => {
          const [key, value] = JSON.parse(raw);
          return JSON.stringify([remap(key), value]);
        });
      }
    }
  } else return null;
  return next;
}
