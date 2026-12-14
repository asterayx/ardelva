import assert from "node:assert/strict";
import type { MemoryService, SearchHit } from "../../src/memory";
import { documentCases, memories, memoryCases, notes } from "./cases";

export async function seedPersonal(svc: MemoryService) {
  await svc.apply(Object.entries(memories).map(([id, content]) => ({ id, content, op: "add" })),
    "seed", null, "合成数据", true);
  const expired = await svc.add("用户以前住在杭州工业园区", "其他", false, null, "过期", 1);
  assert.ok(expired && svc.getMemory(expired.id));
  for (const [id, [title, text]] of Object.entries(notes)) await svc.indexNote(id, title + ".md", text);
}

export function personalIds(scope: "memories" | "documents", hits: SearchHit[]) {
  return hits.map(h => {
    if (scope === "memories") {
      assert.ok(h.memory && h.memory.kind === "personal");
      const id = h.memory.id;
      assert.equal(h.memory.content, memories[id as keyof typeof memories]);
      return id;
    }
    assert.ok(h.chunk && h.chunk.source === "note");
    const id = h.chunk.sourceID;
    assert.equal(h.chunk.content, notes[id as keyof typeof notes]?.[1]);
    return id;
  });
}

export async function score(scope: "memories" | "documents" | "org",
    retrieve: (query: string) => Promise<string[]>, timed = false) {
  const cases = scope === "memories" ? memoryCases : documentCases;
  const corpus = scope === "memories" ? memories : notes;
  let positive = 0, top1 = 0, found = 0, relevant = 0, rr = 0, nonempty = 0;
  const rows = [];
  for (const [query, gold] of cases) {
    const start = Date.now();
    const ids = await retrieve(query);
    for (const id of [...gold, ...ids]) assert.ok(Object.hasOwn(corpus, id), id);
    const top = [...new Set(ids)].slice(0, 3);
    rows.push({ query, gold, top, ...(timed ? { ms: Date.now() - start } : {}) });
    if (!gold.length) {
      if (top.length) nonempty++;
      continue;
    }
    positive++;
    const rank = top.findIndex(id => gold.includes(id)) + 1;
    if (rank === 1) top1++;
    if (rank) rr += 1 / rank;
    relevant += gold.length;
    found += gold.filter(id => top.includes(id)).length;
  }
  return { positive, top1, found, relevant, mrr3: +(rr / positive).toFixed(4),
    negative: cases.length - positive, nonempty, rows };
}
