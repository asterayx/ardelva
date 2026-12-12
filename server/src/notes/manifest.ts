import { parseAliases, parseIconProp } from "./paths";
import type { NoteMeta } from "./types";

type Fields = Pick<NoteMeta, "icon" | "aliases">;
type ManifestRow = Omit<NoteMeta, "deleted" | "tags" | "icon" | "aliases"> & {
  deleted: number; tags: string; icon?: string | null; derived?: string | null; content?: string | null;
};

export function derivedFields(content: string): Fields {
  if (!content.startsWith("---")) return {};
  const icon = parseIconProp(content);
  return { aliases: parseAliases(content), ...(icon ? { icon } : {}) };
}

export function metadata(r: ManifestRow): NoteMeta {
  const { id, path, kind, rev, seq, hash, size, mtime, title } = r;
  let tags: string[] = [];
  try { tags = JSON.parse(r.tags); } catch { /* 旧库中无效的标签 */ }
  const fields: Fields = kind === "dir" && r.icon ? { icon: r.icon }
    : kind === "md" && !r.deleted ? (r.derived ? JSON.parse(r.derived) : derivedFields(r.content ?? "")) : {};
  return { id, path, kind, rev, seq, hash, size, mtime, title, tags, deleted: !!r.deleted, ...fields };
}

/// 旧库按需逐篇补齐派生字段，避免启动时加载整个笔记库。游标只推进到已返回的最后一项。
export function readManifest(sql: SqlStorage, since: number, limit?: number) {
  const page = limit && limit > 0 ? Math.max(1, Math.min(512, Math.floor(limit))) : 0;
  const rows = sql.exec<ManifestRow>(
    "SELECT id,path,kind,rev,seq,hash,size,mtime,title,tags,deleted,icon,derived FROM notes WHERE seq > ? ORDER BY seq LIMIT ?",
    since, page ? page + 1 : -1,
  ).toArray();
  const more = page > 0 && rows.length > page;
  if (more) rows.pop();
  const changes = rows.map(r => {
    if (r.kind === "md" && !r.deleted && r.derived == null) {
      const { content } = sql.exec<{ content: string }>("SELECT content FROM notes WHERE id = ?", r.id).one();
      r.derived = JSON.stringify(derivedFields(content ?? ""));
      sql.exec("UPDATE notes SET derived = ? WHERE id = ?", r.derived, r.id);
    }
    return metadata(r);
  });
  const seq = rows.at(-1)?.seq ?? sql.exec<{ s: number }>("SELECT COALESCE(MAX(seq),0) AS s FROM notes").one().s;
  return { seq, changes, ...(more ? { more: true } : {}) };
}
