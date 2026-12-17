import type { NotesService } from "../notes";
import type { CalEvent, EventInput } from "./index";
import { addDaysStr } from "./ics";
import {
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

type Row = { id: string; rev: number; uid: string; data: string; agent: number };
type Options = { agent?: boolean; scope?: "single" | "series" };
export function project(r: Row, key: number, e: Entry): CalEvent {
  const { exceptions, uid, ...fields } = e;
  return {
    ...fields,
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
    sql.exec("CREATE INDEX IF NOT EXISTS plan_range ON plan_index(series,end,start)");
    sql.exec("CREATE INDEX IF NOT EXISTS plan_uid ON plan_index(uid)");
    sql.exec("CREATE TABLE IF NOT EXISTS plan_origin(id TEXT PRIMARY KEY,uid TEXT,agent INTEGER)");
  }
  // Cursor advances only after every changed document is projected. Replaying a page is safe.
  private refresh() {
    const notes = this.notes(),
      high = notes.seq(),
      tz = this.tz();
    const cursor = this.sql.exec<{ v: string }>("SELECT v FROM cal_meta WHERE k='plan_cursor'").toArray()[0]?.v;
    let since = cursor?.startsWith(tz + "|") ? Number(cursor.split("|")[1]) : 0;
    if (since === high && cursor === tz + "|" + high) return;
    if (!since || since > high) {
      this.sql.exec("DELETE FROM plan_index");
      since = 0;
    }
    while (since < high) {
      const rows = this.sql
        .exec<{ id: string; rev: number; seq: number; content: string }>(
          "SELECT id,rev,seq,CASE WHEN deleted=0 AND kind='md' THEN content END AS content FROM notes WHERE seq>? ORDER BY seq LIMIT 32",
          since,
        )
        .toArray();
      if (!rows.length) break;
      for (const r of rows) {
        this.sql.exec("DELETE FROM plan_index WHERE id=?", r.id);
        since = r.seq;
        if (!r.content?.startsWith("---")) continue;
        let e;
        try {
          e = readEntry(r.content, tz);
          if (e?.exceptions.length) instances(e, e.start, e.start + 1);
        } catch {
          continue;
        }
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
    if (cursor !== tz + "|" + high)
      this.sql.exec("INSERT OR REPLACE INTO cal_meta VALUES('plan_cursor',?)", tz + "|" + high);
  }
  private rows(condition: string, ...args: (string | number)[]) {
    this.refresh();
    return this.sql
      .exec<Row>(
        `SELECT p.*,coalesce(o.agent,0) AS agent FROM plan_index p LEFT JOIN plan_origin o ON o.id=p.id AND o.uid=p.uid
      WHERE (${condition}) AND NOT EXISTS (SELECT 1 FROM plan_index x WHERE x.uid=p.uid AND x.id<>p.id)`,
        ...args,
      )
      .toArray();
  }
  events(from: number, to: number, display = this.tz()) {
    const list: CalEvent[] = [];
    for (const r of this.rows("series=1 OR (end>? AND start<?)", from - 86400000 * 2, to + 86400000 * 2)) {
      let e: Entry = JSON.parse(r.data);
      if (e.allDay && display !== e.tzid) e = readEntry(writeEntry("", e), display)!;
      for (const [key, v] of instances(e, from, to)) list.push(project(r, key, v));
    }
    return list;
  }
  async create(input: EventInput, agent = false) {
    const n = this.notes(),
      id = (input.requestId || crypto.randomUUID()).toUpperCase();
    if (!/^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/.test(id)) throw new PlanError("日程标识无效");
    const e = editEntry(input, this.tz(), id);
    const existing = this.rows("p.uid=? OR p.id=?", id, id)[0];
    if (existing) {
      if (existing.id === id && existing.data === JSON.stringify(e) && !!existing.agent === agent)
        return project(existing, originalKey(e), e);
      throw new PlanError("日程已存在，请刷新", 409);
    }
    const folder = n.lang() === "en" ? "Events" : "日程";
    const path =
      folder +
      "/" +
      new Date().toISOString().slice(0, 7).replace("-", "/") +
      "/" +
      e.title
        .replace(/[\\/<>:"|?*\x00-\x1f.]/g, " ")
        .trim()
        .slice(0, 60) +
      "-" +
      id.slice(0, 8) +
      ".md";
    const saved = await n.saveMd({ id, path, baseRev: 0, content: writeEntry("", e) }, null, () => {
      this.refresh();
      if (n.occupied(path) || this.sql.exec("SELECT 1 FROM plan_index WHERE uid=?", id).toArray().length)
        throw new PlanError("日程已存在，请刷新", 409);
    });
    n.notify();
    this.sql.exec("INSERT INTO plan_origin VALUES(?,?,?)", saved.note.id, id, agent ? 1 : 0);
    return project({ id: saved.note.id, uid: id, rev: saved.note.rev, data: "", agent: +agent }, originalKey(e), e);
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
export function changeEntry(entry: Entry, current: Entry, key: number, input: EventInput | null, opt: Options, tz: string) {
  let next = entry;
  if (entry.rrule && opt.scope !== "series") {
    const override = input
      ? writeEntry("", editEntry({ ...input, rrule: "" }, tz, entry.uid, { ...current, exceptions: [] }))
      : null;
    next.exceptions = entry.exceptions.filter((s) => JSON.parse(s)[0] !== key).concat(JSON.stringify([key, override]));
  } else if (input) next = editEntry(input, tz, entry.uid, entry);
  else return null;
  return next;
}
