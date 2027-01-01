import { canonicalType } from "../notes/pagetypes";
import { baseName } from "../notes/paths";
import { propAlias, type PageEntry } from "../notes/pages";
import { FOLDER_NAMES } from "../notes/lang";
import { LIMITS } from "./types";
import type { TablesService } from "./index";

export type DirectorySource = { pages: PageEntry[]; exclude: string[] };
export function needsDirectories(sql: SqlStorage) {
  return !sql.exec("SELECT 1 FROM tbl_meta WHERE k='personal.directories'").toArray().length;
}

const key = (s: string) => s.trim().normalize("NFC").toLowerCase().replace(/\.md$/i, "");
const title = (p: PageEntry) => (p.title?.trim() || baseName(p.path)).slice(0,LIMITS.cellChars);
const value = (p: PageEntry, name: string) => {
  const v = propAlias(p.props, name);
  return (Array.isArray(v) ? v.join("、") : String(v ?? "")).slice(0, LIMITS.cellChars);
};

// Import once, inside the caller's transaction. Keep the original notes and
// backlinks intact. Subsequent edits (including deletion) belong to the user.
export function seedDirectories(sql: SqlStorage, tables: TablesService, source: DirectorySource, en = false) {
  if (tables.list().length + 2 > LIMITS.tables) return;
  const skip = [...source.exclude, ...Object.values(FOLDER_NAMES).flatMap(f => [f.skills, f.templates])]
    .filter(Boolean).map(folder => key(folder) + "/");
  const pages = source.pages.filter(p => !skip.some(prefix => key(p.path).startsWith(prefix)));
  const orgs = pages.filter(p => canonicalType(p.type) === "组织");
  const people = pages.filter(p => canonicalType(p.type) === "人");
  if (Math.max(orgs.length, people.length) > LIMITS.rowsPerTable) return;
  const label = (zh: string, english: string) => en ? english : zh;
  const person = label("人", "People"), organization = label("组织", "Organizations");
  const name = label("姓名", "Name"), orgName = label("组织名称", "Organization");
  const sourcePath = label("来源文档", "Source note"), notes = label("备注", "Notes");
  const role = label("职位", "Role"), email = label("邮箱", "Email"), phone = label("电话", "Phone");
  const relationship = label("关系", "Relationship"), industry = label("行业", "Industry"), site = label("网站", "Website");
  const text = (name: string) => ({ name, type: "text" as const });
  const companies = tables.createTable({ name: organization, columns: [orgName, relationship, industry, site].map(text) }, false);
  const contacts = tables.createTable({ name: person, columns: [text(name)] }, false);
  tables.addColumn(contacts.id, { name: organization, type: "relation", target: { table: companies.id }, inverseName: label("联系人", "Contacts") });
  for (const field of [role, phone, email]) tables.addColumn(contacts.id, text(field));
  for (const table of [companies, contacts]) {
    tables.addColumn(table.id, text(notes));
    if ((table === companies ? orgs : people).length) tables.addColumn(table.id, text(sourcePath));
  }

  const matches = new Map<string, string | null>();
  for (let i = 0; i < orgs.length; i += 500) {
    const batch = orgs.slice(i, i + 500);
    const rows = tables.insertRows(companies.id, batch.map(p => ({
      [orgName]: title(p), [industry]: value(p, "行业"), [site]: value(p, "网站"),
      [relationship]: value(p, "关系"), [sourcePath]: p.path,
    })), { by: null });
    batch.forEach((p, j) => {
      for (const ref of new Set([p.path, title(p), baseName(p.path), ...value(p, "aliases").split("、")].map(key))) {
        if (ref) matches.set(ref, matches.has(ref) ? null : rows[j].id);
      }
    });
  }
  for (let i = 0; i < people.length; i += 500) {
    tables.insertRows(contacts.id, people.slice(i, i + 500).map(p => {
      const refs = value(p, "组织").match(/\[\[[^\]]+\]\]|[^,，、;；\n\[]+/g) ?? [];
      const ids: string[] = [], unresolved: string[] = [];
      for (const ref of refs) {
        const target = ref.trim().replace(/^\[\[([^|#\]]+).*\]\]$/, "$1");
        const id = matches.get(key(target));
        if (id) ids.push(id);
        else if (target) unresolved.push(target);
      }
      return {
        [name]: title(p), [organization]: ids, [role]: value(p, "职位"), [phone]: value(p, "电话"),
        [email]: value(p, "邮箱"), [sourcePath]: p.path,
        [notes]: unresolved.length ? label("原组织信息", "Original organization") + " · " + unresolved.join("、").slice(0,LIMITS.cellChars-32) : "",
      };
    }), { by: null });
  }
  sql.exec("INSERT INTO tbl_meta VALUES('personal.directories',?)", JSON.stringify([contacts.id, companies.id]));
}
