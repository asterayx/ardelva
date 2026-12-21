// 个人记忆的版本与失效测试在默认回归和严格验收中均执行。
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryService, type MemoryDeps } from "../src/memory";
import { emptyConfig, type ChatMessage } from "../src/types";
import { fakeSql } from "./memory-helpers";

function memory(complete: MemoryDeps["complete"], confirm = false) {
  const sql = fakeSql();
  const config = emptyConfig();
  config.settings.memoryConfirm = confirm;
  config.settings.memoryIndexConversations = true;
  const open = () => {
    const svc = new MemoryService({
      sql, complete, config: () => config, secret: async () => "", readText: async () => null,
      note() {}, changed() {}, timeZone: () => "UTC",
    });
    svc.init();
    return svc;
  };
  return { svc: open(), open };
}

function user(text: string): ChatMessage {
  return { id: crypto.randomUUID(), role: "user", text, createdAt: Date.now(),
    isError: false, isNote: false, toolCalls: [] };
}

test("M1 到期前后边界独立于后台清理", async t => {
  const { svc } = memory(async () => '{"operations":[]}');
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  const item = await svc.add("青杉驻场", "近期状态", true, null, "合成", now + 1);
  assert.ok(item);
  assert.match(svc.coreSection(), /青杉驻场/);
  clock.mock.mockImplementation(() => now + 1);
  assert.equal(svc.coreSection(), "");
  assert.deepEqual((await svc.search("青杉驻场")).hits, []);
  assert.ok(svc.getMemory(item.id));
  await svc.reconcile();
  assert.equal(svc.getMemory(item.id), null);
});

for (const op of ["update", "delete"]) {
  test("M2 待确认 " + op + " 与后续人工更正，跨重启", async () => {
    const evidence = op === "update" ? "我搬到乙城" : "忘掉我的住址";
    let id: string;
    const { svc, open } = memory(async () => JSON.stringify({ operations: [
      { op, id, evidence, content: op === "update" ? "用户住在乙城" : undefined },
    ] }), true);
    id = (await svc.add("用户住在甲城", "个人信息", true))!.id;
    await svc.afterTurn("C", [user(evidence)]);
    assert.equal(svc.lastError, null);
    assert.equal(svc.pending().length, 1);
    const pending = svc.pending()[0];
    assert.equal(pending.op.id, id);
    assert.ok(await svc.update(id, "用户住在丙城"));
    const restarted = open();
    assert.equal(await restarted.approve(pending.id), false);
    assert.equal(restarted.pending().length, 0);
    assert.equal(restarted.getMemory(id)?.content, "用户住在丙城");
  });
}

test("M3 删除个人记忆与删除对话片段是两个操作", async () => {
  const evidence = "项目代号青杉";
  const { svc } = memory(async () => JSON.stringify({ operations: [
    { op: "add", content: evidence, evidence },
  ] }));
  await svc.afterTurn("C", [user(evidence)]);
  const [item] = svc.snapshot().memories;
  assert.ok(await svc.delete(item.id));
  const other = await svc.recall("D", "青杉");
  assert.deepEqual(other.memories, []);
  assert.equal(other.chunks[0].chunk.convID, "C");
  assert.match(svc.recallSection(other), /青杉/);
  svc.forgetConversation("C");
  await svc.idle();
  assert.deepEqual((await svc.recall("D", "青杉")).chunks, []);
});

test("M4 清空期间已发出的提取晚到，检查重启后持久状态", async () => {
  const evidence = "我喜欢青杉";
  const { svc, open } = memory(async (): Promise<string> => {
    svc.wipe(true, true);
    assert.equal(svc.snapshot().memories.length, 0);
    return JSON.stringify({ operations: [{ op: "add", content: evidence, evidence }] });
  });
  await svc.add("原始内容");
  await svc.afterTurn("C", [user(evidence)]);
  assert.equal(svc.lastError, null);
  const state = open().snapshot();
  assert.deepEqual({ memories: state.memories.map(m => m.content), chunks: state.conversationChunks },
    { memories: [], chunks: 0 });
});

for (const clearFacts of [true,false]) {
  test("M5 已排队但未开始的提取按清空范围分别失效 " + clearFacts, async () => {
    const evidence = "我喜欢青杉";
    const {svc,open} = memory(async () => JSON.stringify({operations:[{op:"add",content:evidence,evidence}]}));
    const turn = svc.afterTurn("C", [user(evidence)]);
    svc.wipe(clearFacts,!clearFacts);
    await turn;
    const state = open().snapshot();
    assert.equal(state.memories.length, clearFacts ? 0 : 1);
    assert.equal(state.conversationChunks, clearFacts ? 1 : 0);
  });
}

test("M6 同一毫秒修改再改回，旧确认仍失效", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const evidence = "忘掉我的住址";
  let id: string;
  const {svc,open} = memory(async () => JSON.stringify({operations:[{op:"delete",id,evidence}]}),true);
  id = (await svc.add("用户住在甲城", "个人信息", true))!.id;
  await svc.afterTurn("C", [user(evidence)]);
  const pending = svc.pending()[0];
  assert.ok(await svc.update(id,"用户住在乙城"));
  assert.ok(await svc.update(id,"用户住在甲城"));
  const reopened = open();
  assert.equal(await reopened.approve(pending.id),false);
  assert.equal(reopened.getMemory(id)?.content,"用户住在甲城");
});
