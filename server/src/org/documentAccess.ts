import { check, short, type Form } from "./spaceError";

import {
  roles,
  type SpaceRole,
  documentRoles,
  type AccessRule,
  type Policy,
  type DocumentRole,
} from "./spaceTypes";
export const level = (role: DocumentRole) => [0, 1, 1.5, 2][documentRoles.indexOf(role)];
export function initAccess(db: SqlStorage) {
  db.exec(`CREATE TABLE IF NOT EXISTS document_access (
    item TEXT PRIMARY KEY,version INTEGER NOT NULL,inherit INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS document_grants (
    item TEXT,subject TEXT,role TEXT,PRIMARY KEY(item,subject));
    CREATE INDEX IF NOT EXISTS granted_documents ON document_grants(subject,item);`);
}
export function policy(db: SqlStorage, item: string): Policy {
  const p = db
    .exec<{ version: number; inherit: number }>("SELECT * FROM document_access WHERE item=?", item)
    .toArray()[0];
  const rules = db
    .exec<AccessRule>("SELECT subject,role FROM document_grants WHERE item=? ORDER BY subject", item)
    .toArray();
  return { version: p?.version ?? 0, inherit: p?.inherit !== 0, rules };
}
export function grant(db: SqlStorage, item: string, actor: string) {
  return Math.max(
    -1,
    ...db
      .exec<{ role: DocumentRole }>(
        `SELECT role FROM document_grants WHERE item=? AND
    (subject=? OR subject IN (SELECT 'g:'||group_id FROM team_groups WHERE user_id=?))`,
        item,
        "u:" + actor,
        actor,
      )
      .toArray()
      .map((r) => level(r.role)),
  );
}
export function excluded(db: SqlStorage, actor: string, space?: string) {
  return db
    .exec<{ item: string }>(
      `SELECT a.item FROM document_access a
    JOIN space_items i ON i.id=a.item JOIN spaces s ON s.id=i.space
    WHERE a.inherit=0 AND s.owner<>? AND (?='' OR i.space=?) AND NOT EXISTS
    (SELECT 1 FROM document_grants g WHERE g.item=a.item AND
    (g.subject=? OR g.subject IN (SELECT 'g:'||group_id FROM team_groups WHERE user_id=?)))`,
      actor,
      space ?? "",
      space ?? "",
      "u:" + actor,
      actor,
    )
    .toArray()
    .map((r) => r.item);
}
export function setAccess(db: SqlStorage, item: string, body: Form) {
  const previous = policy(db, item);
  check(body.version === previous.version, "授权已更新，请刷新", 409);
  check(
    typeof body.inherit === "boolean" && Array.isArray(body.rules) && body.rules.length <= 400,
    "无效授权",
    400,
  );
  const seen = new Set<string>();
  const rules = body.rules.map((raw: unknown) => {
    check(raw && typeof raw === "object", "授权无效", 400);
    const { subject, role } = raw as AccessRule;
    check(documentRoles.includes(role) && !seen.has(subject), "重复或无效授权", 400);
    const id = short(subject, 258).slice(2);
    check(
      subject === "u:" + id
        ? db.exec("SELECT 1 FROM members WHERE user_id=? AND status IN ('active','sample')", id).toArray()
            .length
        : subject === "g:" + id && db.exec("SELECT 1 FROM groups WHERE id=?", id).toArray().length,
      "成员或用户组不存在",
      400,
    );
    seen.add(subject);
    return { subject, role };
  });
  db.exec("INSERT OR REPLACE INTO document_access VALUES(?,?,?)", item, previous.version + 1, +body.inherit);
  db.exec("DELETE FROM document_grants WHERE item=?", item);
  for (const rule of rules)
    db.exec("INSERT INTO document_grants VALUES(?,?,?)", item, rule.subject, rule.role);
  return policy(db, item);
}

// A document grant must never authorize a room operation or the referenced
// tables, sibling files, bulk queries or context of the parent room.
export const directOps = new Set(["pin",
  "pinMeta",
  "detail",
  "item",
  "version",
  "file",
  "activity",
  "review",
  "resolveReview",
  "comment",
  "resolve",
  "page",
  "view",
  "renderView",
  "analytics",
  "summary",
  "cell",
  "save",
  "presence",
  "evidence",
  "dictation",
  "descriptor",
]);

export function folderRank(db: SqlStorage, s: { id: string; owner: string }, uid: string) {
  if (s.owner === uid) return 4;
  const grants = db.exec<{ role: SpaceRole }>(
    `WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT t.parent FROM team_tree t
        JOIN chain c ON t.child=c.id JOIN spaces parent ON parent.id=t.parent WHERE t.inherit=1 AND parent.archived=0)
       SELECT CASE WHEN space<>? AND role='admin' THEN 'editor' ELSE role END role FROM space_grants WHERE space IN (SELECT id FROM chain) AND
      (subject='*' OR subject=? OR subject IN (
        WITH RECURSIVE mine(id) AS (SELECT group_id FROM group_members WHERE user_id=?
        UNION SELECT parent FROM team_tree JOIN mine ON child=mine.id)
        SELECT 'g:'||id FROM mine))`,
    s.id,
    s.id,
    "u:" + uid,
    uid,
  );
  return Math.max(-1, ...grants.toArray().map((g) => roles.indexOf(g.role)));
}

/// 单条递归 CTE 算出用户当前可读的全部未归档空间 ID（与逐个空间调用 folderRank>=0 等价）
export function readableSpaceIds(db: SqlStorage, uid: string): Set<string> {
  const rows = db.exec<{ id: string }>(
    `WITH RECURSIVE
      mine(id) AS (
        SELECT group_id FROM group_members WHERE user_id=?
        UNION
        SELECT t.parent FROM team_tree t JOIN mine m ON t.child=m.id
      ),
      granted(id) AS (
        SELECT DISTINCT g.space FROM space_grants g
        JOIN spaces s ON s.id=g.space
        WHERE s.archived=0 AND (g.subject='*' OR g.subject=? OR g.subject IN (SELECT 'g:'||id FROM mine))
      ),
      inherited(id) AS (
        SELECT id FROM granted
        UNION
        SELECT t.child FROM team_tree t
        JOIN inherited i ON t.parent=i.id
        JOIN spaces child ON child.id=t.child
        WHERE t.inherit=1 AND child.archived=0
      )
    SELECT s.id FROM spaces s
    WHERE s.archived=0 AND (s.owner=? OR s.id IN (SELECT id FROM inherited))`,
    uid,
    "u:" + uid,
    uid,
  ).toArray();
  return new Set(rows.map((r) => r.id));
}
