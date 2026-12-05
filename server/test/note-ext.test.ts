// 表格公式、属性、模板：用例在 fixtures/*.json，iOS 的 TableFormula.swift / NoteProperties.swift / NoteTemplates.swift 对照同一组
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeTablesInMarkdown, evaluateTable } from "../src/notes/formula";
import { parseProperties, serializeProp, setFrontmatter } from "../src/notes/properties";
import { dailyPath, formatDate, insertTemplate, noteSettings, renderTemplate } from "../src/notes/template";

const load = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));

test("表格公式", () => {
  const F = load("table-formula.json");
  for (const t of F.tables) assert.deepEqual(evaluateTable(t.rows, { today: F.today }), t.values, t.name);
  for (const m of F.markdown) assert.equal(computeTablesInMarkdown(m.md, { today: F.today }), m.out);
});

test("属性", () => {
  const F = load("note-properties.json");
  for (const c of F.parse) {
    const p = parseProperties(c.fm);
    assert.deepEqual(p?.map(({ raw: _r, ...x }) => x) ?? null, c.props, c.fm);
  }
  for (const c of F.serialize) assert.equal(serializeProp(c.prop), c.yaml);
  for (const c of F.setFrontmatter) assert.equal(setFrontmatter(c.md, c.props), c.out);
  // 没改过的属性原样写回
  const fm = "tags: [a, b]\ntitle: 'x'\nlist:\n- 1\n- 2";
  assert.equal(setFrontmatter(`---\n${fm}\n---\n正文`, parseProperties(fm)!), `---\n${fm}\n---\n正文`);
});

test("模板", () => {
  const F = load("note-template.json");
  for (const [f, out] of F.format) assert.equal(formatDate(f, F.date), out);
  for (const c of F.render) assert.deepEqual(renderTemplate(c.tpl, { title: c.title, date: F.date }), { text: c.text, cursor: c.cursor });
  for (const c of F.insert) {
    const r = insertTemplate(c.current, c.at, renderTemplate(c.rendered, { title: "", date: F.date }));
    assert.equal(r.text, c.text);
    assert.equal(r.cursor, c.cursor, c.current);
  }
  for (const c of F.dailyPath) assert.equal(dailyPath(noteSettings(c.settings), F.date), c.path);
});
