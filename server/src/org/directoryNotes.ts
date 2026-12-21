import type { DemoContacts } from "./demoRoster";
import { definitions, generatedSection, type DirectoryKind } from "./directoryTypes";
import { DEFAULT_TEMPLATES, nowParts, renderTemplate } from "../notes/template";
import { parseTags } from "../notes/paths";
import { documentName, type Field, type ItemKind } from "./spaceTypes";

const keys = Object.keys(definitions) as DirectoryKind[];

// Coalesce bulk imports and group membership changes. No directory scan on normal reads.
export function initDirectoryNotes(db: SqlStorage) {
  db.exec(`INSERT OR IGNORE INTO kv VALUES('directory.dirty','1');
    UPDATE kv SET value='1' WHERE key='directory.dirty' AND EXISTS (
      SELECT 1 FROM space_items WHERE kind='note' AND json_extract(extra,'$.directory') IS NOT NULL
    );
    UPDATE kv SET value='1' WHERE key='directory.dirty' AND EXISTS (
      SELECT 1 FROM space_tables, json_each(config,'$.fields') field
      WHERE json_extract(field.value,'$.id')='demoEmail'
        AND json_extract(field.value,'$.name')='模拟邮箱'
    );
    CREATE UNIQUE INDEX IF NOT EXISTS directory_note ON space_items(space,json_extract(extra,'$.directory'))
      WHERE json_extract(extra,'$.directory') IS NOT NULL;`);
  for (const table of ["members", "groups", "group_members", "team_tree"]) {
    for (const action of ["INSERT", "UPDATE", "DELETE"]) {
      const when =
        table === "members" && action === "UPDATE"
          ? "WHEN NEW.name IS NOT OLD.name OR NEW.status IS NOT OLD.status"
          : "";
      db.exec(`CREATE TRIGGER IF NOT EXISTS directory_${table}_${action} AFTER ${action} ON ${table} ${when}
        BEGIN UPDATE kv SET value='1' WHERE key='directory.dirty' AND value='0'; END;`);
    }
  }
}

