// 运行：npx tsx --test test/note-calquery.test.ts
// 用例在 test/fixtures/note-calquery.json（iOS 的 NoteCalendarQuery.swift 用同一份）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { filterCalEvents, parseCalQuery } from "../src/notes/calquery";
import { DEFAULT_TEMPLATES } from "../src/notes/template";

const fx = JSON.parse(readFileSync(new URL("./fixtures/note-calquery.json", import.meta.url), "utf8"));

test("calendar 查询块：解析", () => {
  for (const c of fx.parse) {
    const q = parseCalQuery(c.src, fx.today);
    const got = Object.fromEntries(Object.keys(c.expected).map((k) => [k, (q as unknown as Record<string, unknown>)[k]]));
    assert.deepEqual(got, c.expected, c.src);
  }
});

test("calendar 查询块：筛选", () => {
  for (const c of fx.filter.cases) {
    const out = filterCalEvents(fx.filter.events, parseCalQuery(c.src, fx.today)).map((e: { title: string }) => e.title);
    assert.deepEqual(out, c.expected, c.src);
  }
});

test("日记模板里有日程块", () => {
  const daily = DEFAULT_TEMPLATES.find((t) => t.name === "日记")!.content;
  assert.match(daily, /```calendar\n\{\{date\}\}\n```/);
});
