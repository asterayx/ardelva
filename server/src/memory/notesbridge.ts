// 用 NotesService 实现记忆服务需要的笔记操作（agent.ts 和测试共用）
import type { NotesService } from "../notes";
import { typeOf, typeName } from "../notes/pagetypes";
import { parseStructure } from "../notes/structure";
import { renderTemplate, nowParts } from "../notes/template";
import { normalizePath, parseAliases } from "../notes/paths";
import type { MemoryNotes, NotePage } from "./pages";

export function notesBridge(notes: NotesService, timeZone: () => string): MemoryNotes {
  const page = (r: { id: string; path: string; kind: string; rev: number; content: string | null; title: string; deleted: number } | null): NotePage | null => {
    if (!r || r.deleted || r.kind !== "md") return null;
    const content = r.content ?? "";
    const t = typeOf(content, notes.pageTypes(), notes.defaultType(r.path));
    return { id: r.id, path: r.path, title: r.title, rev: r.rev, content, type: t.type, category: t.category };
  };
  const get = (id: string) => page(notes.find({ id }));
  return {
    get,
    resolve(ref) {
      const raw = ref.trim().replace(/^\[\[|\]\]$/g, "").split("#")[0].split("|")[0].trim();
      if (!raw) return null;
      const direct = page(notes.find({ path: raw })) ?? page(notes.find({ path: raw.endsWith(".md") ? raw : `${raw}.md` }));
      if (direct) return direct;
      const name = raw.replace(/\.md$/i, "");
      const linked = notes.linkedEntry(name);
      if (linked) return get(linked.id);
      // 按标题或别名（属性 aliases）找：「王总」「华东机械有限公司」这类写法
      const k = name.normalize("NFC").toLowerCase();
      for (const e of notes.pageIndex()) {
        const content = notes.find({ id: e.id })?.content ?? "";
        if (e.title.toLowerCase() === k || parseAliases(content).some((a) => a.normalize("NFC").toLowerCase() === k)) return get(e.id);
      }
      return null;
    },
    entityPages() {
      const cats = new Map(notes.pageTypes().map((t) => [t.type, t.category]));
      const out: ReturnType<MemoryNotes["entityPages"]> = [];
      for (const e of notes.pageIndex()) {
        if (cats.get(e.type) !== "实体") continue;
        const content = notes.find({ id: e.id })?.content ?? "";
        out.push({ id: e.id, path: e.path, title: e.title, type: e.type, headings: parseStructure(content).headings.filter((h) => h.level === 2).map((h) => h.text) });
      }
      return out;
    },
    async create(type, title, beforeCommit) {
      const lang = notes.lang();
      const types = notes.pageTypes();
      const t = types.find((x) => x.type === type) ?? types.find((x) => x.type === "人")!;
      const tpl = t.template ? notes.find({ path: t.template }) : null;
      const content = tpl && !tpl.deleted && tpl.content
        ? renderTemplate(tpl.content, { title, date: nowParts(timeZone()) }).text
        : `---\ntype: ${typeName(t.type, lang)}\n---\n\n# ${title}\n`;
      const path = notes.freePath(normalizePath(t.folder ?? "") ?? "", title);
      const r = await notes.saveMd({ path, baseRev: 0, content }, "助理", beforeCommit);
      notes.notify();
      return get(r.note.id)!;
    },
    async save(id, path, baseRev, content, beforeCommit) {
      const r = await notes.saveMd({ id, path, baseRev, content }, "助理", beforeCommit);
      notes.notify();
      return get(r.note.id)!;
    },
    lang: () => notes.lang(),
  };
}
