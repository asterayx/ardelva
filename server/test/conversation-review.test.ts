import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store";
import { newMessage } from "../src/types";
import { statsPeriod } from "../src/calendar/time";
import { TaskService } from "../src/tasks";
import { fakeSql } from "./memory-helpers";

test("历史消息搜索覆盖前文、长消息末尾，隔离回收站与内部工具结果", () => {
  const store = new Store(fakeSql());
  store.init();
  store.createConversation("C");
  store.upsertMessage("C", newMessage("user", {text:"文竹广场"}));
  store.upsertMessage("C", newMessage("tool", {text:"不显示的工具结果"}));
  store.upsertMessage("C", newMessage("assistant", {text:"甲".repeat(400)+"Coffee"}));
  assert.equal(store.searchConversations("文竹").hits[0].id, "C");
  assert.match(store.searchConversations("coffee").hits[0].snippet, /Coffee/);
  assert.equal(store.searchConversations("工具结果").hits.length, 0);
  store.setConversationTrashed("C", 1);
  assert.deepEqual(store.searchConversations("文竹").hits, []);
  assert.equal(store.searchConversations("文竹",true).hits[0].id, "C");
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

test("正文查询有界翻页，懒补旧数据、Unicode、编辑及删除一致", () => {
  const db = fakeSql(), store = new Store(db);
  store.init();
  store.createConversation("C");
  const old = newMessage("user", {text:"🥐 Café 中文"});
  store.upsertMessage("C", old);
  db.exec("DELETE FROM message_search");
  for (let i=0; i<1024; i++) store.upsertMessage("C",newMessage("assistant",{text:"正文"}));
  const page = store.searchConversations("CAFÉ");
  assert.deepEqual(page.hits, []);
  assert.ok(page.next);
  assert.equal(store.searchConversations("CAFÉ",false,page.next).hits[0].snippet,old.text);
  assert.equal(store.searchConversations("中文",false,page.next).hits.length,1);
  store.upsertMessage("C",{...old,text:"修改"});
  assert.equal(store.searchConversations("CAFÉ",false,page.next).hits.length,0);
  assert.equal(store.searchConversations("修改",false,page.next).hits.length,1);
  store.deleteMessage(old.id);
  assert.deepEqual(db.exec("SELECT id FROM message_search WHERE id=?",old.id).toArray(),[]);
  assert.equal(store.searchConversations("正文").next, 926);
});

test("统计范围取账号首日午夜，跨夏令时、跨月不多算前一天", () => {
  for (const [days,now,expected] of [
    [7,"2026-03-10T22:00Z","2026-03-04T05:00Z"],
    [30,"2026-11-03T17:00Z","2026-10-05T04:00Z"],
  ] as const) {
    const p = statsPeriod(days,"America/New_York",Date.parse(now));
    assert.equal(p.since,Date.parse(expected));
    assert.equal(p.dates.length,days);
    assert.equal(p.dates[0],expected.slice(0,10));
  }
});

test("间隔任务临近触发时改名、改指令、改推送和重复保存保留触发时间，启用或改周期才重算", t => {
  const now = Date.UTC(2026,4,6);
  t.mock.timers.enable({apis:["Date"],now});
  const store = new Store(fakeSql());
  store.init();
  const tasks = new TaskService({store, emit:()=>{}, fire:()=>false, reschedule:()=>{}, timeZone:()=>"UTC"});
  const task = tasks.create({title:"任务",prompt:"初始",schedule:{type:"interval",minutes:90}});
  t.mock.timers.tick(90*60000-100);
  for (const patch of [{title:"新名"},{prompt:"B"},{notify:!task.notify},{schedule:{minutes:"90",type:"interval"}}]) {
    assert.equal(tasks.update(task.id,patch).nextRunAt,task.nextRunAt);
  }
  assert.equal(tasks.update(task.id,{schedule:{type:"interval",minutes:45}}).nextRunAt,Date.now()+45*60000);
  assert.equal(tasks.update(task.id,{enabled:false}).nextRunAt,null);
  t.mock.timers.tick(3600000);
  assert.equal(tasks.update(task.id,{enabled:true}).nextRunAt,Date.now()+45*60000);
});
