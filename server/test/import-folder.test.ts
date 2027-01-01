import test from "node:test";
import assert from "node:assert/strict";
import { importFolder } from "../src/notes/documentBrief";

test("导入文件夹用本机时间，可读，同一秒重名加序号", () => {
  const now = new Date(2026, 11, 22, 10, 16, 57, 386); // 本机时间
  assert.equal(importFolder(now, () => false), "导入资料/2026-12-22 10-16-57");
  const taken = new Set(["导入资料/2026-12-22 10-16-57", "导入资料/2026-12-22 10-16-57 (2)"]);
  assert.equal(importFolder(now, (d) => taken.has(d)), "导入资料/2026-12-22 10-16-57 (3)");
});