// Names are untrusted display values, never Markdown, links, mentions or query blocks.
function label(name: string) {
  return name
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ")
    .trim()
    .replace(/[\\`*_{}\[\]()<>#!|~$@]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0));
}

type Person = { id: string; name: string | null };
type Department = { id: string; name: string; parent: string | null };
export function directoryLists(
  people: Person[],
  groups: Department[],
  assignments: { user: string; department: string }[],
  demo?: DemoContacts,
) {
  const byID = new Map(groups.map((g) => [g.id, g]));
  const names = new Map(people.map((p) => [p.id, label(p.name || "") || label(p.id)]));
  const members = new Map(groups.map((g) => [g.id, [] as string[]]));
  const teams = new Map(people.map((p) => [p.id, [] as string[]]));
  const memberships = new Map(people.map(p => [p.id, [] as string[]]));
  const paths = new Map(
    groups.map((g) => {
      const parts: string[] = [];
      let current: Department | undefined = g;
      while (current && parts.length < groups.length) {
        parts.unshift(label(current.name));
        current = current.parent ? byID.get(current.parent) : undefined;
      }
      return [g.id, parts.join(" / ")];
    }),
  );
  for (const a of assignments) {
    const member = names.get(a.user),
      path = paths.get(a.department);
    if (member && path) {
      members.get(a.department)!.push(member);
      teams.get(a.user)!.push(path);
      memberships.get(a.user)!.push("d:" + a.department);
    }
  }
  const departments = [...paths]
    .sort((a, b) => a[1].localeCompare(b[1], "zh"))
    .map(([id, path]) => {
      const list = members.get(id)!.sort((a, b) => a.localeCompare(b, "zh"));
      return "### " + path + " · " + list.length + " 人\n\n" + (list.join("、") || "暂无直属成员");
    });
  return {
    people: people
      .map((p) => "- **" + names.get(p.id) + "**　" + (teams.get(p.id)!.sort().join("、") || "未分配部门"))
      .join("\n"),
    rows: {
      people: people.map(p => ({
        id: "p:" + p.id,
        cells: {
          name: names.get(p.id)!,
          ...(demo ? { demoEmail: demo.get(p.id)?.email ?? "" } : {}),
          teams: JSON.stringify(memberships.get(p.id)!.sort()),
          path: teams.get(p.id)!.sort().join("、") || "未分配部门",
        },
      })),
      departments: groups.map(g => ({
        id: "d:" + g.id,
        cells: {
          name: label(g.name),
          path: paths.get(g.id)!,
          count: String(members.get(g.id)!.length),
        },
      })),
    },
    departments: departments.join("\n\n") || "暂无部门",
  };
}

function intro(kind: DirectoryKind, title: string) {
  const template = DEFAULT_TEMPLATES.find((t) => t.name === definitions[kind].template)!;
  // Reuse the template's properties, title and first writing area. Its individual
  // contact history and customer follow-up queries do not describe a directory.
  const prefix = template.content
    .split("{{cursor}}")[0]
    .replace("关系: 客户", "关系: 内部")
    .replace(/^> 关系写.*\n+/m, "");
  const summary =
    kind === "people"
      ? "按成员查找所属部门，一人可归属多个部门。"
      : "按部门查看组织层级，人数仅统计直属成员。";
  return renderTemplate(prefix, { title, date: nowParts("UTC") }).text + summary + "\n";
}

function directoryFields(kind: DirectoryKind, sibling: string, demo?: DemoContacts): Field[] {
  const field = (id: string, name: string, type: Field["type"] = "text"): Field =>
    ({ id, name, type, access: "read" });
  return kind === "people" ? [
    field("name", "姓名"),
    { ...field("teams", "所属部门", "relation"), target: { table: sibling }, inverse: "members" },
    field("path", "部门路径"),
    ...(demo ? [field("demoEmail", "邮箱")] : []),
  ] : [
    field("name", "部门名称"),
    field("path", "部门路径"),
    field("count", "直属人数", "number"),
    { ...field("members", "直属成员", "relation"), target: { table: sibling }, inverse: "teams", reverse: true },
  ];
}

// Keep item and row IDs stable for reviews, references and personal views.
// The version text is a searchable projection, never an editable second directory.
function syncRows(db: SqlStorage, item: string, owner: string, fields: Field[],
                  rows: { id: string; cells: Record<string, string> }[]) {
  const previous = new Map(db.exec<{id:string;data:string}>(
    "SELECT id,data FROM space_rows WHERE item=?", item).toArray().map(r => [r.id,r.data]));
  const config = JSON.stringify({ fields, ownOnly: false, sharedView: "" });
  db.exec("INSERT OR IGNORE INTO space_tables(item,config) VALUES(?,?)", item, config);
  // Existing demo directories predate the contact column. Preserve layouts and row access.
  if (fields.some(f => f.id === "demoEmail")) {
    db.exec("UPDATE space_tables SET config=json_set(config,'$.fields',json(?)) WHERE item=?",
      JSON.stringify(fields), item);
  }
  let changed = false;
  for (const row of rows) {
    const data = JSON.stringify({ cells: row.cells, versions: {} });
    if (previous.get(row.id) !== data) {
      db.exec(`INSERT INTO space_rows VALUES(?,?,?,?,0)
        ON CONFLICT(item,id) DO UPDATE SET data=excluded.data`, item, row.id, owner, data);
      changed = true;
    }
    previous.delete(row.id);
  }
  for (const id of previous.keys()) db.exec("DELETE FROM space_rows WHERE item=? AND id=?", item, id);
  if (changed || previous.size)
    db.exec(`UPDATE space_tables SET generation=generation+1,
      bytes=(SELECT coalesce(sum(length(cast(data AS BLOB))),0) FROM space_rows WHERE item=?) WHERE item=?`, item, item);
  return changed || previous.size > 0;
}

type Note = { kind: ItemKind; id: string; rev: number; title: string; text: string; directory: DirectoryKind };
export function syncDirectoryNotes(db: SqlStorage, demo?: DemoContacts) {
  const room = db
    .exec<{
      space: string;
      owner: string;
    }>("SELECT space,owner FROM space_categories JOIN spaces ON spaces.id=space WHERE category='common'")
    .toArray()[0];
  if (!room) return;
  const existing = db
    .exec<Note>(
      `SELECT i.kind,i.id,i.rev,i.title,v.text,json_extract(i.extra,'$.directory') directory
    FROM space_items i JOIN space_versions v ON v.item=i.id AND v.rev=i.rev
    WHERE i.space=? AND json_extract(i.extra,'$.directory') IS NOT NULL`,
      room.space,
    )
    .toArray();
  const titles = new Set(
    existing.length === keys.length
      ? []
      : db
          .exec<{ title: string; kind: ItemKind }>(
            "SELECT title,kind FROM space_items WHERE space=?",
            room.space,
          )
          .toArray()
          .map((i) => documentName(i.title, i.kind).toLowerCase()),
  );
  const lists = directoryLists(
    db
      .exec<Person>(
        "SELECT user_id id,name FROM members WHERE status IN ('active','sample') ORDER BY name,user_id",
      )
      .toArray(),
    db
      .exec<Department>("SELECT id,name,parent FROM groups LEFT JOIN team_tree ON child=id ORDER BY name,id")
      .toArray(),
    db
      .exec<{
        user: string;
        department: string;
      }>("SELECT user_id user,group_id department FROM group_members")
      .toArray(),
    demo,
  );
  const docs = keys.map((kind) => {
    const prior = existing.find((item) => item.directory === kind);
    let title: string = definitions[kind].title;
    for (let n = 2; !prior && (titles.has(title.toLowerCase()) || titles.has((title + ".md").toLowerCase())); n++)
      title = definitions[kind].title + " (" + n + ")";
    return { kind, id: prior?.id ?? crypto.randomUUID(), prior, title: prior?.title ?? title };
  });
  const now = Date.now();
  for (const { kind, id, prior, title } of docs) {
    const sibling = docs.find((d) => d.kind !== kind)!;
    const prefix = prior
      ? prior.text.slice(0, prior.text.length - generatedSection(kind, prior.text).length)
      : intro(kind, title);
    const text =
      prefix +
      "\n## " +
      definitions[kind].heading +
      "\n\n" +
      "由组织通讯录自动更新　·　[[" +
      sibling.title +
      "]]\n\n" +
      lists[kind] +
      "\n";
    const changed = syncRows(db, id, room.owner, directoryFields(kind, sibling.id, demo), lists.rows[kind]);
    if (prior?.kind === "table" && prior.text === text && !changed) continue;
    const rev = (prior?.rev ?? 0) + 1;
    if (!prior)
      db.exec(
        "INSERT INTO space_items VALUES(?,?,?,'table',1,?,?,0,?)",
        room.space,
        id,
        title,
        room.owner,
        now,
        JSON.stringify({ directory: kind, tags: parseTags(text) }),
      );
    else db.exec("UPDATE space_items SET kind='table',rev=?,modified=? WHERE id=?", rev, now, id);
    db.exec("INSERT INTO space_versions VALUES(?,?,?,?,?)", id, rev, text, "组织通讯录", now);
  }
  db.exec("UPDATE kv SET value='0' WHERE key='directory.dirty'");
}
