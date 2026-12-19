import test from "node:test";
import assert from "node:assert/strict";
import { ChatFollow, canApplySettledRun } from "../web/lib/chatInteraction";

test("small upward scroll interrupts automatic following before the next render", () => {
  const follow = new ChatFollow();
  follow.jump(1000);
  follow.pause();
  follow.observe(1000, 0); // delayed event from the previous automatic write
  assert.equal(follow.following, false);
  follow.observe(970, 30);
  for (let i = 1; i <= 100; i++) follow.observe(970, 30 + i * 5);
  assert.equal(follow.following, false);
  follow.observe(1500, 0);
  assert.equal(follow.following, true);
});

test("scrollbar or keyboard upward movement also detaches within 80px", () => {
  const follow = new ChatFollow();
  follow.jump(1000);
  follow.observe(980, 20);
  assert.equal(follow.following, false);
  follow.observe(990, 10);
  assert.equal(follow.following, false);
  follow.jump(1000);
  assert.equal(follow.following, true);
});

test("layout writes and history prepend do not accidentally reattach", () => {
  const follow = new ChatFollow();
  follow.jump(1000);
  follow.wrote(1100);
  follow.observe(1100, 0);
  assert.equal(follow.following, true);
  follow.pause();
  follow.wrote(2200);
  follow.observe(2200, 50);
  assert.equal(follow.following, false);
});

test("only the same run and account can accept an authoritative terminal snapshot", () => {
  const old = { logId: "first" }, next = { logId: "second" };
  assert.equal(canApplySettledRun(old, old, null, true), true);
  assert.equal(canApplySettledRun(old, old, old, true), false);
  assert.equal(canApplySettledRun(old, next, null, true), false);
  assert.equal(canApplySettledRun(old, null, null, true), false);
  assert.equal(canApplySettledRun(old, old, null, false), false);
  assert.equal(canApplySettledRun(null, null, null, true), false);
});
