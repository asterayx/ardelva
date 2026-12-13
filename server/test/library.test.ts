import { test } from "node:test";
import assert from "node:assert/strict";
import { tableDocument, markdownDocument, extensions, splitDocument } from "../src/library";
import { changedPages, joinPages, pageSize } from "../web/lib/sqlitePages";
import { presentation } from "../src/tables/presentation";

test("portable collaboration metadata preserves authored frontmatter and Markdown", () => {
  const source = "---\ntags: [项目/Atlas]\ncustom: 0\n---\n# 标题\n正文";
  const attrs = extensions("A");
  attrs.comments.push({ text: "---\n# 非正文\n\u2028" });
  assert.deepEqual(splitDocument(markdownDocument(source, attrs)), { content: source, meta: attrs });
  assert.deepEqual(splitDocument(markdownDocument(markdownDocument(source, attrs), attrs)), {
    content: source,
    meta: attrs,
  });
});
test("one table descriptor contains definitions and no rows", () => {
  const t = { name: "预算", id: "t", views: [], columns: [], rows: [{ secret: 23 }] };
  const d = tableDocument(t);
  assert.equal(d.id, "t");
  assert.ok(!("rows" in d));
  assert.deepEqual(
    presentation({ layout: "board", groupBy: "private", widths: { secret: 20, owner: 8000 } }, [
      { id: "owner", name: "Owner", type: "text" },
    ]),
    { layout: "board", widths: { owner: 800 } },
  );
});
test("SQLite pages commit growth, deletion and isolated edits", () => {
  const a = new Uint8Array(pageSize * 2 + 4);
  const b = a.slice();
  b[pageSize + 1] = 2;
  assert.deepEqual([...changedPages(a, b).keys()], [1]);
  const storage = changedPages(undefined, a);
  for (const [i, part] of changedPages(a, b)) storage.set(i, part);
  assert.deepEqual(joinPages([...storage.values()], b.length), b);
  assert.equal(changedPages(b, b.slice(0, pageSize)).get(1), null);
  assert.throws(() => joinPages([undefined], 3));
});
