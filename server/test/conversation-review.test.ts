import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store";
import { newMessage } from "../src/types";
import { TaskService } from "../src/tasks";
import { fakeSql } from "./memory-helpers";

test("历史消息搜索覆盖前文、长消息末尾，隔离回收站与内部工具结果", () => {
  const store = new Store(fakeSql());
  store.init();
  store.createConversation("C");
  store.upsertMessage("C", newMessage("user", {text:"文竹广场"}));
  store.upsertMessage("C", newMessage("tool", {text:"不显示的工具结果"}));
  store.upsertMessage("C", newMessage("assistant", {text:"甲".repeat(400)+"Coffee"}));
  assert.equal(store.searchConversations("文竹")[0].id, "C");
  assert.match(store.searchConversations("coffee")[0].snippet, /Coffee/);
  assert.equal(store.searchConversations("工具结果").length, 0);
  store.setConversationTrashed("C", 1);
  assert.deepEqual(store.searchConversations("文竹"), []);
  assert.equal(store.searchConversations("文竹",true)[0].id, "C");
});

test("任务删除历史后更换对话，停用或保留按用户决定，旧请求不能重复替换", () => {
  const store = new Store(fakeSql());
  store.init();
  const tasks = new TaskService({ store, emit: () => {}, fire: () => false, reschedule: () => {}, timeZone: () => "UTC" });
  for (const pause of [true,false]) {
    const t = tasks.create({ title:"提醒", prompt:"喝水", schedule:{type:"interval",minutes:60} });
    store.deleteConversation(t.convId);
    tasks.replaceConversation(t.id, t.convId, pause);
    const next = store.task(t.id)!;
    assert.ok(store.conversation(next.convId));
    assert.notEqual(next.convId, t.convId);
    assert.equal(next.enabled, !pause);
    assert.equal(next.nextRunAt, pause ? null : t.nextRunAt);
    tasks.replaceConversation(t.id, t.convId, true);
    assert.deepEqual(store.task(t.id), next);
    tasks.finished(next.convId,"cancelled");
    assert.equal(store.task(t.id)?.lastStatus, "cancelled");
  }
});

test("任务按字段合并，改名不推迟执行，过期确认不能删除", async () => {
  const store = new Store(fakeSql());
  store.init();
  const tasks = new TaskService({ store, emit: () => {}, fire: () => false, reschedule: () => {}, timeZone: () => "UTC" });
  const task = tasks.create({title:"A",prompt:"原指令",schedule:{type:"interval",minutes:90}});
  const http = (method:string, body?:unknown, rev?:number) => tasks.handleHTTP(new Request(
    "https://example.test/tasks/"+task.id+"?revision="+rev, {method,body:JSON.stringify(body)}
  ),["tasks",task.id]);
  // Simulate time elapsed since scheduling, independent of wall-clock resolution.
  task.nextRunAt! -= 60000;
  store.saveTask(task);
  const before = task.nextRunAt;
  const title = tasks.update(task.id,{title:"新名称",schedule:{minutes:90,type:"interval"}});
  assert.equal(title.nextRunAt,before);
  const newer = tasks.update(task.id,{prompt:"B",schedule:{type:"interval",minutes:45}});
  assert.notEqual(newer.nextRunAt,before);
  assert.equal((await http("PATCH",{title:"C",base:{title:"新名称"}})).status,200);
  assert.equal((await http("PATCH",{prompt:"D",base:{prompt:"原指令"}})).status,409);
  const live = store.task(task.id)!;
  assert.equal(live.title,"C");
  assert.equal(live.prompt,"B");
  assert.deepEqual(live.schedule,newer.schedule);
  assert.equal(live.nextRunAt,newer.nextRunAt);
  assert.equal((await http("DELETE",undefined,title.revision)).status,409);
  assert.equal((await http("DELETE",undefined,live.revision)).status,200);
});
