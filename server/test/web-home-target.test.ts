// 打开网页进哪个对话：上次打开的对话不在已读到的页里时等列表读完；列表读失败了不再等（web/lib/lastConversation.ts）
import { test } from "node:test";
import assert from "node:assert/strict";

const g = globalThis as Record<string, unknown>;
const mem = new Map<string, string>();
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.sessionStorage ??= g.localStorage;

const { accountKey } = await import("../web/lib/account");
const { homeTarget, LAST_CONVERSATION } = await import("../web/lib/lastConversation");

const conv = (id: string) => ({ id, title: id, preview: "", createdAt: 1, updatedAt: 1, run: null }) as never;
const last = (id: string | null) => id ? localStorage.setItem(accountKey(LAST_CONVERSATION), id) : localStorage.removeItem(accountKey(LAST_CONVERSATION));

test("第一页还没到：等", () => {
  last(null);
  assert.equal(homeTarget([], { loaded: false, complete: false, failed: false }), null);
});

test("上次打开的在第一页里：马上进去", () => {
  last("b");
  assert.equal(homeTarget([conv("a"), conv("b")], { loaded: true, complete: false, failed: false }), "/c/b");
});

test("上次打开的是很早的对话，不在第一页：等列表读完再进，不先进别的", () => {
  last("old");
  assert.equal(homeTarget([conv("a")], { loaded: true, complete: false, failed: false }), null);
  assert.equal(homeTarget([conv("a"), conv("old")], { loaded: true, complete: true, failed: false }), "/c/old");
});

test("列表读完了也没有（已经删了）：进最近的对话", () => {
  last("gone");
  assert.equal(homeTarget([conv("a")], { loaded: true, complete: true, failed: false }), "/c/a");
  assert.equal(homeTarget([], { loaded: true, complete: true, failed: false }), "/chat");
});

test("后面的页读失败了：不再等，直接去上次那个对话；连第一页都没读到也一样，不留空白", () => {
  last("old");
  assert.equal(homeTarget([conv("a")], { loaded: true, complete: false, failed: true }), "/c/old");
  assert.equal(homeTarget([], { loaded: false, complete: false, failed: true }), "/c/old");
  last(null);
  assert.equal(homeTarget([conv("a")], { loaded: true, complete: false, failed: true }), "/c/a");
});
