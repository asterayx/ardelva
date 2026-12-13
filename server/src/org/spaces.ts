import { copyTables } from "./tableCopy";
import { TeamEngine } from "./teamEngine";
// 空间数据只在所属 Org 内访问。调用前已检查当前组织成员身份，写入和空间授权在同一事务中完成。
import { merge3 } from "../notes/merge";
import { SpaceError, SpaceTables, check, short, type Form } from "./spaceTables";
import { roles, kinds, type SpaceRole, type ItemKind, type Member, type Item } from "./spaceTypes";

type SpaceRow = { id: string; name: string; owner: string; archived: number; version: number };
type ItemRow = {
  id: string;
  title: string;
  kind: ItemKind;
  rev: number;
  author: string;
  modified: number;
  deleted: number;
  extra: string;
};
const itemCols = "id,title,kind,rev,author,modified,deleted,extra";
function meta({ extra, ...row }: ItemRow): Item {
  return { ...row, ...JSON.parse(extra) };
}
function content(value: unknown, max = 250000) {
  check(typeof value === "string" && value.length <= max, "内容过长", 400);
  return value;
}
function role(value: unknown): SpaceRole {
  check(roles.includes(value as SpaceRole) && value !== "owner", "权限无效", 400);
  return value as SpaceRole;
}
export const spaceJSON = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
export class Spaces {
  private pages = new Map<string, import("./spaceTypes").RecordData[]>();
  constructor(
    private db: SqlStorage,
    private audit: (actor: string, action: string, id: string) => void,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS spaces(id TEXT PRIMARY KEY,name TEXT,owner TEXT,archived INTEGER,version INTEGER);
      CREATE TABLE IF NOT EXISTS space_grants(space TEXT,subject TEXT,role TEXT,PRIMARY KEY(space,subject));
      CREATE TABLE IF NOT EXISTS space_requests(space TEXT,actor TEXT,PRIMARY KEY(space,actor));
      CREATE TABLE IF NOT EXISTS space_items(space TEXT,id TEXT PRIMARY KEY,title TEXT,kind TEXT,rev INTEGER,author TEXT,modified INTEGER,deleted INTEGER,extra TEXT);
      CREATE INDEX IF NOT EXISTS space_items_list ON space_items(space,modified);
      CREATE TABLE IF NOT EXISTS space_versions(item TEXT,rev INTEGER,text TEXT,author TEXT,modified INTEGER,PRIMARY KEY(item,rev));
      CREATE TABLE IF NOT EXISTS space_files(item TEXT,part INTEGER,data TEXT,PRIMARY KEY(item,part));
      CREATE TABLE IF NOT EXISTS space_comments(item TEXT,id TEXT PRIMARY KEY,author TEXT,text TEXT,created INTEGER,reply TEXT,mention TEXT,resolved INTEGER,ai INTEGER);
      CREATE INDEX IF NOT EXISTS space_thread ON space_comments(item,created);
      CREATE TABLE IF NOT EXISTS space_notices(seq INTEGER PRIMARY KEY AUTOINCREMENT,space TEXT,user TEXT,author TEXT,item TEXT,created INTEGER,seen INTEGER,action TEXT);
      CREATE INDEX IF NOT EXISTS space_inbox ON space_notices(space,user,seq);`);
    SpaceTables.init(db);
  }
  remove(uid: string) {
    this.db.exec("DELETE FROM space_grants WHERE subject=?", "u:" + uid);
    this.db.exec("DELETE FROM space_requests WHERE actor=?", uid);
    this.db.exec("DELETE FROM space_notices WHERE user=?", uid);
    this.db.exec("DELETE FROM space_views WHERE user=?", uid);
    this.db.exec("DELETE FROM space_pending WHERE author=?", uid);
  }
  owns(uid: string) {
    return this.db.exec("SELECT 1 FROM spaces WHERE owner=? LIMIT 1", uid).toArray().length > 0;
  }
  // Daily org alarm, plus immediate evaluation when a due date is entered.
  // Send one table-level notice per owner per batch, never copy the row into the inbox.
  deadlines(item?: string) {
    const now = Date.now();
    const day = (plus: number) => new Date(now + plus * 86400000).toISOString().slice(0, 10);
    const rows = this.db
      .exec<{ item: string; rowId: string; owner: string; space: string; manager: string }>(
        `SELECT d.item,d.rowId,d.owner,i.space,s.owner manager FROM space_deadlines d
       JOIN space_rows r ON r.item=d.item AND r.id=d.rowId
       JOIN space_items i ON i.id=d.item JOIN spaces s ON i.space=s.id
       JOIN members m ON m.user_id=d.owner AND m.status='active'
       WHERE d.sent=0 AND d.due BETWEEN ? AND ? AND r.deleted=0 AND i.deleted=0 AND s.archived=0` +
          (item ? " AND d.item=?" : ""),
        day(0),
        day(7),
        ...(item ? [item] : []),
      )
      .toArray();
    const notified = new Set<string>();
    for (const r of rows) {
      const key = r.item + ":" + r.owner;
      if (!notified.has(key)) {
        if (this.rank({ id: r.space, owner: r.manager }, r.owner) < 0) continue;
        this.db.exec(
          "INSERT INTO space_notices(space,user,author,item,created,seen,action) VALUES(?,?,?,?,?,0,'due')",
          r.space,
          r.owner,
          r.owner,
          r.item,
          now,
        );
        notified.add(key);
      }
      this.db.exec("UPDATE space_deadlines SET sent=1 WHERE item=? AND rowId=?", r.item, r.rowId);
    }
  }
  private rank(s: Pick<SpaceRow, "id" | "owner">, uid: string) {
    if (s.owner === uid) return 4;
    const grants = this.db.exec<{ role: SpaceRole }>(
      `SELECT role FROM space_grants WHERE space=? AND
      (subject='*' OR subject=? OR subject IN (SELECT 'g:'||group_id FROM group_members WHERE user_id=?))`,
      s.id,
      "u:" + uid,
      uid,
    );
    return Math.max(-1, ...grants.toArray().map((g) => roles.indexOf(g.role)));
  }
  private members() {
    return this.db
      .exec<{
        id: string;
        name: string;
      }>(
        "SELECT user_id id,coalesce(nullif(name,''),user_id) name FROM members WHERE status='active' ORDER BY name",
      )
      .toArray();
  }
  private people(s: SpaceRow) {
    return this.db
      .exec<{ id: string; name: string; canEdit: number }>(
        `SELECT m.user_id id,coalesce(nullif(m.name,''),m.user_id) name,
        MAX(m.user_id=? OR g.role IN ('editor','admin')) canEdit
      FROM members m LEFT JOIN group_members gm ON gm.user_id=m.user_id
      LEFT JOIN space_grants g ON g.space=? AND g.subject IN ('*','u:'||m.user_id,'g:'||gm.group_id)
      WHERE m.status='active' AND (m.user_id=? OR g.role IS NOT NULL)
      GROUP BY m.user_id ORDER BY name`,
        s.owner,
        s.id,
        s.owner,
      )
      .toArray()
      .map((m) => ({ ...m, canEdit: !!m.canEdit }));
  }
  private search(space: string, actor: string, admin: boolean, q: string, limit = 50) {
    const result: Item[] = [];
    const items = this.db.exec<ItemRow & { matched: number }>(
      `SELECT i.*,
      (instr(lower(i.title),?)>0 OR instr(lower(v.text),?)>0 OR EXISTS(
        SELECT 1 FROM space_comments WHERE item=i.id AND instr(lower(text),?)>0)) matched
      FROM space_items i JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
      WHERE i.space=? AND i.deleted=0 ORDER BY i.modified DESC`,
      q,
      q,
      q,
      space,
    );
    for (const { matched, ...i } of items) {
      if (matched || (i.kind === "table" && new SpaceTables(this.db, i.id, actor, admin).matches(q)))
        result.push(meta(i));
      if (result.length >= limit) break;
    }
    return result;
  }
  private list(space: string) {
    return this.db
      .exec<ItemRow>(`SELECT ${itemCols} FROM space_items WHERE space=? ORDER BY modified DESC`, space)
      .toArray()
      .map(meta);
  }
  private version(id: string, rev: number) {
    const row = this.db
      .exec<{ text: string }>("SELECT text FROM space_versions WHERE item=? AND rev=?", id, rev)
      .toArray()[0];
    check(row, "版本不存在", 404);
    return row.text;
  }
  private notify(space: string, who: string, actor: string, item: string, action: string) {
    if (who && who !== actor)
      this.db.exec(
        "INSERT INTO space_notices(space,user,author,item,created,seen,action) VALUES(?,?,?,?,?,0,?)",
        space,
        who,
        actor,
        item,
        Date.now(),
        action,
      );
  }
  run(actor: string, method: string, seg: string[], b: Form, internalAI = false, internalCopy = false): unknown {
    const [, space, op, id] = seg;
    const get = method === "GET",
      db = this.db;
    check(get || method === "POST", "无效请求", 405);
    const now = Date.now();
    if (!space) {
      if (!get) {
        const key = crypto.randomUUID();
        db.exec("INSERT INTO spaces VALUES(?,?,?,0,1)", key, short(b.name), actor);
        if (b.all === true) db.exec("INSERT INTO space_grants VALUES(?, '*','reader')", key);
        this.audit(actor, "space.create", key);
        return { id: key };
      }
      const spaces = db
        .exec<SpaceRow>("SELECT * FROM spaces ORDER BY rowid DESC")
        .toArray()
        .flatMap((s) => {
          const r = this.rank(s, actor);
          return r < 0 || (s.archived && r < 4) ? [] : [{ ...s, role: roles[r] }];
        });
      return {
        actor,
        spaces,
        requests: db
          .exec<{ space: string }>("SELECT space FROM space_requests WHERE actor=?", actor)
          .toArray()
          .map((r) => r.space),
      };
    }
    if (space === "search" && !get && !op) {
      const q = short(b.query).toLowerCase();
      const hits: { space: string; name: string; item: Item }[] = [];
      for (const room of db.exec<SpaceRow>("SELECT * FROM spaces WHERE archived=0 ORDER BY rowid DESC")) {
        const level = this.rank(room, actor);
        if (level < 0) continue;
        for (const item of this.search(room.id, actor, level >= 3, q, 50 - hits.length))
          hits.push({ space: room.id, name: room.name, item });
        if (hits.length >= 50) break;
      }
      return hits;
    }
    const s = db.exec<SpaceRow>("SELECT * FROM spaces WHERE id=?", space).toArray()[0];
    check(s, "空间不存在或无权访问", 404);
    const rank = this.rank(s, actor),
      admin = rank >= 3,
      editor = rank >= 2;
    if (op === "request" && !get && rank < 0 && !s.archived) {
      db.exec("INSERT OR IGNORE INTO space_requests VALUES (?,?)", space, actor);
      return { ok: true };
    }
    check(rank >= 0 && (!s.archived || admin), "空间不存在或无权访问", 404);
    if (op !== "archive") check(!s.archived, "空间已归档", 403);
    if (op === "access" && !get) {
      check(admin);
      check(s.version === b.version, "成员权限已变化，请刷新", 409);
      const sub = short(b.subject, 300),
        user = sub.slice(2);
      if (sub.startsWith("u:")) {
        check(this.members().some((m) => m.id === user) && user !== s.owner, "成员不可用", 400);
        db.exec("DELETE FROM space_requests WHERE space=? AND actor=?", space, user);
      } else
        check(
          sub === "*" ||
            (sub.startsWith("g:") && db.exec("SELECT id FROM groups WHERE id=?", user).toArray().length),
          "用户组不存在",
          400,
        );
      const prev = db
        .exec<{ role: string }>("SELECT role FROM space_grants WHERE space=? AND subject=?", space, sub)
        .toArray()[0];
      check(rank === 4 || (prev?.role !== "admin" && b.role !== "admin" && b.role !== "owner"));
      db.exec("DELETE FROM space_grants WHERE space=? AND subject=?", space, sub);
      if (b.role === "owner") {
        check(rank === 4 && sub.startsWith("u:"));
        db.exec("UPDATE spaces SET owner=? WHERE id=?", user, space);
        db.exec("INSERT OR REPLACE INTO space_grants VALUES(?,?,'admin')", space, "u:" + actor);
      } else if (b.role !== "remove") {
        const next = role(b.role);
        check(sub !== "*" || next !== "admin");
        db.exec("INSERT INTO space_grants VALUES(?,?,?)", space, sub, next);
      }
      db.exec("UPDATE spaces SET version=version+1 WHERE id=?", space);
      this.audit(actor, "space.access", space);
      return { ok: true };
    }
    if (op === "archive" && !get) {
      check(rank === 4 && b.version === s.version);
      db.exec("UPDATE spaces SET archived=?,version=version+1 WHERE id=?", s.archived ? 0 : now, space);
      this.audit(actor, s.archived ? "space.reopen" : "space.archive", space);
      return { ok: true };
    }
    if (!op && get) {
      const members = admin ? this.members() : [];
      const people = this.people(s);
      const requests = new Set(
        db
          .exec<{ actor: string }>("SELECT actor FROM space_requests WHERE space=?", space)
          .toArray()
          .map((r) => r.actor),
      );
      return {
        ...s,
        actor,
        role: roles[rank],
        people,
        items: this.list(space).filter((i) => !i.deleted || editor),
        members: admin ? members : [],
        groups: admin ? db.exec("SELECT id,name FROM groups ORDER BY name").toArray() : [],
        grants: admin ? db.exec("SELECT subject,role FROM space_grants WHERE space=?", space).toArray() : [],
        pending: admin ? members.filter((m) => requests.has(m.id)) : [],
        notices: db
          .exec(
            "SELECT seq,author,item,created,seen,action FROM space_notices WHERE space=? AND user=? ORDER BY seq DESC LIMIT 60",
            space,
            actor,
          )
          .toArray(),
      };
    }
    if (!get && op === "seen") {
      db.exec("UPDATE space_notices SET seen=1 WHERE space=? AND user=?", space, actor);
      return { ok: true };
    }
    if (op === "search" && !get) {
      const q = short(b.query).toLowerCase();
      return this.search(space, actor, admin, q);
    }
    if (op === "copyTables" && !get) {
      check(internalCopy && editor);
      const tables = copyTables(db, actor, space, b.snapshots as Parameters<typeof copyTables>[3]);
      for (const key of tables) this.audit(actor, "space.copyTable", key);
      return { id: tables[0], tables };
    }
    if (op === "create" && !get) {
      check(editor);
      const kind = b.kind as ItemKind;
      check(kinds.includes(kind), "内容类型无效", 400);
      const title = short(b.title, 240),
        key = crypto.randomUUID();
      const text = content(b.text ?? "");
      if (kind === "table") new SpaceTables(db, key, actor, admin).create(b.fields);
      if (kind === "file") {
        const data = content(b.bytes, 8 * 1024 * 1024);
        check(data && data.length % 4 === 0 && /^[a-zA-Z0-9+/]+={0,2}$/.test(data), "文件无效", 400);
        for (let i = 0; i < data.length; i += 500000)
          db.exec("INSERT INTO space_files VALUES(?,?,?)", key, i, data.slice(i, i + 500000));
      }
      const extra = kind === "task" ? this.task(s, actor, key, b) : kind === "memory" ? { approved: false } : {};
      db.exec(
        "INSERT INTO space_items VALUES (?,?,?,?,1,?,?,0,?)",
        space,
        key,
        title,
        kind,
        actor,
        now,
        JSON.stringify(extra),
      );
      db.exec("INSERT INTO space_versions VALUES (?,1,?,?,?)", key, text, actor, now);
      if (kind === "table") new TeamEngine(db, key, actor, true).validate();
      this.audit(actor, "space.create." + kind, key);
      return { id: key };
    }
    check(id, "内容不存在", 404);
    const row = db
      .exec<ItemRow>(`SELECT ${itemCols} FROM space_items WHERE id=? AND space=?`, id, space)
      .toArray()[0];
    check(row && (!row.deleted || (op === "restore" && editor)), "内容不存在", 404);
    const item = meta(row);
    const sheet = new SpaceTables(db, id, actor, admin, this.pages);
    const text = ["page", "summary", "cell"].includes(op) ? "" : this.version(id, item.rev);
    if (get) {
      if (op === "file" && item.kind === "file")
        return {
          bytes: db
            .exec<{ data: string }>("SELECT data FROM space_files WHERE item=? ORDER BY part", id)
            .toArray()
            .map((r) => r.data)
            .join(""),
        };
      if (op === "version") return { text: this.version(id, Number(seg[4])) };
      check(op === "item" || op === "detail", "内容不存在", 404);
      return {
        ...item,
        text,
        sheet: op === "item" && item.kind === "table" ? sheet.read() : undefined,
        history: db
          .exec("SELECT rev,author,modified FROM space_versions WHERE item=? ORDER BY rev DESC LIMIT 100", id)
          .toArray(),
        comments: db.exec("SELECT * FROM space_comments WHERE item=? ORDER BY rowid", id).toArray(),
      };
    }
    if (op === "page" || op === "summary") {
      check(item.kind === "table", "表格不存在", 404);
      if (internalAI) check(rank >= 1);
      return op === "page" ? sheet.read(b) : sheet.summary(b);
    }
    if (op === "context") {
      check(rank >= 1 && item.kind === "chat" && internalAI);
      const question = short(b.text, 4000);
      const memories = this.list(space)
        .filter((i) => i.kind === "memory" && i.approved && !i.deleted)
        .slice(0, 16);
      const ids = Array.isArray(b.sources) ? b.sources.slice(0, 5) : [];
      const refs = this.list(space).filter(
        (i) => ids.includes(i.id) && !i.deleted && ["note", "meeting"].includes(i.kind),
      );
      const sources = [...memories, ...refs].map((i) => ({
        title: i.title,
        text: this.version(i.id, i.rev).slice(0, 3000),
      }));
      const thread = db
        .exec("SELECT text,ai FROM space_comments WHERE item=? ORDER BY rowid DESC LIMIT 12", id)
        .toArray()
        .reverse();
      return { question, thread, sources, version: s.version };
    }
    if (op === "comment" || op === "answer") {
      check(rank >= 1);
      const reply = typeof b.reply === "string" ? b.reply : "";
      if (reply)
        check(
          db.exec("SELECT 1 FROM space_comments WHERE item=? AND id=?", id, reply).toArray().length,
          "评论不存在",
          404,
        );
      const mention = typeof b.mention === "string" ? b.mention : "";
      if (mention) check(this.members().some((m) => m.id === mention && this.rank(s, mention) >= 0));
      const message = short(b.text, 12000);
      const comment = crypto.randomUUID();
      db.exec(
        "INSERT INTO space_comments VALUES(?,?,?,?,?,?,?,0,0)",
        id,
        comment,
        actor,
        message,
        now,
        reply,
        mention,
      );
      if (op === "answer") {
        check(internalAI && item.kind === "chat" && b.version === s.version);
        db.exec(
          "INSERT INTO space_comments VALUES(?,?,?,?,?,?,?,0,1)",
          id,
          crypto.randomUUID(),
          actor,
          short(b.answer, 50000),
          now,
          comment,
          "",
        );
      }
      const receivers = new Set<string>([mention, item.author]);
      if (reply)
        receivers.add(String(db.exec("SELECT author FROM space_comments WHERE id=?", reply).one().author));
      for (const who of receivers)
        if (this.rank(s, who) >= 0) this.notify(space, who, actor, id, who === mention ? "mention" : "comment");
    } else if (op === "resolve") {
      check(editor);
      check(
        db.exec("UPDATE space_comments SET resolved=1-resolved WHERE item=? AND id=?", id, short(b.comment))
          .rowsWritten,
        "评论不存在",
        404,
      );
    } else if (
      [
        "addField",
        "acceptCell",
        "rejectCell",
        "columns",
        "view",
        "addRow",
        "cell",
        "deleteRow",
        "restoreRow",
      ].includes(op)
    ) {
      check(item.kind === "table", "表格不存在", 404);
      if (op === "addField" || op === "columns" || (op === "view" && b.shared === true))
        check(item.rev === b.rev, "表格设置已变化，请刷新", 409);
      if (op === "acceptCell") {
        check(admin);
        const applicant = db
          .exec<{ author: string }>("SELECT author FROM space_pending WHERE id=? AND item=?", short(b.id), id)
          .toArray()[0];
        check(applicant && this.rank(s, applicant.author) >= 2);
      }
      const result = sheet.change(op, b, editor);
      if (op === "columns" || op === "acceptCell" || op === "restoreRow" || result?.scheduled) this.deadlines(id);
      if (op === "view" && !b.shared) return { ok: true };
      db.exec("UPDATE space_items SET modified=? WHERE id=?", now, id);
      if (op === "addField" || op === "columns" || op === "view") {
        db.exec("UPDATE space_items SET rev=rev+1 WHERE id=?", id);
        db.exec("INSERT INTO space_versions VALUES(?,?,?,?,?)", id, item.rev + 1, text, actor, now);
      }
      this.audit(actor, result?.pending ? "space.propose" : "space." + op, id);
      return { ok: true, ...result };
    } else {
      check(editor);
      let next = text,
        extra = JSON.parse(row.extra),
        title = item.title;
      let deleted = item.deleted,
        merged = false;
      if (op === "save" && (item.kind === "note" || item.kind === "meeting")) {
        next = content(b.text);
        if (b.rev !== item.rev) {
          check(
            typeof b.rev === "number" && Number.isInteger(b.rev) && b.rev > 0 && b.rev < item.rev,
            "内容已更改，请刷新",
            409,
          );
          const base = this.version(id, b.rev);
          const result = merge3(base, text, next);
          if (!result.ok) throw new SpaceError("同一段内容已被修改", 409, { current: text, rev: item.rev });
          next = content(result.text);
          merged = true;
        }
      } else {
        check(b.rev === item.rev, "内容已更改，请刷新", 409);
        if (op === "delete" || op === "restore") {
          check(admin || item.author === actor);
          deleted = op === "delete" ? now : 0;
        } else if (op === "rename") title = short(b.title, 240);
        else if (op === "task" && item.kind === "task") extra = this.task(s, actor, id, b);
        else if (op === "approve" && item.kind === "memory") {
          check(admin);
          extra.approved = !item.approved;
        } else if (op === "save" && ["task", "memory", "chat"].includes(item.kind)) {
          next = content(b.text);
          if (item.kind === "memory") extra.approved = false;
        } else throw new SpaceError("无效请求");
      }
      if (item.kind === "memory" && op === "rename") extra.approved = false;
      db.exec("INSERT INTO space_versions VALUES(?,?,?,?,?)", id, item.rev + 1, next, actor, now);
      db.exec(
        "UPDATE space_items SET rev=rev+1,modified=?,title=?,extra=?,deleted=? WHERE id=?",
        now,
        title,
        JSON.stringify(extra),
        deleted,
        id,
      );
      this.audit(actor, "space." + op, id);
      return { ok: true, merged, rev: item.rev + 1 };
    }
    db.exec("UPDATE space_items SET modified=? WHERE id=?", now, id);
    this.audit(actor, "space." + op, id);
    return { ok: true };
  }

  private task(s: SpaceRow, actor: string, id: string, b: Form) {
    const assignee = short(b.assignee ?? actor, 256);
    check(
      this.members().some((m) => m.id === assignee && this.rank(s, assignee) >= 2),
      "请选择有编辑权限的负责人",
      400,
    );
    const due = content(b.due ?? "", 10);
    check(
      !due ||
        (/^\d{4}-\d{2}-\d{2}$/.test(due) &&
          Number.isFinite(Date.parse(due)) &&
          new Date(due).toISOString().startsWith(due)),
      "日期无效",
      400,
    );
    this.notify(s.id, assignee, actor, id, "task");
    return { assignee, due, done: b.done === true };
  }
}
