import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store";
import { newMessage } from "../src/types";
import { statsPeriod } from "../src/calendar/time";
import { TaskService } from "../src/tasks";
import { runStats, statsFrom, STATS_FROM_KEY, summarySince } from "../src/runStats";
import type { RunLog } from "../src/types";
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
    "https://example.test/tasks/"+task.id+(rev == null ? "" : "?revision="+rev), {method,body:JSON.stringify(body)}
  ),["tasks",task.id]);
  // Simulate time elapsed since scheduling, independent of wall-clock resolution.
  task.nextRunAt! -= 60000;
  store.saveTask(task);
  const before = task.nextRunAt;
  const title = tasks.update(task.id,{title:"新名称",schedule:{minutes:90,type:"interval"}});
  assert.equal(title.nextRunAt,before);
  const newer = tasks.update(task.id,{prompt:"B",schedule:{type:"interval",minutes:45}});
  assert.notEqual(newer.nextRunAt,before);
  assert.equal((await http("PATCH",{title:"C",prompt:task.prompt,schedule:task.schedule,notify:true})).status,409);
  assert.equal((await http("PATCH",{notify:false})).status,200);
  assert.equal((await http("PATCH",{title:"C",base:{title:"新名称"}})).status,200);
  assert.equal((await http("PATCH",{prompt:"D",base:{prompt:"原指令"}})).status,409);
  const live = store.task(task.id)!;
  assert.equal(live.title,"C");
  assert.equal(live.prompt,"B");
  assert.deepEqual(live.schedule,newer.schedule);
  assert.equal(live.nextRunAt,newer.nextRunAt);
  assert.equal((await http("DELETE")).status,409);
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
  assert.equal(store.legacySearch("CAFÉ")?.[0].snippet,old.text);
  store.setConversationTrashed("C",1);
  assert.deepEqual(store.legacySearch("CAFÉ"),[]);
  assert.equal(store.legacySearch("CAFÉ",true)?.[0].id,"C");
  store.setConversationTrashed("C",null);
  assert.equal(store.searchConversations("CAFÉ",false,page.next).hits[0].snippet,old.text);
  assert.equal(store.searchConversations("中文",false,page.next).hits.length,1);
  store.upsertMessage("C",{...old,text:"修改"});
  assert.equal(store.searchConversations("CAFÉ",false,page.next).hits.length,0);
  assert.equal(store.searchConversations("修改",false,page.next).hits.length,1);
  store.deleteMessage(old.id);
  assert.deepEqual(db.exec("SELECT id FROM message_search WHERE id=?",old.id).toArray(),[]);
  // #376: 单对话 1024 条命中在当前 1024 扫描窗口内去重，不把同一对话拆成 10+ 页。
  const dedup = store.searchConversations("正文");
  assert.equal(dedup.hits.length, 1);
  assert.equal(dedup.hits[0].id, "C");
  assert.equal(dedup.next, undefined);
});

test("#376 高频词集中在单个长对话时按窗口去重，几步即可命中较早对话", () => {
  const store = new Store(fakeSql());
  store.init();
  store.createConversation("OLD");
  store.upsertMessage("OLD", newMessage("user", { text: "命中目标：较早对话" }));
  store.createConversation("LONG");
  for (let i = 0; i < 5000; i++) store.upsertMessage("LONG", newMessage("assistant", { text: `命中目标 #${i}` }));
  let cursor: number | undefined;
  const seen = new Set<string>();
  let steps = 0;
  do {
    const page = store.searchConversations("命中目标", false, cursor);
    for (const h of page.hits) seen.add(h.id);
    cursor = page.next;
    steps++;
  } while (cursor !== undefined && steps < 10);
  assert.ok(seen.has("LONG") && seen.has("OLD"), "应在少数翻页内同时命中较早对话");
  assert.ok(steps <= 6, `翻页次数应 <= 6，实际 ${steps}`);
});

test("#377 Unicode 小写变长（如 İ -> i\\u0307）命中正文仍返回正确片段", () => {
  const store = new Store(fakeSql());
  store.init();
  store.createConversation("U");
  store.upsertMessage("U", newMessage("user", { text: "İ".repeat(50) + "Café 关键字" }));
  const hit = store.searchConversations("café").hits[0];
  assert.ok(hit, "应命中对话");
  assert.match(hit.snippet, /Café 关键字/);
});

