// 组织记忆与企业检索的同库对照。所有数据均为合成，直接调用 Spaces 和检索函数。
import assert from "node:assert/strict";
import { test } from "node:test";
import { candidates, rankPassages } from "../src/org/knowledge";
import { initKnowledge } from "../src/org/knowledgeIndex";
import { Spaces } from "../src/org/spaces";
import { emptyConfig } from "../src/types";
import { fakeSql } from "./memory-helpers";

function setup() {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','负责人','active'),('peer','同事','active')");
  const spaces = new Spaces(db, () => {}, true);
  initKnowledge(db);
  db.exec("INSERT INTO spaces VALUES('room','采购','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('room','u:peer','commenter')");
  const post = (op: string, id: string, body: Record<string, unknown>, actor = "owner") =>
    spaces.run(actor, "POST", ["spaces", "room", op, id], body, op === "context");
  const create = (kind: string, title: string, text: string) =>
    (post("create", "", { kind, title, text }) as { id: string }).id;
  const chat = create("chat", "部门讨论", "");
  const question = "蓝杉合同";
  const team = (actor = "peer") => (post("context", chat, { text: question }, actor) as {
    sources: { title: string; text: string }[];
  }).sources;
  const search = (actor = "peer") => candidates(db, spaces.knowledgeRooms(actor, false, "room", "current", []),
    question, spaces.hidden(actor));
  return { db, post, create, team, search, question };
}

test("单一权威来源：审批、改名、重新批准、回收对团队上下文和全文候选同时生效", () => {
  const { post, create, team, search } = setup();
  const id = create("memory", "蓝杉合同", "蓝杉合同采用合成编号 X-12");
  const check = (rev?: number) => {
    assert.equal(team().length, rev ? 1 : 0);
    assert.deepEqual(search().docs.map(d => [d.id, d.rev]), rev ? [[id, rev]] : []);
  };
  check();
  post("approve", id, { rev: 1 });
  check(2);
  post("rename", id, { rev: 2, title: "蓝杉合同二期" });
  check();
  post("approve", id, { rev: 3 });
  check(4);
  post("delete", id, { rev: 4 });
  check();
});

test("相关性检索应覆盖早于 16 条新记录的批准记忆", async t => {
  const { db, post, create, team, search, question } = setup();
  const id = create("memory", "蓝杉合同", "蓝杉合同编号 X-12");
  post("approve", id, { rev: 1 });
  // 固定先后顺序，避免同毫秒写入使结果不确定。
  db.exec("UPDATE space_items SET modified=1 WHERE id=?", id);
  for (let i = 0; i < 16; i++) {
    const other = create("memory", "绿竹排班" + i, "周一");
    post("approve", other, { rev: 1 });
  }
  const recent = team();
  assert.ok(recent.some(d => d.text.includes("X-12")));
  t.diagnostic(JSON.stringify({ discussionSources: recent.length, targetInDiscussion: recent.some(d => d.text.includes("X-12")) }));
  const { docs, complete } = search();
  const ranked = await rankPassages(db, docs, question, emptyConfig(), async () => "", () => {},
    ["room"], [], complete, new AbortController().signal);
  assert.deepEqual(ranked.methods, ["全文"]);
  assert.equal(ranked.sources[0].id, id);
  assert.equal(ranked.sources[0].rev, 2);
});

test("同一讨论的提问者有不同的来源权限，批准不等于可向所有读者发布", t => {
  const { post, create, team, search } = setup();
  const id = create("memory", "蓝杉合同", "限制阅读的合成记录");
  post("approve", id, { rev: 1 });
  assert.equal(team().length, 1);
  assert.equal(search().docs.length, 1);
  post("documentAccess", id, { version: 0, inherit: false, rules: [] });
  assert.deepEqual(team(), []);
  assert.deepEqual(search().docs, []);
  assert.equal(search("owner").docs[0].id, id);
  assert.deepEqual(team("owner"), []);
  t.diagnostic(JSON.stringify({ limitedSourceInOwnerDiscussion: team("owner").length > 0 }));
});
