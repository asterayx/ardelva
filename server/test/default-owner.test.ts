// 默认组织的所有者：平时只补空位；DEFAULT_ORG_OWNER_RECOVER=1 时部署的人可以取回被占的组织
import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldPromoteDefaultOwner } from "../src/org/defaultOwner";

test("没有所有者时补位：指定了就只给指定的人", () => {
  assert.equal(shouldPromoteDefaultOwner({}, "alice", 0), true);
  assert.equal(shouldPromoteDefaultOwner({ DEFAULT_ORG_OWNER: "alice" }, "alice", 0), true);
  assert.equal(shouldPromoteDefaultOwner({ DEFAULT_ORG_OWNER: "alice" }, "bob", 0), false);
});

test("已有所有者时默认不动，不管指定的是谁", () => {
  assert.equal(shouldPromoteDefaultOwner({}, "alice", 1), false);
  assert.equal(shouldPromoteDefaultOwner({ DEFAULT_ORG_OWNER: "alice" }, "alice", 1), false);
});

test("恢复开关：只把指定的账号升为所有者，别人和没指定时都不行", () => {
  const env = { DEFAULT_ORG_OWNER: "alice", DEFAULT_ORG_OWNER_RECOVER: "1" };
  assert.equal(shouldPromoteDefaultOwner(env, "alice", 1), true);
  assert.equal(shouldPromoteDefaultOwner(env, "ghost", 1), false);
  assert.equal(shouldPromoteDefaultOwner({ DEFAULT_ORG_OWNER_RECOVER: "1" }, "ghost", 1), false);
  assert.equal(shouldPromoteDefaultOwner({ DEFAULT_ORG_OWNER: "alice", DEFAULT_ORG_OWNER_RECOVER: "true" }, "alice", 1), false);
});