test("#256 previews 超过 100 个对话分批查询不报错", () => {
  const store = new Store(fakeSql());
  store.init();
  const ids: string[] = [];
  for (let i = 0; i < 150; i++) {
    const id = `CONV-${i}`;
    ids.push(id);
    store.createConversation(id);
    store.upsertMessage(id, newMessage("user", { text: `预览内容 ${i}` }));
  }
  const map = store.previews(ids);
  assert.equal(map.size, 150);
  assert.equal(map.get("CONV-149"), "预览内容 149");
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

test("无 revision 的历史任务需要显式确认版本 0", async () => {
  const db=fakeSql(), store=new Store(db);
  store.init();
  const tasks=new TaskService({store,emit:()=>{},fire:()=>false,reschedule:()=>{},timeZone:()=>"UTC"});
  const task=tasks.create({title:"任务",prompt:"提示",schedule:{type:"interval",minutes:90}});
  delete task.revision;
  db.exec("UPDATE tasks SET json=? WHERE id=?",JSON.stringify(task),task.id);
  const remove=(query:string)=>tasks.handleHTTP(new Request("https://example.test/tasks/"+task.id+query,{method:"DELETE"}),["tasks",task.id]);
  assert.equal((await remove("")).status,409);
  assert.equal((await remove("?revision=0")).status,200);
});

test("运行统计跨过明细上限，保留最早的失败和工具，忽略运行中记录", () => {
  const store = new Store(fakeSql());
  store.init();
  const startedAt = Date.now() - 60000;
  const log = {convId:"C", startedAt, endedAt:startedAt+100, firstTokenMs:5, inputTokens:1, outputTokens:1, cacheReadTokens:0} as RunLog;
  for (let i=1; i<=5001; i++) {
    store.saveRunLog({...log, id:String(i), status:i===1?"error":"ok", stepDetails:i===1
      ? [{tools:[{name:"lookup",isError:true,durationMs:50}]}] as RunLog["stepDetails"] : []});
    if (i < 4999) continue;
    store.saveRunLog({...log, id:"active", startedAt:Date.now(), status:"running"});
    const { totals } = runStats(store,7,"UTC");
    assert.deepEqual([totals.runs, totals.errors, totals.inputTokens, totals.outputTokens, totals.toolErrors, totals.avgDurationMs],
      [i,1,i,i,1,100]);
  }
});

test("从现在重新统计只算起点之后的记录，记录不删，清掉起点后恢复全部", () => {
  const store = new Store(fakeSql());
  store.init();
  const now = Date.now();
  const log = {convId:"C", endedAt:now, firstTokenMs:5, inputTokens:1, outputTokens:1, cacheReadTokens:0, status:"ok", stepDetails:[]} as unknown as RunLog;
  store.saveRunLog({...log, id:"old", startedAt:now-3600000});
  store.saveRunLog({...log, id:"new", startedAt:now-1000});
  assert.equal(statsFrom(store), 0);
  assert.equal(runStats(store,7,"UTC",statsFrom(store)).totals.runs, 2);
  store.setKV(STATS_FROM_KEY, String(now-60000));
  const after = runStats(store,7,"UTC",statsFrom(store));
  assert.deepEqual([after.from, after.totals.runs], [now-60000, 1]);
  // 外部调用汇总：起点比周期开头晚时用起点，旧客户端显式传的 since 更早时也一样
  assert.equal(summarySince(new URLSearchParams({days:"7",period:"1"}),"UTC",statsFrom(store)), now-60000);
  assert.equal(summarySince(new URLSearchParams({since:"1"}),"UTC",statsFrom(store)), now-60000);
  store.deleteKV(STATS_FROM_KEY);
  assert.equal(runStats(store,7,"UTC",statsFrom(store)).totals.runs, 2);
  store.setKV(STATS_FROM_KEY, "乱写的");
  assert.equal(statsFrom(store), 0);
});

test("旧 API 保留显式 since，period 和未传 since 的请求按自然日", t => {
  const now = Date.parse("2026-11-03T17:00Z"), zone = "America/New_York";
  t.mock.timers.enable({apis:["Date"],now});
  const since = now - 7*86400000;
  const q = new URLSearchParams({days:"7",since:String(since)});
  assert.equal(summarySince(q,zone), since);
  q.set("period","1");
  assert.equal(summarySince(q,zone), Date.parse("2026-10-28T04:00Z"));
  assert.equal(summarySince(new URLSearchParams(),zone), summarySince(q,zone));
});
