import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeSql } from "./memory-helpers";
import { TablesService } from "../src/tables";
import { applyReplicaUpload, tablePage } from "../src/tables/replica";

function fixture(zone = "UTC") {
  const sql = fakeSql();
  const tables = new TablesService({
    sql, journal: true, timeZone: () => zone, changed: () => {},
    note: () => null, findNote: () => null, searchNotes: () => [],
  });
  tables.init();
  const journal = tables.journal!;
  const day = new Date().toISOString().slice(0,10);
  return { sql, tables, journal, day, list: () => journal.page(day).items };
}

test("导入一次，摘要不含行正文，清除动态不丢原表和修改历史", () => {
  const {tables, journal, day, list, sql} = fixture();
  const t = tables.importNew("产品", [["名称"], ...Array.from({length:48}, (_,i) => ["secret"+i])]);
  assert.equal(list().length, 1);
  assert.equal(list()[0].added, 48);
  assert.equal(list()[0].imported, true);
  tables.insertRows(t.id, [{"名称":"secret48"}]);
  assert.equal(list().length, 1);
  assert.doesNotMatch(JSON.stringify(sql.exec("SELECT * FROM tbl_activity").toArray()), /secret/);
  journal.clear(day);
  assert.deepEqual(list(), []);
  assert.equal(tables.get(t.id)?.rows,49);
  assert.ok(sql.exec("SELECT 1 FROM tbl_row_log").toArray().length);
  journal.enable(false);
  tables.createTable({name:"隐藏"});
  journal.enable(true);
  assert.deepEqual(list(), []);
});

test("手动编辑按动作去重，助理成果带来源，删除表后不展示", () => {
  const {tables,journal,day,list} = fixture();
  const t = tables.createTable({name:"客户"});
  const rows = tables.insertRows(t.id, Array.from({length:30},(_,i)=>({"名称":"A"+i})));
  journal.clear(day);
  for (const r of rows.slice(0,18)) tables.updateRow(t.id,r.id,{"名称":"B"});
  tables.updateRow(t.id,rows[0].id,{"名称":"C"});
  tables.deleteRows(t.id,rows.slice(18).map(r=>r.id));
  assert.deepEqual(list().map(e=>[e.updated,e.removed]),[[18,12]]);
  tables.insertRows(t.id,[{"名称":"D"}],{by:"assistant",conv:"chat"});
  assert.equal(list()[1].conv,"chat");
  tables.deleteTable(t.id);
  assert.deepEqual(list(),[]);
});

test("按服务器确认时间和时区归日，连续十分钟窗口，重复序列只计一次", () => {
  const {tables,journal,day} = fixture("Asia/Shanghai");
  const t = tables.createTable({name:"客户"});
  journal.clear(day);
  const ts = Date.parse("2025-02-02T15:59:00Z");
  for (const [seq,min] of [[10,0],[11,2],[12,12],[13,23],[13,24]]) {
    journal.record(seq,t.id,{add:["a"+seq,"b"+seq]},"user",undefined,ts+min*60000);
  }
  assert.equal(journal.page("2025-02-02").items[0].start,"23:59");
  assert.deepEqual(journal.page("2025-02-03").items.map(e=>[e.start,e.end,e.added]),
    [["00:01","00:11",4],["00:22","00:22",2]]);
  journal.prune(ts+92*86400000);
  assert.deepEqual(journal.page("2025-02-03").items,[]);
});

test("副本上传只在整批提交时生成一次，冲突重传和无变化重排不生成", () => {
  const local = fixture(), server = fixture();
  const t = local.tables.createTable({name:"离线客户"});
  local.tables.insertRows(t.id,[{"名称":"A"},{"名称":"B"}]);
  const {items} = tablePage(local.sql,0);
  const batch = {id:crypto.randomUUID(), index:0, total:2};
  const start = server.tables.seq();
  assert.equal(applyReplicaUpload(server.sql,start,items.slice(0,1),batch,server.journal),start);
  assert.deepEqual(server.list(),[]);
  const seq = applyReplicaUpload(server.sql,start,items.slice(1),{...batch,index:1},server.journal);
  assert.deepEqual(server.list().map(e=>[e.created,e.added]),[[true,2]]);
  assert.throws(()=>applyReplicaUpload(server.sql,start,items,undefined,server.journal),/同步/);
  applyReplicaUpload(server.sql,seq,items,undefined,server.journal);
  assert.equal(server.list().length,1);
});

test("追加超过 500 行只展示一个导入成果，助理新建带行表格只展示一次", async () => {
  const {tables, list} = fixture();
  const tool = tables.tools().find(t => t.name === "table_create")!;
  await tool.run!({name:"库存", columns:[{name:"物品",type:"text"}], rows:[{"物品":"笔"}]}, {convId:"chat"} as never);
  const t = tables.list()[0];
  assert.deepEqual(list().map(e=>[e.created,e.added,e.conv]),[[true,1,"chat"]]);
  tables.appendMatrix(t.id,[["物品"],...Array.from({length:501},(_,i)=>["item"+i])]);
  assert.deepEqual(list().map(e=>e.added),[1,501]);
});

test("助理删除行关联原对话",async()=>{
  const {tables,list}=fixture();
  const t=tables.createTable({name:"待办"});
  const [row]=tables.insertRows(t.id,[{名称:"已完成"}]);
  const tool=tables.tools().find(t=>t.name==="table_delete_rows")!;
  await tool.run!({table:t.id,ids:[row.id]},{convId:"delete-chat"} as never);
  assert.equal(list().find(item=>item.removed===1)?.conv,"delete-chat");
});
