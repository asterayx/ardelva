// 运行：npx tsx --test test/note-aiedit.test.ts
// 用例在 test/fixtures/note-aiedit.json（iOS 的 NoteAIEdit.swift 用同一份）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyAIEdits, markedNote, parseAIEdits, CURSOR, SEL_START, SEL_END } from "../src/notes/aiedit";

const fx = JSON.parse(readFileSync(new URL("./fixtures/note-aiedit.json", import.meta.url), "utf8")) as {
  apply: { name: string; content: string; from: number | null; to: number | null; edits: { search: string; replace: string }[]; expected: string; failed?: string[] }[];
  parse: { output: string; edits: { search: string; replace: string }[]; summary: string }[];
};

test("markedNote 标出光标和选区", () => {
  assert.equal(markedNote("abc", 1), `a${CURSOR}bc`);
  assert.equal(markedNote("abc", 1, 3), `a${SEL_START}bc${SEL_END}`);
  assert.equal(markedNote("abc", null), "abc");
  assert.equal(markedNote("abc", 9, 99), `abc${CURSOR}`);
});

for (const c of fx.apply) {
  test(`套用：${c.name}`, () => {
    const r = applyAIEdits(markedNote(c.content, c.from, c.to), c.edits);
    assert.equal(r.content, c.expected);
    assert.deepEqual(r.failed, c.failed ?? []);
  });
}

for (const [i, c] of fx.parse.entries()) {
  test(`解析 ${i + 1}`, () => {
    const r = parseAIEdits(c.output);
    assert.deepEqual(r.edits, c.edits);
    assert.equal(r.summary, c.summary);
  });
}
