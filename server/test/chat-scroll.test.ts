import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatScroll } from "../web/lib/chatScroll";

test("small upward scroll before layout stops following", () => {
  const scroll = new ChatScroll();
  scroll.record(1000);
  scroll.beforeLayout(976, 24);
  assert.equal(scroll.following, false);
  scroll.observe(976, 120);
  assert.equal(scroll.following, false);
  scroll.observe(1100, 0);
  assert.equal(scroll.following, true);
});

test("touch or wheel intent wins over delayed programmatic scroll event", () => {
  const scroll = new ChatScroll();
  scroll.record(1000);
  scroll.pause();
  scroll.observe(1000, 0);
  assert.equal(scroll.following, false);
  scroll.observe(980, 20);
  scroll.observe(995, 5);
  assert.equal(scroll.following, false);
  scroll.observe(1000, 0);
  assert.equal(scroll.following, true);
});

test("explicit jump follows and content shrinking at bottom does not pause", () => {
  const scroll = new ChatScroll();
  scroll.record(1000);
  scroll.pause();
  scroll.follow();
  scroll.record(1200);
  scroll.observe(1100, 0);
  assert.equal(scroll.following, true);
});
