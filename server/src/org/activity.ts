import type { Item, Activity } from "./spaceTypes";
import { check, short, type Form } from "./spaceError";
import { TeamEngine } from "./teamEngine";

export function initActivity(db: SqlStorage) {
  db.exec(`CREATE TABLE IF NOT EXISTS space_activity(
 id TEXT PRIMARY KEY,item TEXT,author TEXT,created INTEGER,action TEXT,body TEXT,
 rev INTEGER,target TEXT,field TEXT,snapshot TEXT,reply TEXT,mention TEXT,resolved INTEGER,restrictedTo TEXT);
 CREATE INDEX IF NOT EXISTS activity_target ON space_activity(item,target,created);
 CREATE INDEX IF NOT EXISTS activity_rev ON space_activity(item,rev);
 CREATE INDEX IF NOT EXISTS edits_target ON space_edits(item,rowId,seq);`);
}
export function record(
  db: SqlStorage,
  item: string,
  author: string,
  action: string,
  body: string,
  rev: number,
  {
    target = "",
    field = "",
    snapshot = "",
    reply = "",
    mention = "",
    restrictedTo = "",
  }: {
    target?: string;
    field?: string;
    snapshot?: string;
    reply?: string;
    mention?: string;
    restrictedTo?: string;
  } = {},
) {
  const id = crypto.randomUUID();
  db.exec(
    "INSERT INTO space_activity VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?)",
    id,
    item,
    author,
    Date.now(),
    action,
    body,
    rev,
    target,
    field,
    snapshot,
    reply,
    mention,
    restrictedTo,
  );
  return id;
}
type Row = Activity & Record<string, SqlStorageValue>;
export function tableVersion(engine: TeamEngine) {
  return engine.reviewVersion();
}
export function activity(
  db: SqlStorage,
  item: Item,
  actor: string,
  rank: number,
  op: string,
  b: Form,
  notify: (id: string) => void,
) {
  const target = b.row ? short(b.row) : "",
    field = b.field ? short(b.field) : "";
  const engine = item.kind === "table" ? new TeamEngine(db, item.id, actor, rank >= 3) : undefined;
  const columns =
    engine?.visible()!.columns.filter((f) => !f.reverse && f.type !== "formula" && f.type !== "relation") ?? [];
  const fields = columns.map((f) => f.id);
  let versions: Record<string, number> = {};
  if (target) {
    check(engine);
    const row = engine.raw(item.id, "AND id=?", [target])[0];
    check(row && !row.deleted, "记录不存在", 404);
    versions = row.versions;
  }
  check(!field || (!!target && fields.includes(field)));
  const snapshot = (key: string, values = versions) =>
    key ? String(values[key] ?? 0) : JSON.stringify(fields.map((k) => [k, values[k] ?? 0]));
  const stamp = engine && !target ? tableVersion(engine) : snapshot(field);
  const visible = (r: Row) => !r.field || fields.includes(r.field);
  if (op === "activity") {
    // Apply the same current visibility to edits and reviews before filtering/paging.
    const args: (string | number)[] = [item.id];
    const rowClause = (key: string) => {
      if (target || !engine) {
        args.push(target);
        return key + "=?";
      }
      const scope = engine.scope();
      args.push(...scope.args);
      return "(" + key + "='' OR " + key + " IN (SELECT id FROM space_rows WHERE " + scope.where + "))";
    };
    let sql = `SELECT id,author,created,action,body,rev,field,snapshot,reply,mention,resolved,target FROM space_activity WHERE item=? AND ${rowClause("target")}
   AND (field='' OR field IN (SELECT value FROM json_each(?)))`;
    args.push(JSON.stringify(fields));
    if (rank < 3) {
      sql += " AND (restrictedTo='' OR restrictedTo=?)";
      args.push(actor);
    }
    if (engine) {
      args.push(item.id);
      sql += ` UNION ALL SELECT 'e'||seq,author,created,'cell',json_array(old,value),0,field,'','','',0,rowId
    FROM space_edits WHERE item=? AND ${rowClause("rowId")} AND field IN (SELECT value FROM json_each(?))`;
      args.push(JSON.stringify(fields));
    }
    if (!target) {
      sql += ` UNION ALL SELECT 'v'||rev,author,modified,'version','',rev,'','','','',0,'' FROM space_versions WHERE item=?
    UNION ALL SELECT id,author,created,'comment',text,0,'','',reply,mention,resolved,'' FROM space_visible_comments_v2 WHERE item=?`;
      args.push(item.id, item.id);
    }
    args.push(Number(b.since) || 0);
    const filters: string[] = b.open === true ? ["resolved=0"] : [];
    for (const [key, value] of Object.entries({ author: b.author, action: b.action, field }))
      if (value) {
        filters.push(key + "=?");
        args.push(short(value, 256));
      }
    const offset = Math.max(0, Math.trunc(Number(b.offset) || 0));
    const rows = db
      .exec<Row>(
        "SELECT * FROM (" +
          sql +
          ") WHERE created>=?" +
          filters.map((f) => " AND " + f).join("") +
          " ORDER BY created DESC,id DESC LIMIT 51 OFFSET ?",
        ...args,
        offset,
      )
      .toArray();
    const targets = [...new Set(rows.filter((r) => r.target).map((r) => r.target))];
    const byId = new Map(
      targets.length && engine
        ? engine
            .raw(item.id, "AND id IN (SELECT value FROM json_each(?))", [JSON.stringify(targets)])
            .map((r) => [r.id, r])
        : [],
    );
    function changed(r: Row) {
      if (!r.snapshot) return false;
      if (r.rev !== item.rev) return true;
      if (!r.target) return r.snapshot !== stamp;
      const current = byId.get(r.target)?.versions;
      if (!current) return true;
      if (r.field) return r.snapshot !== snapshot(r.field, current);
      const before = new Map<string, number>(JSON.parse(String(r.snapshot)));
      return fields.some((key) => before.has(key) && before.get(key) !== (current[key] ?? 0));
    }
    return {
      more: rows.length > 50,
      events: rows.slice(0, 50).map((row) => {
        const { snapshot: _, ...r } = row;
        return {
          ...r,
          rowName: byId.get(r.target)?.cells[fields[0]]?.slice(0, 80),
          column: columns.find((f) => f.id === r.field)?.name,
          stale: changed(row),
        };
      }),
    };
  }
  check(rank >= 1);
  const reply = b.reply ? short(b.reply) : "";
  const parent = reply
    ? db
        .exec<Row>("SELECT * FROM space_activity WHERE item=? AND target=? AND id=?", item.id, target, reply)
        .toArray()[0]
    : undefined;
  if (reply)
    check(
      parent && visible(parent) && parent.field === field && ["agree", "change", "review"].includes(parent.action),
    );
  if (op === "resolveReview") {
    check(parent && (rank >= 2 || parent.author === actor));
    check(!parent.resolved, "内容已更改，请刷新", 409);
    db.exec("UPDATE space_activity SET resolved=1 WHERE id=?", reply);
    record(db, item.id, actor, "resolved", "", item.rev, { target, field, reply });
    notify(parent.author);
    return { ok: true };
  }
  const action = short(b.action);
  check(["agree", "change", "review"].includes(action), "无效请求", 400);
  check(
    b.rev === item.rev &&
      ((!target && (!engine || b.tableVersion === stamp)) ||
        (!!target &&
          (field
            ? b.version === (versions[field] ?? 0)
            : JSON.stringify(fields.map((k) => [k, (b.versions as Form)?.[k] ?? 0])) === snapshot("")))),
    "内容已更改，请刷新",
    409,
  );
  const mention = b.mention ? short(b.mention, 256) : "";
  const body = action === "agree" && !b.text ? "" : short(b.text, 4000);
  const id = record(db, item.id, actor, action, body, item.rev, {
    target,
    field,
    snapshot: stamp,
    reply,
    mention,
  });
  for (const user of new Set([parent?.author ?? item.author, mention])) if (user) notify(user);
  return { id };
}
