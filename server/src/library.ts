import { splitFrontmatterBlock } from "./notes/properties";
import type { Column, TableView } from "./tables/types";

/** Portable document definitions. Never trust an imported access list or actor id. */
export interface Extensions {
  schemaVersion: 1;
  id: string;
  access: { inherit: boolean; users?: Record<string, string>; groups?: Record<string, string> };
  comments: unknown[];
  reviews: unknown[];
}
export function extensions(id: string): Extensions {
  return { schemaVersion: 1, id, access: { inherit: true }, comments: [], reviews: [] };
}

export function tableDocument(
  t: {
    id: string;
    name: string;
    description?: string;
    columns: Column[];
    views: TableView[];
    tags?: string[];
  },
  meta = extensions(t.id),
) {
  return {
    schemaVersion: 1,
    id: t.id,
    title: t.name,
    description: t.description ?? "",
    tags: t.tags ?? [],
    ardelva: meta,
    columns: t.columns,
    views: t.views,
  };
}

// Use a single YAML flow mapping. Keep author frontmatter byte-for-byte, including
// comments. Editor/AI inputs never receive the reserved extension from an archive.
export function splitDocument(text: string) {
  const header = splitFrontmatterBlock(text);
  if (!header) return { content: text };
  const lines = header.fm.split(/\r?\n/);
  const index = lines.findIndex((l) => /^ardelva:\s*\{/.test(l));
  if (index < 0) return { content: text };
  let meta: Extensions;
  try {
    meta = JSON.parse(lines[index].slice(8));
  } catch {
    return { content: text };
  }
  if (meta?.schemaVersion !== 1 || typeof meta.id !== "string") return { content: text };
  lines.splice(index, 1);
  return {
    content: (lines.length ? "---\n" + lines.join("\n") + "\n---\n" : "") + text.slice(header.end),
    meta,
  };
}
export function markdownDocument(text: string, meta: Extensions) {
  const { content } = splitDocument(text);
  const header = splitFrontmatterBlock(content);
  if (header && /^(?:ardelva|"ardelva"|'ardelva')\s*:/m.test(header.fm)) throw Error("保留属性 ardelva 重复");
  const value = JSON.stringify(meta).replace(
    /\u0085|\u2028|\u2029/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return (
    "---\n" +
    (header?.fm ? header.fm + "\n" : "") +
    "ardelva: " +
    value +
    "\n---\n" +
    content.slice(header?.end ?? 0)
  );
}
