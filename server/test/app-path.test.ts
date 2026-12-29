import assert from "node:assert/strict";
import test from "node:test";
import { appPath } from "../web/lib/appPath";

test("站内页面在应用里切换，其他地址不算", () => {
  const origin = "https://a.example";
  assert.equal(appPath("/notes/AB-1", origin), "/notes/AB-1");
  assert.equal(appPath("https://a.example/team/o1/c/c1?m=2#x", origin), "/team/o1/c/c1?m=2#x");
  assert.equal(appPath("/tables/t1?view=v", origin), "/tables/t1?view=v");
  for (const other of [undefined, "", "#", "//evil.example/notes/1", "/\\evil.example/notes/1", "https://a.example.evil.com/notes/1",
    "https://b.example/notes/1", "/api/files/1", "/l/#x", "/f/#x", "/print/1", "/notesx/1", "notes/1", "mailto:a@b.c", "javascript:alert(1)"])
    assert.equal(appPath(other, origin), null, String(other));
});
