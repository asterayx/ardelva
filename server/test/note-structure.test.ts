// 笔记结构（标题、块、章节、块 ID、改标题更新链接）：用例在 fixtures/note-structure.json，iOS 的 NoteStructure.swift 对照同一组
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ensureBlockId, extractSubpath, findSection, headingKey, headingRename, parseStructure, rewriteHeadingLinks,
} from "../src/notes/structure";

const F = JSON.parse(readFileSync(new URL("./fixtures/note-structure.json", import.meta.url), "utf8"));

test("parseStructure", () => {
  for (const c of F.structure) {
    const s = parseStructure(c.md);
    assert.deepEqual(s.headings.map(({ level, text, line }) => ({ level, text, line })), c.headings, c.name);
    assert.deepEqual(s.blocks.map(({ kind, id, text, startLine, endLine }) => ({ kind, ...(id ? { id } : {}), text, startLine, endLine })), c.blocks, c.name);
    for (const b of s.blocks) assert.ok(c.md.slice(b.from, b.to).startsWith(b.text.split("\n")[0]), c.name);
  }
});

test("headingKey / findSection / extractSubpath", () => {
  for (const [a, b] of F.headingKey) assert.equal(headingKey(a), b);
  for (const c of F.section) assert.equal(findSection(c.md, c.heading)?.text ?? null, c.text);
  for (const c of F.subpath) assert.equal(extractSubpath(c.md, c.sub ?? undefined), c.text);
});

test("ensureBlockId / headingRename / rewriteHeadingLinks", () => {
  for (const c of F.ensureBlockId) {
    const r = ensureBlockId(c.md, c.line, c.id);
    assert.equal(r?.text ?? null, c.text);
    assert.equal(r?.id ?? null, c.result);
  }
  for (const c of F.headingRename) assert.deepEqual(headingRename(c.before, c.after), c.result);
  for (const c of F.rewriteHeadingLinks) {
    assert.equal(rewriteHeadingLinks(c.md, (t) => t === c.target, c.old, c.new), c.text);
  }
});
